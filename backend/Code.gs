/**
 * Bingo with Dink Notifications backend — Google Apps Script web app bound to the board spreadsheet.
 *
 * The spreadsheet is the single source of truth for which team owns which tile.
 * Every mutating path runs inside a script lock so two simultaneous drops of the
 * same logical tile cannot both be recorded.
 *
 * Endpoints (deploy as a web app, execute as *me*, access *anyone*):
 *
 *   GET  ?action=ping
 *   POST {action: "board", token, rsn}
 *   POST {action: "unclaim", admin_token, team, tile_id}
 *   POST {token, rsn, itemId, itemName, source, claimId}
 *
 * Run `setupSheet()` once from the editor to create the tabs.
 * `validateEvent()` checks the configuration and `startNewEvent()` archives a finished event;
 * both run from the editor only. `importBoard()` replaces Items from CSV or JSON and
 * `correctClaims()` removes claims; both are also in the spreadsheet's Bingo menu.
 */

var SHEET_ITEMS = 'Items';
var SHEET_TEAMS = 'Teams';
var SHEET_CLAIMS = 'Claims';
var SHEET_AUDIT = 'Audit';
var SHEET_CONFIG = 'Config';
var SHEET_ATTEMPTS = 'Attempts';
var SHEET_LEADERBOARD = 'Leaderboard';

// The header row of every tab this script owns, in column order. setupSheet creates them from
// here and upgradeGroupedTiles adds Attempts from here, so a column cannot be added to a tab
// for new sheets and forgotten for upgraded ones.
var SHEET_HEADERS = {};
SHEET_HEADERS[SHEET_ITEMS] = [
  'tile_id', 'tile_name', 'item_id', 'item_name', 'points', 'required_count', 'notes'
];
SHEET_HEADERS[SHEET_TEAMS] = ['rsn', 'team'];
SHEET_HEADERS[SHEET_CLAIMS] = [
  'team', 'tile_id', 'tile_name', 'item_id', 'item_name', 'rsn', 'claimed_at', 'claim_id',
  'source', 'progress_after', 'completed_tile', 'late_drop_at'
];
SHEET_HEADERS[SHEET_AUDIT] = [
  'ts', 'rsn', 'item_id', 'result', 'notes', 'raw_payload', 'tile_id'
];
SHEET_HEADERS[SHEET_ATTEMPTS] = [
  'claim_id', 'rsn', 'team', 'item_id', 'status', 'tile_id', 'tile_name', 'item_name',
  'complete', 'recorded_at'
];
SHEET_HEADERS[SHEET_CONFIG] = ['key', 'value'];

// Stay below the RuneLite HTTP client's read timeout so callers can receive retryable=true.
var LOCK_TIMEOUT_MS = 5000;

// Rejected-authentication diagnostics are bucketed by the hour and expire after six, so
// invalid traffic cannot grow storage without bound. See noteRejectedAuth.
var AUTH_REJECT_BUCKET_MS = 60 * 60 * 1000;
var AUTH_REJECT_TTL_SECONDS = 6 * 60 * 60;

// How many new claims one player may submit per window. See claimAllowed.
var CLAIM_CAP = 30;
var CLAIM_CAP_WINDOW_MS = 10 * 60 * 1000;
// Attempts at one admitted claim that are not counted again. The client makes four at first, then
// one per retry of a queued claim, at growing intervals.
var CLAIM_FREE_ATTEMPTS = 8;

// Every board refresh carries the team's newest contributions and the standings, so both lists
// and each piece of display text in them are capped. The full history stays in Claims.
var ACTIVITY_LIMIT = 15;
var STANDINGS_LIMIT = 50;
var DISPLAY_TEXT_LIMIT = 100;

// The client sends a UUID. Requiring a hyphen also keeps out names every object already has,
// such as "constructor", which would look like a claim that was already recorded.
var CLAIM_ID_PATTERN = /^(?=.*-)[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

// The version of the board and claim messages, and the oldest client version this script still
// answers. Clients that predate the number send none and count as version 2. Raise the minimum
// only when an old client would record something wrong; it stops every such player.
var API_VERSION = 3;
var MIN_CLIENT_API_VERSION = 2;
var UNVERSIONED_CLIENT = 2;

// Config values that are sent to players are plain text and bounded.
var EVENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
var EVENT_NAME_MAX_LENGTH = 60;
// Short enough to fit on one line of the overlay. The client applies the same limit.
var VERIFICATION_CODE_MAX_LENGTH = 24;

// How long after event_end a claim for a drop from before it is still accepted, unless Config
// sets late_claim_hours. 0 turns late claims off. See lateClaimDecision.
var LATE_CLAIM_HOURS = 1;
var LATE_CLAIM_MAX_HOURS = 168;

// Filled in only for a claim accepted after event_end, with the drop time the player's client
// reported, so an organizer can find and review those rows.
var LATE_COLUMN = 'late_drop_at';

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

function doGet(e) {
  try {
    var params = (e && e.parameter) || {};
    var action = params.action || 'board';

    if (action === 'ping') {
      return json({ status: 'ok', version: API_VERSION });
    }
    if (action === 'board' || action === 'unclaim') {
      return json({ status: 'error', error: 'post_required' });
    }
    return json({ status: 'error', error: 'unknown_action' });
  } catch (err) {
    return json({ status: 'error', error: String(err) });
  }
}

function doPost(e) {
  var body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json({ status: 'error', error: 'bad_json' });
  }

  try {
    if (body.action === 'board') {
      return handleBoard(body);
    }
    if (body.action === 'unclaim') {
      return handleUnclaim(body);
    }
    return handleClaim(body);
  } catch (err) {
    audit(body.rsn, body.itemId, 'error', body, String(err));
    return json({ status: 'error', error: String(err) });
  }
}

// ---------------------------------------------------------------------------
// board
// ---------------------------------------------------------------------------

function handleBoard(params) {
  var cfg = readConfig();
  if (!tokenValid(cfg, params.token)) {
    noteRejectedAuth('participant token');
    return json({ status: 'error', error: 'bad_token' });
  }
  if (!clientSupported(params)) return json(clientOutdated());

  var rsn = normalizeRsn(params.rsn);
  var roster = requireRoster(readRoster());
  var member = rosterMember(roster, rsn);
  var team = member ? member.team : null;
  var catalog = readTiles();
  var claims = readClaims(catalog);

  var out = [];
  var remaining = 0;
  for (var i = 0; i < catalog.tiles.length; i++) {
    var tile = catalog.tiles[i];
    var state = team ? getClaimState(claims, team, tile.id) : emptyClaimState();
    var complete = tileComplete(tile, state);
    var completion = complete ? state.contributions[tile.required - 1] : null;
    if (!complete) remaining++;
    out.push({
      id: tile.id,
      name: tile.name,
      points: tile.points,
      required: tile.required,
      progress: state.contributions.length,
      claimed: complete,
      claimedBy: completion ? completion.rsn : null,
      claimedAt: completion ? completion.claimedAt : null,
      claimedItem: completion ? contributionItem(completion) : null,
      claimedItems: serializeContributions(state.contributions),
      options: tile.options
    });
  }

  return json({
    status: 'ok',
    apiVersion: API_VERSION,
    minClientApiVersion: MIN_CLIENT_API_VERSION,
    eventId: eventIdOf(cfg),
    eventName: publicConfigText(cfg, 'event_name', EVENT_NAME_MAX_LENGTH),
    // Always sent, so a blank code is not mistaken for a script that has no such setting.
    verificationCode: publicConfigText(cfg, 'verification_code', VERIFICATION_CODE_MAX_LENGTH),
    team: team,
    remaining: team ? remaining : catalog.tiles.length,
    total: catalog.tiles.length,
    eventOpen: eventOpen(cfg),
    tiles: out,
    activity: team ? recentActivity(claims, catalog, team) : [],
    standings: team ? teamStandings(roster, claims, catalog, team) : null
  });
}

/**
 * One team's newest contributions, newest first.
 *
 * `team` must be the team resolved from Teams, never a value from the request.
 *
 * Order is Claims row order, because that is what decides which contribution completes a tile:
 * claims append under the lock, so it is also the order the backend accepted them. Progress is
 * counted from the rows that remain rather than read from progress_after, which still holds the
 * original count after an unclaim and would disagree with the tile it describes.
 *
 * Fields are listed one by one so a claim id or source cannot be returned by accident.
 */
function recentActivity(claims, catalog, team) {
  var out = [];
  for (var i = claims.rows.length - 1; i >= 0 && out.length < ACTIVITY_LIMIT; i--) {
    var contribution = claims.rows[i];
    if (contribution.team !== team) continue;
    var tile = catalog.byTileId[tileMapKey(contribution.tileId)];
    var progress = getClaimState(claims, team, contribution.tileId)
      .contributions.indexOf(contribution) + 1;
    out.push({
      itemId: contribution.itemId,
      // The same names the board shows: the item as recorded, the tile as Items has it now.
      itemName: displayText(contribution.itemName ||
        findOption(tile, contribution.itemId).name),
      tileName: displayText(tile.name),
      claimedBy: displayText(contribution.rsn),
      claimedAt: contribution.claimedAt,
      progress: progress,
      required: tile.required,
      completed: progress === tile.required
    });
  }
  return out;
}

/**
 * Every team on the Teams tab, ranked by points.
 *
 * Counted from the validated claims that decide claim results, not from the Leaderboard cells,
 * which may not have recalculated. A tile's points count once it reaches its threshold.
 *
 * Teams with equal points share a rank and the next rank is skipped (1, 2, 2, 4). They are
 * listed by name, compared by character code so the order does not depend on a locale.
 *
 * One pass over the recorded tiles, so the work grows with Claims rather than teams x tiles.
 */
function teamStandings(roster, claims, catalog, ownTeam) {
  var byTeam = {};
  var rows = [];
  Object.keys(roster.byRsn).forEach(function(rsn) {
    var name = roster.byRsn[rsn].team;
    if (byTeam['$' + name]) return;
    byTeam['$' + name] = { name: name, points: 0, completed: 0 };
    rows.push(byTeam['$' + name]);
  });

  Object.keys(claims.byTile).forEach(function(key) {
    var state = claims.byTile[key];
    var row = byTeam['$' + state.contributions[0].team];
    var tile = catalog.byTileId[tileMapKey(state.contributions[0].tileId)];
    // A claim for a team nobody is on belongs to no row, as on the Leaderboard.
    if (!row || !tileComplete(tile, state)) return;
    row.points += tile.points;
    row.completed++;
  });

  rows.sort(function(a, b) {
    if (a.points !== b.points) return b.points - a.points;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  var out = [];
  var rank = 0;
  for (var i = 0; i < rows.length; i++) {
    if (i === 0 || rows[i].points !== rows[i - 1].points) rank = i + 1;
    var own = rows[i].name === ownTeam;
    // The caller's own team is always returned, however far down it is.
    if (i >= STANDINGS_LIMIT && !own) continue;
    out.push({
      rank: rank,
      team: displayText(rows[i].name),
      points: rows[i].points,
      completed: rows[i].completed,
      remaining: catalog.tiles.length - rows[i].completed,
      yours: own
    });
  }
  return { teamCount: rows.length, teams: out };
}

function displayText(text) {
  return String(text).slice(0, DISPLAY_TEXT_LIMIT);
}

// ---------------------------------------------------------------------------
// claim
// ---------------------------------------------------------------------------

function handleClaim(body) {
  var cfg = readConfig();

  if (!tokenValid(cfg, body.token)) {
    // Deliberately no Audit row. The deployment must be public, so anyone who learns the
    // /exec URL can post invalid-token claims without knowing the event token. Auditing them
    // would let unauthenticated traffic append rows to the authoritative spreadsheet, burn
    // write quota, and -- because audit() takes the script lock -- contend with real claims
    // during exactly the drop burst the lock exists to serialize.
    noteRejectedAuth('participant token');
    return json({ status: 'error', error: 'bad_token' });
  }
  if (!clientSupported(body)) return json(clientOutdated());

  var rsn = normalizeRsn(body.rsn);
  var itemId = parseInt(body.itemId, 10);

  // The cap comes before anything that can append a row, including the Audit row for an
  // unreadable Teams tab, so that failure is held until the request has been counted.
  var roster = null;
  var rosterError = null;
  try {
    roster = readRoster();
  } catch (err) {
    rosterError = err;
  }
  if (!claimAllowed(roster, rsn, itemId, body.claimId)) {
    // Deliberately no Audit row and no lock: both are what the cap protects.
    return json({ status: 'error', error: 'rate_limited', retryable: false });
  }
  if (rosterError) throw rosterError;

  if (!rsn || isNaN(itemId)) {
    audit(rsn, body.itemId, 'bad_request', body, '');
    return json({ status: 'error', error: 'bad_request' });
  }
  if (!claimIdUsable(body.claimId)) {
    audit(rsn, itemId, 'bad_request', body, 'claim_id is not letters, digits, and hyphens');
    return json({ status: 'error', error: 'bad_claim_id', retryable: false });
  }
  // Before the replay check, because a claim id from another event has no answer here. A client
  // that predates event ids sends none and is bound by the event token alone.
  if (body.eventId && body.eventId !== eventIdOf(cfg)) {
    audit(rsn, itemId, 'event_changed', body, 'the claim belongs to a different event_id');
    return json({ status: 'error', error: 'event_changed', retryable: false });
  }

  // Read Items and Teams before taking the lock. A full getDataRange() round trip is the slow
  // part of any Apps Script call, and holding the global lock across three of them inflates
  // the hold time for every claim -- precisely during the burst of simultaneous drops the
  // lock exists to serialize. Claims is the mutable state and is still read under the lock.
  //
  // The script lock only serializes executions of this script; it never stopped an organizer
  // from editing Teams or Items in the browser mid-claim. So hoisting these two reads widens
  // an already-racy window by the duration of one read rather than introducing a new race.
  //
  // The checks that consume them stay inside the lock, after the claimId replay check. Teams
  // does change during an event when a player is subbed out, and a retry of a claim the Sheet
  // already committed must replay rather than turn into not_on_team: the client treats
  // not_on_team as resolved, so it would stop retrying and never announce a real claim.
  var catalog = readTiles();

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_TIMEOUT_MS)) {
    // Caller retries with the same claimId, so refusing here is safe.
    return json({ status: 'error', error: 'lock_timeout', retryable: true });
  }

  try {
    // Validated against Items: a row naming an unknown tile, or crediting an item that tile
    // never listed, must not advance progress or award points. Fail the claim closed instead
    // and let the organizer repair the row -- the client keeps retrying a generic error, so
    // the claim lands once the sheet is fixed.
    var claims = readClaims(catalog);
    // Mutable state, so it is read here rather than hoisted above the lock with Items and
    // Teams. The ledger holds only terminal rejections for the current event, so it stays
    // small; the extra round trip buys a claim id whose answer cannot drift between retries.
    var attempts = readAttempts();

    // Idempotency first: a retried POST must return the original outcome rather
    // than being treated as a fresh attempt.
    if (body.claimId) {
      var prior = claims.byClaimId[body.claimId];
      if (prior) {
        var replayTile = catalog.byTileId[tileMapKey(prior.tileId)];
        var replayState = getClaimState(claims, prior.team, prior.tileId);
        return json(withDropTime(claimResult(
          prior.completedTile ? 'claimed' : 'progress',
          true,
          prior.team,
          replayTile,
          prior,
          replayState,
          claims,
          catalog
        ), body));
      }

      // Accepted claims take precedence: Claims is the authoritative record and a row there
      // means the contribution really happened. Only if nothing was accepted does a recorded
      // terminal rejection replay.
      var priorAttempt = attempts && attempts[body.claimId];
      if (priorAttempt) {
        // A claim id names one operation. Reusing it for a different player or item is a
        // client bug or a forged request, and replaying the stored answer would report
        // someone else's outcome, so fail closed instead.
        if (priorAttempt.rsn !== rsn || priorAttempt.itemId !== itemId) {
          auditLocked(rsn, itemId, 'bad_request', body, 'claim_id reused for a different rsn or item');
          return json({ status: 'error', error: 'claim_id_conflict' });
        }
        // Deliberately no announcement and no new Audit row: this outcome was already
        // decided and recorded, and the client does not announce a rejection anyway.
        return json(attemptReplay(priorAttempt, claims, catalog));
      }
    }

    // Every rejection below goes through rejectClaim: each one must write an Audit row and a
    // ledger row before it answers, or a retry of the same claimId is re-evaluated against
    // whatever the state has become and can return a different outcome. See readAttempts.
    var received = new Date();
    var lateDropAt = null;
    if (!eventOpen(cfg, received)) {
      var late = lateClaimDecision(cfg, body, received);
      if (!late.droppedAt) {
        return rejectClaim(attempts, body, {
          status: 'event_closed', rsn: rsn, itemId: itemId, itemName: body.itemName,
          notes: late.reason
        });
      }
      lateDropAt = late.droppedAt;
      if (claims.lateColumn == null) {
        // Not a rejection: the client keeps the claim and retries once the column is there.
        throw new Error(SHEET_CLAIMS + ' has no ' + LATE_COLUMN +
          ' column for a late claim; run setupSheet()');
      }
    }

    // Past the replay check, so an ambiguous Teams tab can now fail visibly without stranding
    // a claim the Sheet already committed.
    var member = rosterMember(requireRoster(roster), rsn);
    var team = member ? member.team : null;
    if (!team) {
      return rejectClaim(attempts, body, { status: 'not_on_team', rsn: rsn, itemId: itemId });
    }

    var tile = catalog.byItemId[itemId];
    if (!tile) {
      return rejectClaim(attempts, body, {
        status: 'not_on_board', rsn: rsn, team: team, itemId: itemId, itemName: body.itemName
      });
    }
    body.tileId = tile.id;
    var item = findOption(tile, itemId);

    var state = getClaimState(claims, team, tile.id);
    if (tileComplete(tile, state)) {
      return rejectClaim(attempts, body, {
        status: 'duplicate', rsn: rsn, team: team, itemId: itemId,
        tileId: tile.id, tileName: tile.name, itemName: item.name, complete: true,
        notes: 'tile already complete',
        response: duplicateResult('tile_complete', team, tile,
          state.contributions[tile.required - 1], state, claims, catalog)
      });
    }

    var existing = state.byItemId[itemId];
    if (existing) {
      return rejectClaim(attempts, body, {
        status: 'duplicate', rsn: rsn, team: team, itemId: itemId,
        tileId: tile.id, tileName: tile.name, itemName: item.name, complete: false,
        notes: 'item already contributed by ' + existing.rsn,
        response: duplicateResult('item_recorded', team, tile, existing, state, claims, catalog)
      });
    }

    var now = new Date();
    var progress = state.contributions.length + 1;
    var complete = progress >= tile.required;
    var status = complete ? 'claimed' : 'progress';
    var contribution = {
      team: team,
      tileId: tile.id,
      tileName: tile.name,
      itemId: itemId,
      itemName: item.name,
      // The organizer's spelling from Teams, not the normalized lookup key, so the sidebar
      // and Leaderboard show "Jake_Steele" rather than "jake steele".
      rsn: member.rsn,
      claimedAt: now,
      claimId: body.claimId || Utilities.getUuid(),
      source: body.source || '',
      progressAfter: progress,
      completedTile: complete,
      lateDropAt: lateDropAt ? lateDropAt.toISOString() : null
    };
    var claimRow = [
      contribution.team,
      contribution.tileId,
      contribution.tileName,
      contribution.itemId,
      contribution.itemName,
      contribution.rsn,
      contribution.claimedAt,
      claimIdText(contribution.claimId),
      contribution.source,
      contribution.progressAfter,
      contribution.completedTile
    ];
    if (lateDropAt) {
      while (claimRow.length < claims.lateColumn) claimRow.push('');
      claimRow[claims.lateColumn] = lateDropAt;
    }
    appendSheetRow(sheet(SHEET_CLAIMS), claimRow);
    SpreadsheetApp.flush();

    auditLocked(rsn, itemId, status, body,
      (lateDropAt ? 'LATE CLAIM, drop reported at ' + sheetTime(lateDropAt) + '; ' : '') +
      'team ' + team + ', tile ' + tile.id + ', progress ' + progress + '/' + tile.required);

    state = addContribution(claims, contribution);

    // Nothing here may make an outbound request. Announcements are the client's job: only the
    // plugin can screenshot the drop, and a backend embed without one is weaker proof than no
    // embed at all. Keeping the claim path free of UrlFetchApp also means a slow or
    // rate-limited Discord endpoint can never extend the script lock hold and turn concurrent
    // drops into lock_timeout retries.
    return json(withDropTime(
      claimResult(status, false, team, tile, contribution, state, claims, catalog), body));
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------------------
// admin unclaim
// ---------------------------------------------------------------------------

function handleUnclaim(params) {
  var cfg = readConfig();
  if (!cfg.admin_token || params.admin_token !== cfg.admin_token) {
    noteRejectedAuth('admin token');
    return json({ status: 'error', error: 'bad_admin_token' });
  }

  var team = String(params.team || '').trim();
  var tileId = String(params.tile_id || '').trim();
  var requestedItemId = params.item_id == null || params.item_id === '' ?
    null : parseInt(params.item_id, 10);
  if (!team || !tileId) {
    return json({ status: 'error', error: 'bad_request' });
  }
  if (requestedItemId != null && isNaN(requestedItemId)) {
    return json({ status: 'error', error: 'bad_request' });
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_TIMEOUT_MS)) {
    return json({ status: 'error', error: 'lock_timeout', retryable: true });
  }

  try {
    var plan = planUnclaim(team, tileId, requestedItemId);
    if (!plan.removing.length) {
      return json({
        status: 'not_claimed',
        team: team,
        tileId: tileId,
        itemId: requestedItemId
      });
    }
    return json(unclaimLocked(plan, 'ADMIN', params));
  } finally {
    lock.releaseLock();
  }
}

/**
 * Work out what removing one item, or the whole tile when itemId is null, would do. Reads only.
 *
 * Deliberately does not validate Claims or Items. Unclaim is how an organizer removes an
 * orphaned or mistyped contribution, so it has to keep working while rows fail validation.
 */
function planUnclaim(team, tileId, itemId) {
  var sh = sheet(SHEET_CLAIMS);
  var values = textValues(sh.getDataRange().getValues());
  var columns = requireColumns(values[0], SHEET_CLAIMS, ['team', 'tile_id', 'item_id']);
  var tile = null;
  try {
    tile = readTiles().byTileId[tileMapKey(tileId)] || null;
  } catch (err) {
    // Only the reported threshold depends on Items.
  }

  var plan = {
    sheet: sh, values: values, columns: columns, team: team, tileId: tileId, itemId: itemId,
    tile: tile, required: tile ? tile.required : 0, removing: [], before: 0, after: 0
  };
  var held = {};
  var kept = {};
  for (var r = 1; r < values.length; r++) {
    if (String(values[r][columns.team]).trim() !== team ||
        String(values[r][columns.tile_id]).trim() !== tileId) continue;
    var rowItemId = parseInt(values[r][columns.item_id], 10);
    var remove = itemId == null || rowItemId === itemId;
    if (remove) plan.removing.push({ row: r + 1, cells: values[r] });
    if (isNaN(rowItemId)) continue;
    if (!held[rowItemId]) plan.before++;
    held[rowItemId] = true;
    if (!remove && !kept[rowItemId]) {
      kept[rowItemId] = true;
      plan.after++;
    }
  }
  return plan;
}

/** Remove the planned rows and audit it. The caller holds the lock it made the plan under. */
function unclaimLocked(plan, actor, payload) {
  var deleted = [];
  try {
    // Bottom up, so each deletion leaves the row numbers above it alone.
    for (var i = plan.removing.length - 1; i >= 0; i--) {
      plan.sheet.deleteRow(plan.removing[i].row);
      deleted.unshift(plan.removing[i]);
    }
    SpreadsheetApp.flush();
  } catch (err) {
    restoreClaims(plan, deleted, err);
  }

  auditLocked(actor, plan.itemId, 'unclaimed', payload,
    'team ' + plan.team + ', tile ' + plan.tileId + ', removed ' + plan.removing.length +
    ', progress ' + plan.after + '/' + (plan.required || '?'));
  return {
    status: 'unclaimed',
    team: plan.team,
    tileId: plan.tileId,
    itemId: plan.itemId,
    removed: plan.removing.length,
    progress: plan.after,
    required: plan.required,
    complete: !!plan.tile && plan.after >= plan.required
  };
}

/** Put back the rows a failed removal had already deleted, then report the original failure. */
function restoreClaims(plan, deleted, cause) {
  var reason = cause && cause.message || cause;
  var intact = function() {
    return JSON.stringify(textValues(plan.sheet.getDataRange().getValues())) ===
      JSON.stringify(plan.values);
  };
  try {
    // A deletion can fail without having happened, and a second copy would stop the event.
    if (!intact()) {
      deleted.forEach(function(entry) {
        plan.sheet.insertRowAfter(entry.row - 1);
        plan.sheet.getRange(entry.row, 1, 1, entry.cells.length)
          .setValues([entry.cells.map(function(cell, column) {
            if (typeof cell !== 'string' || !cell) return cell;
            return column === plan.columns.tile_id ? sheetText(cell) : "'" + cell;
          })]);
      });
      SpreadsheetApp.flush();
      if (!intact()) throw new Error('the rows differ');
    }
  } catch (err) {
    throw new Error('The correction failed partway. Check the Claims rows for ' + plan.team +
      ' against File > Version history. ' + reason);
  }
  throw new Error('The correction failed and Claims was left as it was. ' + reason);
}

// ---------------------------------------------------------------------------
// sheet access
// ---------------------------------------------------------------------------

function sheet(name) {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error('missing sheet tab: ' + name);
  return sh;
}

// Sheets evaluates a cell whose first character is one of these.
var FORMULA_PREFIX = '=+-@';

/**
 * Append a row with caller-controlled strings stored as text.
 *
 * A participant who knows the event token can send source, claimId, itemName, or rsn
 * starting with =, +, -, or @. appendRow would store that as a formula in the organizer's
 * spreadsheet, which also holds admin_token. A leading apostrophe is Sheets' text marker:
 * the cell is not evaluated, and getValues() returns the original characters, so a claim id
 * still matches on replay. Dates, numbers, and booleans are left alone so timestamps and
 * progress stay typed. Legitimate text such as an NPC name or "Collection log" is unchanged.
 *
 * Claims, Attempts, and Audit all append through here. That is the only write of a
 * participant-controlled cell.
 */
function appendSheetRow(sh, values) {
  var row = [];
  for (var i = 0; i < values.length; i++) row.push(sheetText(values[i]));
  sh.appendRow(row);
}

function sheetText(value) {
  if (typeof value !== 'string' || value.length === 0) return value;
  if (FORMULA_PREFIX.indexOf(value.charAt(0)) !== -1) return "'" + value;
  return value;
}

/**
 * Whether a claim id reads back from the sheet exactly as it was sent.
 *
 * Replay compares the request with the stored cell. Sheets drops a leading apostrophe, so an
 * id starting with one would never match its own row: sending it twice would record it twice,
 * and readClaims refuses the whole tab when two rows share an id. A missing id is fine, since
 * the backend generates one.
 */
function claimIdUsable(claimId) {
  if (claimId == null || claimId === '') return true;
  return typeof claimId === 'string' && CLAIM_ID_PATTERN.test(claimId);
}

/** Store a claim id as text, or Sheets would turn one such as "2026-01-10" into a date. */
function claimIdText(claimId) {
  return "'" + claimId;
}

/**
 * Drop a leading text marker when getValues() has preserved it.
 *
 * Sheets normally omits the marker, so this is a no-op and the stored claim id matches the
 * request. Stripping a marker that did come back keeps replay on the characters the client
 * sent either way.
 */
function readSheetText(value) {
  if (typeof value !== 'string' || value.length < 2 || value.charAt(0) !== "'") return value;
  if (FORMULA_PREFIX.indexOf(value.charAt(1)) === -1) return value;
  return value.substring(1);
}

function textValues(values) {
  var out = [];
  for (var r = 0; r < values.length; r++) {
    var row = values[r];
    var copy = [];
    for (var c = 0; c < row.length; c++) copy.push(readSheetText(row[c]));
    out.push(copy);
  }
  return out;
}

/**
 * Create a tab from SHEET_HEADERS if it is missing, and give it its header row if it is empty.
 *
 * Deliberately never touches an existing header row: an organizer's event data is below it,
 * and rewriting the row would silently change which column the backend reads. Column
 * migrations belong in upgradeGroupedTiles, which backfills as it goes.
 */
function ensureTab(ss, name) {
  var headers = SHEET_HEADERS[name];
  if (!headers) throw new Error('no header definition for tab: ' + name);
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.appendRow(headers);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  }
  return sh;
}

/**
 * Format a tab's tile_id column as plain text, if it has one.
 *
 * A tile_id is an identifier even when it reads as a number, so "007" must stay "007" rather
 * than becoming 7 and no longer matching the Items row it names.
 *
 * The column is located from the header row rather than hardcoded per tab: Items, Claims, and
 * Attempts each keep it in a different place, and a tab that predates the grouped-tile schema
 * has no tile_id column at all -- formatting a fixed column letter would then reformat
 * whatever else happens to be there. Does nothing for a tab without the column, which is what
 * makes it safe to call on every tab.
 */
function formatTileIdColumn(sh) {
  var headers = sh.getDataRange().getValues()[0] || [];
  var index = headerMap(headers).tile_id;
  if (index == null) return;
  sh.getRange(1, index + 1, sh.getMaxRows(), 1).setNumberFormat('@');
}

function readConfig() {
  var values = sheet(SHEET_CONFIG).getDataRange().getValues();
  var cfg = {};
  for (var r = 1; r < values.length; r++) {
    var key = String(values[r][0]).trim();
    if (key) cfg[key] = values[r][1];
  }
  return cfg;
}

function readTiles() {
  var values = sheet(SHEET_ITEMS).getDataRange().getValues();
  var columns = requireColumns(values[0], SHEET_ITEMS,
    ['tile_id', 'tile_name', 'item_id', 'item_name', 'points', 'required_count']);
  var rows = [];
  for (var r = 1; r < values.length; r++) {
    if (values[r].join('') === '') continue;
    rows.push({
      tileId: String(values[r][columns.tile_id] || '').trim(),
      tileName: String(values[r][columns.tile_name] || '').trim(),
      itemId: parseInt(values[r][columns.item_id], 10),
      itemName: String(values[r][columns.item_name] || '').trim(),
      points: values[r][columns.points] === '' || values[r][columns.points] == null ?
        1 : Number(values[r][columns.points]),
      required: values[r][columns.required_count] === '' ||
        values[r][columns.required_count] == null ? 1 : Number(values[r][columns.required_count])
    });
  }
  return buildTileCatalog(rows);
}

/** Build and validate the logical board while preserving first-seen tile order. */
function buildTileCatalog(rows) {
  var catalog = { tiles: [], byTileId: {}, byItemId: {} };
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    if (!row.tileId || !row.tileName || isNaN(row.itemId) || !row.itemName ||
        !isFinite(row.points) || !isFinite(row.required) ||
        Math.floor(row.required) !== row.required || row.required < 1) {
      throw new Error('invalid Items row ' + (i + 2));
    }
    if (catalog.byItemId[row.itemId]) {
      throw new Error('item_id ' + row.itemId + ' appears more than once');
    }

    var tileKey = tileMapKey(row.tileId);
    var tile = catalog.byTileId[tileKey];
    if (!tile) {
      tile = {
        id: row.tileId,
        name: row.tileName,
        points: row.points,
        required: row.required,
        options: []
      };
      catalog.byTileId[tileKey] = tile;
      catalog.tiles.push(tile);
    } else if (tile.name !== row.tileName || tile.points !== row.points ||
        tile.required !== row.required) {
      throw new Error('tile_id ' + row.tileId + ' has inconsistent name, points, or required_count');
    }

    tile.options.push({ id: row.itemId, name: row.itemName });
    catalog.byItemId[row.itemId] = tile;
  }
  for (var t = 0; t < catalog.tiles.length; t++) {
    if (catalog.tiles[t].required > catalog.tiles[t].options.length) {
      throw new Error('tile_id ' + catalog.tiles[t].id +
        ' requires more items than it has options');
    }
  }
  return catalog;
}

function findOption(tile, itemId) {
  for (var i = 0; i < tile.options.length; i++) {
    if (tile.options[i].id === itemId) return tile.options[i];
  }
  return null;
}

/**
 * Read Claims into per-tile contribution state.
 *
 * Pass the Items catalog to validate each row against it. Tile completion is decided by
 * counting contributions, so a Claims row naming a tile that no longer exists, or crediting an
 * item that tile never listed, would otherwise advance or complete a tile and award points.
 * Claims is the documented correction surface, so a mistyped manual edit has to fail visibly
 * rather than quietly change the result.
 *
 * Call it without a catalog only for admin cleanup, which must be able to remove exactly the
 * rows that fail validation.
 */
function readClaims(catalog) {
  var values = textValues(sheet(SHEET_CLAIMS).getDataRange().getValues());
  var columns = requireColumns(values[0], SHEET_CLAIMS,
    ['team', 'tile_id', 'tile_name', 'item_id', 'item_name', 'rsn', 'claimed_at',
      'claim_id', 'source', 'progress_after', 'completed_tile']);
  // Not required: a sheet from before late claims keeps working without it.
  var lateColumn = columns[LATE_COLUMN];
  var claims = { rows: [], byClaimId: {}, byTile: {}, lateColumn: lateColumn };
  for (var r = 1; r < values.length; r++) {
    var team = String(values[r][columns.team] || '').trim();
    var tileId = String(values[r][columns.tile_id] || '').trim();
    var itemId = parseInt(values[r][columns.item_id], 10);
    if (!team || !tileId || isNaN(itemId)) continue;
    var contribution = {
      team: team,
      tileId: tileId,
      tileName: String(values[r][columns.tile_name] || ''),
      itemId: itemId,
      itemName: String(values[r][columns.item_name] || ''),
      rsn: String(values[r][columns.rsn] || ''),
      claimedAt: values[r][columns.claimed_at] ?
        new Date(values[r][columns.claimed_at]).toISOString() : null,
      claimId: String(values[r][columns.claim_id] || ''),
      source: String(values[r][columns.source] || ''),
      progressAfter: parseInt(values[r][columns.progress_after], 10) || 1,
      completedTile: truthy(values[r][columns.completed_tile]),
      lateDropAt: lateColumn == null ? null : isoOrNull(values[r][lateColumn]),
      row: r + 1
    };
    if (catalog) validateContribution(catalog, contribution);
    addContribution(claims, contribution);
  }
  return claims;
}

/**
 * Read the terminal-rejection ledger, keyed by claim id.
 *
 * Accepted contributions are their own idempotency record: a retried claimId finds its row in
 * Claims and replays. Terminal *rejections* went only to Audit, which is not consulted, so a
 * retry after a lost HTTP response was re-evaluated against whatever the state had become. A
 * drop rejected just before event_start could be accepted by its own retry a moment later; a
 * drop evaluated before event_end could come back event_closed; a Teams or Items edit between
 * attempts could flip not_on_team or not_on_board either way. A claimId is supposed to name
 * one logical operation whose answer is stable.
 *
 * Returns null when the tab is absent, which is how a deployment that has not re-run
 * setupSheet behaves. Claims keep working with the old semantics rather than every claim
 * failing mid-event on a missing tab; backend/README.md makes creating it an upgrade step.
 */
function readAttempts() {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ATTEMPTS);
  if (!sh) return null;
  var values = textValues(sh.getDataRange().getValues());
  var columns = headerMap(values[0] || []);
  if (columns.claim_id == null || columns.status == null) return null;

  var byClaimId = {};
  for (var r = 1; r < values.length; r++) {
    var claimId = String(values[r][columns.claim_id] || '').trim();
    // First write wins. Two genuinely simultaneous retries can each append a row before
    // either reads the other; they agree on the outcome, so the earlier row is authoritative.
    if (!claimId || byClaimId[claimId]) continue;
    byClaimId[claimId] = {
      claimId: claimId,
      rsn: String(values[r][columns.rsn] || '').trim(),
      team: String(values[r][columns.team] || '').trim(),
      itemId: parseInt(values[r][columns.item_id], 10),
      status: String(values[r][columns.status] || '').trim(),
      tileId: String(values[r][columns.tile_id] || '').trim(),
      tileName: String(values[r][columns.tile_name] || ''),
      itemName: String(values[r][columns.item_name] || ''),
      complete: truthy(values[r][columns.complete])
    };
  }
  return byClaimId;
}

/**
 * Record a terminal rejection so its claim id replays the same answer.
 *
 * Never store the event token, admin token, or any other Config value here; the ledger holds
 * only the operational fields needed to reproduce the original response.
 */
function recordAttempt(attempts, claimId, fields) {
  if (attempts === null || !claimId || attempts[claimId]) return;
  try {
    appendSheetRow(sheet(SHEET_ATTEMPTS), [
      claimIdText(claimId),
      fields.rsn || '',
      fields.team || '',
      fields.itemId == null ? '' : fields.itemId,
      fields.status,
      fields.tileId || '',
      fields.tileName || '',
      fields.itemName || '',
      !!fields.complete,
      new Date()
    ]);
    attempts[claimId] = {
      claimId: claimId,
      rsn: fields.rsn || '',
      team: fields.team || '',
      itemId: fields.itemId,
      status: fields.status,
      tileId: fields.tileId || '',
      tileName: fields.tileName || '',
      itemName: fields.itemName || '',
      complete: !!fields.complete
    };
  } catch (err) {
    // A claim that was correctly decided must not fail because its ledger row could not be
    // written. The cost is that this one claim id can still drift on a later retry.
    console.error('attempt ledger write failed: ' + err);
  }
}

/**
 * Answer a terminal rejection, recording it the two ways every rejection has to be recorded.
 *
 * The Audit row is the organizer's trail and the Attempts row is what makes the claim id
 * replay the same answer. Writing one without the other is the bug this exists to prevent: an
 * un-ledgered rejection is re-decided on the next retry against whatever Teams, Items, and the
 * event window have become since.
 *
 * `fields` carries the ledger row (status, rsn, team, itemId, tileId, tileName, itemName,
 * complete) plus two things that are not stored: `notes` for the Audit row, and `response` for
 * a body richer than a bare status, as a duplicate's is. recordAttempt copies named fields
 * only, so neither reaches the sheet -- but never put a token or any other Config value here.
 */
function rejectClaim(attempts, request, fields) {
  auditLocked(fields.rsn, fields.itemId, fields.status, request, fields.notes || '');
  recordAttempt(attempts, request.claimId, fields);
  return json(fields.response || { status: fields.status });
}

/** A duplicate's response body, which says which kind of duplicate it was. */
function duplicateResult(reason, team, tile, contribution, state, claims, catalog) {
  var result = claimResult('duplicate', false, team, tile, contribution, state, claims, catalog);
  result.duplicateReason = reason;
  return result;
}

/** Rebuild the original terminal response from its ledger row. */
function attemptReplay(attempt, claims, catalog) {
  var replayed = {
    status: attempt.status,
    replay: true,
    team: attempt.team || null,
    tileId: attempt.tileId || null,
    tileName: attempt.tileName || null,
    itemId: attempt.itemId,
    itemName: attempt.itemName || null,
    points: 0,
    complete: attempt.complete
  };
  // Board totals are cheap to recompute and are the only fields whose freshness helps the
  // player, so they reflect the board now rather than at the time of the rejection.
  if (attempt.team) {
    replayed.remaining = countRemaining(attempt.team, claims, catalog.tiles);
    replayed.total = catalog.tiles.length;
  }
  return replayed;
}

/**
 * Check one Claims row against the current Items catalog.
 *
 * Only ids are authoritative. tile_name and item_name are historical display text and are
 * expected to differ after an organizer renames a tile or item, so they are not compared.
 */
function validateContribution(catalog, contribution) {
  var tile = catalog.byTileId[tileMapKey(contribution.tileId)];
  if (!tile) {
    throw new Error('Claims row ' + contribution.row + ' credits tile_id "' +
      contribution.tileId + '", which is not in Items; restore the tile or remove the row');
  }
  if (!findOption(tile, contribution.itemId)) {
    throw new Error('Claims row ' + contribution.row + ' credits item_id ' +
      contribution.itemId + ' to tile_id "' + contribution.tileId +
      '", which does not list that item as an option');
  }
}

/** Identify a Claims row in an error when the contribution came from the sheet. */
function claimsRowRef(contribution) {
  return contribution.row ? ' (Claims row ' + contribution.row + ')' : '';
}

function addContribution(claims, contribution) {
  var key = claimKey(contribution.team, contribution.tileId);
  var state = claims.byTile[key];
  if (!state) {
    state = emptyClaimState();
    claims.byTile[key] = state;
  }
  if (state.byItemId[contribution.itemId]) {
    throw new Error('multiple Claims rows for team ' + contribution.team +
      ', tile_id ' + contribution.tileId + ', item_id ' + contribution.itemId +
      claimsRowRef(contribution));
  }
  if (contribution.claimId && claims.byClaimId[contribution.claimId]) {
    throw new Error('claim_id appears more than once: ' + contribution.claimId +
      claimsRowRef(contribution));
  }
  state.contributions.push(contribution);
  state.byItemId[contribution.itemId] = contribution;
  claims.rows.push(contribution);
  if (contribution.claimId) claims.byClaimId[contribution.claimId] = contribution;
  return state;
}

function emptyClaimState() {
  return { contributions: [], byItemId: {} };
}

function getClaimState(claims, team, tileId) {
  return claims.byTile[claimKey(team, tileId)] || emptyClaimState();
}

function tileComplete(tile, state) {
  return state.contributions.length >= tile.required;
}

function contributionItem(contribution) {
  return { id: contribution.itemId, name: contribution.itemName };
}

function serializeContributions(contributions) {
  var out = [];
  for (var i = 0; i < contributions.length; i++) {
    out.push({
      id: contributions[i].itemId,
      name: contributions[i].itemName,
      claimedBy: contributions[i].rsn,
      claimedAt: contributions[i].claimedAt
    });
  }
  return out;
}

function claimResult(status, replay, team, tile, contribution, state, claims, catalog) {
  var complete = tile ? tileComplete(tile, state) : contribution.completedTile;
  var resultComplete = replay ? contribution.completedTile : complete;
  var completion = tile && complete ? state.contributions[tile.required - 1] : null;
  var resultCompletion = resultComplete ? (replay ? contribution : completion) : null;
  // A duplicate names the row that won, whose lateness says nothing about this claim.
  var late = status !== 'duplicate' && !!contribution.lateDropAt;
  return {
    status: status,
    replay: replay,
    late: late,
    team: team,
    tileId: contribution.tileId,
    tileName: contribution.tileName,
    itemId: contribution.itemId,
    itemName: contribution.itemName,
    points: status === 'claimed' && resultComplete && tile ? tile.points : 0,
    progress: status === 'progress' && replay ?
      contribution.progressAfter : state.contributions.length,
    required: tile ? tile.required : contribution.progressAfter,
    complete: resultComplete,
    claimedBy: resultCompletion ? resultCompletion.rsn : null,
    claimedAt: resultCompletion ? resultCompletion.claimedAt : null,
    claimedItems: serializeContributions(state.contributions),
    remaining: countRemaining(team, claims, catalog.tiles),
    total: catalog.tiles.length
  };
}

function claimKey(team, tileId) {
  return JSON.stringify([String(team), String(tileId)]);
}

function tileMapKey(tileId) {
  return '$' + String(tileId);
}

function countRemaining(team, claims, tiles) {
  var n = 0;
  for (var i = 0; i < tiles.length; i++) {
    if (!tileComplete(tiles[i], getClaimState(claims, team, tiles[i].id))) n++;
  }
  return n;
}

function headerMap(headers) {
  var columns = {};
  for (var i = 0; i < headers.length; i++) {
    columns[String(headers[i] || '').trim()] = i;
  }
  return columns;
}

function requireColumns(headers, sheetName, required) {
  var columns = headerMap(headers || []);
  for (var i = 0; i < required.length; i++) {
    if (columns[required[i]] == null) {
      throw new Error(sheetName + ' schema is outdated; run upgradeGroupedTiles()');
    }
  }
  return columns;
}

/**
 * Read Teams into a validated lookup keyed by normalized RuneScape name.
 *
 * The previous implementation rescanned the tab for every request and returned the first row
 * whose normalized name matched, so `Jake_Steele` on one team and `jake steele` on another
 * silently resolved to whichever appeared first. Items already fails visibly on ambiguous
 * configuration; Teams is just as load-bearing and now does the same.
 *
 * Validation problems are returned rather than thrown so the caller decides when they matter.
 * A claim the Sheet already committed must still replay even if the organizer has since
 * introduced a bad Teams row, for the same reason the not_on_team check sits behind the
 * claimId replay check: the client treats a rejection as resolved and would stop retrying.
 */
function readRoster() {
  var roster = { byRsn: {}, error: null };
  var values = sheet(SHEET_TEAMS).getDataRange().getValues();
  var columns = headerMap(values[0] || []);
  if (columns.rsn == null || columns.team == null) {
    roster.error = SHEET_TEAMS + ' is missing the rsn or team column';
    return roster;
  }

  for (var r = 1; r < values.length; r++) {
    var row = r + 1;
    var rawRsn = String(values[r][columns.rsn] || '').trim();
    var team = String(values[r][columns.team] || '').trim();

    // A fully blank row is ordinary spreadsheet padding, not a configuration mistake.
    if (!rawRsn && !team) continue;

    if (!rawRsn) {
      roster.error = SHEET_TEAMS + ' row ' + row + ' assigns a team with no rsn';
      return roster;
    }
    if (!team) {
      // Without this a half-filled row is indistinguishable from an unlisted player, so the
      // player is told they are not on a team and the organizer never learns which row is bad.
      roster.error = SHEET_TEAMS + ' row ' + row + ' has rsn "' + rawRsn + '" with no team';
      return roster;
    }

    var key = normalizeRsn(rawRsn);
    if (!key) {
      roster.error = SHEET_TEAMS + ' row ' + row + ' has an unusable rsn';
      return roster;
    }
    var existing = roster.byRsn[key];
    if (existing) {
      roster.error = SHEET_TEAMS + ' rows ' + existing.row + ' and ' + row +
        ' are the same RuneScape name ("' + existing.rsn + '" and "' + rawRsn +
        '"); names are case-insensitive and treat _ and space as equivalent';
      return roster;
    }

    // Keep the organizer's spelling for display. Normalized names are lookup keys only.
    roster.byRsn[key] = { rsn: rawRsn, team: team, row: row };
  }
  return roster;
}

/** Raise a deferred Teams validation failure at the point the roster is actually needed. */
function requireRoster(roster) {
  if (roster.error) throw new Error(roster.error);
  return roster;
}

function rosterMember(roster, rsn) {
  return rsn ? roster.byRsn[rsn] || null : null;
}

/**
 * Count a rejected authentication attempt without touching the spreadsheet.
 *
 * The web app is deployed with "Anyone" access because players authenticate with the event
 * token in the request body, not with a Google account. That means unauthenticated traffic is
 * always reachable, so any per-attempt spreadsheet write is an amplifier: it grows the
 * authoritative sheet, consumes Apps Script write quota, and contends for the script lock.
 *
 * Cache entries expire on their own and are keyed by a coarse time bucket, so this records at
 * most a handful of values regardless of how much invalid traffic arrives. The attempted
 * token, the request body, and the caller are deliberately never recorded.
 */
function noteRejectedAuth(kind) {
  try {
    var cache = CacheService.getScriptCache();
    if (!cache) return;
    var bucket = Math.floor(new Date().getTime() / AUTH_REJECT_BUCKET_MS);
    var key = 'auth_reject_' + kind.replace(/[^a-z]+/gi, '_') + '_' + bucket;
    // Non-atomic get-then-put. Undercounting is acceptable (diagnostics only); do not add a lock.
    var count = parseInt(cache.get(key), 10);
    count = isNaN(count) ? 1 : count + 1;
    cache.put(key, String(count), AUTH_REJECT_TTL_SECONDS);
    if (count === 1) {
      // One line per kind per bucket. Logging every attempt would just move the same
      // unbounded-growth problem from the spreadsheet into the execution log.
      console.warn('rejected an invalid ' + kind +
        '; further attempts in this window are counted, not logged');
    }
  } catch (err) {
    // Diagnostics must never break or slow a request.
    console.error('auth rejection counter unavailable');
  }
}

/**
 * Whether an authenticated claim is within its player's allowance.
 *
 * Every claim can append to Claims, Attempts, or Audit and holds the script lock while it
 * does, so one holder of the event token could otherwise fill the sheet and starve real drops.
 *
 * The RSN is whatever the caller says it is. Names that are not on the Teams tab therefore
 * share one allowance; otherwise inventing names would be a way around the cap.
 *
 * Further attempts at an admitted claim are not counted. Its row may already be committed,
 * and refusing the retry would turn an accepted claim into a rejection. That is limited too,
 * because an attempt that fails can still write an Audit row.
 *
 * The counters live in the script cache, never the sheet. Reads and writes are not atomic, so
 * simultaneous requests can slightly exceed the cap; do not add a lock to make it exact. If the
 * cache is unavailable claims go through, because losing a real drop is worse.
 */
function claimAllowed(roster, rsn, itemId, claimId) {
  try {
    var cache = CacheService.getScriptCache();
    if (!cache) return true;
    var ttlSeconds = 2 * CLAIM_CAP_WINDOW_MS / 1000;
    // Cache keys are limited to 250 characters and the name is caller-controlled. Nothing here
    // may throw on a strange one, because the catch below lets the claim through.
    var name = String(rsn || '').replace(/[^a-z0-9 -]/g, '?').slice(0, 60);

    var attemptKey = null;
    var attemptCount = 0;
    if (claimId && claimIdUsable(claimId)) {
      attemptKey = 'claim_try_' + claimId + '_' + itemId + '_' + name;
      attemptCount = parseInt(cache.get(attemptKey), 10) || 0;
      if (attemptCount > 0 && attemptCount < CLAIM_FREE_ATTEMPTS) {
        cache.put(attemptKey, String(attemptCount + 1), ttlSeconds);
        return true;
      }
    }

    var listed = rsn && roster && rosterMember(roster, rsn);
    var key = 'claim_cap_' + Math.floor(new Date().getTime() / CLAIM_CAP_WINDOW_MS) + '_' +
      (listed ? 'player_' + name : 'unlisted');
    var count = parseInt(cache.get(key), 10) || 0;
    if (count >= CLAIM_CAP) {
      if (count === CLAIM_CAP) {
        // One line per player per window, for the reason given in noteRejectedAuth.
        cache.put(key, String(count + 1), ttlSeconds);
        console.warn('claim cap reached; further claims in this window are refused, not logged');
      }
      return false;
    }
    cache.put(key, String(count + 1), ttlSeconds);
    if (attemptKey && attemptCount === 0) cache.put(attemptKey, '1', ttlSeconds);
    return true;
  } catch (err) {
    console.error('claim cap unavailable');
    return true;
  }
}

function audit(rsn, itemId, result, payload, notes) {
  var lock = LockService.getScriptLock();
  try {
    if (!lock.tryLock(LOCK_TIMEOUT_MS)) {
      console.error('audit skipped: lock timeout');
      return;
    }
    auditLocked(rsn, itemId, result, payload, notes);
  } catch (err) {
    // Auditing must never break a claim.
    console.error('audit failed: ' + err);
  } finally {
    if (lock.hasLock()) lock.releaseLock();
  }
}

/** Append an audit row while the caller already holds the script lock. */
function auditLocked(rsn, itemId, result, payload, notes) {
  try {
    appendSheetRow(sheet(SHEET_AUDIT), [
      new Date(),
      rsn || '',
      itemId == null ? '' : itemId,
      result,
      notes || '',
      JSON.stringify(sanitizeAuditPayload(payload)).slice(0, 4000),
      payload && (payload.tileId || payload.tile_id) || ''
    ]);
  } catch (err) {
    // Auditing must never break a claim.
    console.error('audit failed: ' + err);
  }
}

/**
 * Audit only the operational fields needed to investigate a claim. Authentication values
 * and webhook URLs are deliberately omitted even if a caller includes them.
 */
function sanitizeAuditPayload(payload) {
  var input = payload || {};
  var allowed = ['action', 'rsn', 'itemId', 'itemName', 'source', 'claimId', 'eventId', 'droppedAt',
    'team', 'tileId', 'tile_id', 'item_id'];
  var safe = {};
  for (var i = 0; i < allowed.length; i++) {
    var key = allowed[i];
    if (input[key] != null) safe[key] = input[key];
  }
  return safe;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** RuneScape names treat underscore and space as equivalent and are case-insensitive. */
function normalizeRsn(rsn) {
  if (rsn == null) return null;
  // RuneScape names are case-insensitive, treat underscore and space as equivalent, and
  // never contain consecutive or edge separators. Collapsing runs and re-trimming afterwards
  // means "Jake__Steele" and "jake steele" are recognised as one player, not two. The
  // class keeps the non-breaking space a spreadsheet paste can introduce.
  var s = String(rsn).replace(/[  _]+/g, ' ').trim().toLowerCase();
  return s || null;
}

function tokenValid(cfg, token) {
  if (!cfg.token) return false; // fail closed if Config was damaged or incompletely created
  return String(token || '') === String(cfg.token);
}

function clientSupported(request) {
  return (parseInt(request.apiVersion, 10) || UNVERSIONED_CLIENT) >= MIN_CLIENT_API_VERSION;
}

function clientOutdated() {
  return {
    status: 'error',
    error: 'client_outdated',
    retryable: false,
    apiVersion: API_VERSION,
    minClientApiVersion: MIN_CLIENT_API_VERSION
  };
}

/**
 * The id that ties claims to this event, or null when Config holds none that can be used.
 *
 * It is sent to every player, so a credential pasted into the wrong row is never returned.
 */
function eventIdOf(cfg) {
  var id = cfg.event_id;
  if (typeof id !== 'string' || !EVENT_ID_PATTERN.test(id) || isCredential(cfg, id)) return null;
  return id;
}

/** A Config value that players are shown: one bounded line, and never a credential. */
function publicConfigText(cfg, key, maxLength) {
  var value = cfg[key];
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  var text = String(value).replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim();
  return isCredential(cfg, text) ? '' : text.slice(0, maxLength).trim();
}

function isCredential(cfg, text) {
  return !!text && [cfg.token, cfg.admin_token].some(function(secret) {
    var value = String(secret == null ? '' : secret).trim();
    return value !== '' && text.indexOf(value) !== -1;
  });
}

function eventOpen(cfg, now) {
  var current = now || new Date();
  var start = parseEventBoundary(cfg.event_start, 'event_start');
  var end = parseEventBoundary(cfg.event_end, 'event_end');
  if (start && end && start.getTime() > end.getTime()) {
    throw new Error('event_start must be before event_end');
  }
  if (start && current.getTime() < start.getTime()) return false;
  if (end && current.getTime() > end.getTime()) return false;
  return true;
}

/**
 * Whether a claim that arrived outside the event window is for a drop from inside it.
 *
 * Returns the drop time, or the reason the claim stays closed. The time comes from the player's
 * computer and proves nothing, so it only ever helps within a limited period after event_end, for
 * a claim that names this event, and the row is marked for review. While the event is open the
 * reported time is not used at all: a wrong clock must not cost anyone a live drop.
 */
function lateClaimDecision(cfg, body, received) {
  var start = parseEventBoundary(cfg.event_start, 'event_start');
  var end = parseEventBoundary(cfg.event_end, 'event_end');
  if (!end || received.getTime() <= end.getTime()) return { reason: 'before event_start' };
  var droppedAt = dropTime(body);
  if (!body.eventId || !droppedAt) {
    return { reason: 'after event_end, with no event id or drop time' };
  }
  // Nothing is credited below, but the drop did reach the sheet. The Audit row is what an
  // organizer needs to decide it by hand.
  var uncounted = 'NOT COUNTED, drop reported at ' + sheetTime(droppedAt) + ': ';
  var hours = lateClaimHours(cfg);
  if (received.getTime() > end.getTime() + hours * 60 * 60 * 1000) {
    return { reason: uncounted + 'received more than ' + hours +
      (hours === 1 ? ' hour' : ' hours') + ' after event_end' };
  }
  // Received after event_end, so this also refuses a time in the future.
  if (body.droppedAt > end.getTime() || (start && body.droppedAt < start.getTime())) {
    return { reason: uncounted + 'the reported drop time is outside the event' };
  }
  return { droppedAt: droppedAt };
}

/** The drop time a claim reports, as a date, or null. An instant, so no time zone is involved. */
function dropTime(body) {
  if (typeof body.droppedAt !== 'number' || !isFinite(body.droppedAt)) return null;
  var date = new Date(body.droppedAt);
  return isNaN(date.getTime()) ? null : date;
}

/** A time as the organizer reads the rest of the sheet, with the zone spelled out. */
function sheetTime(date) {
  return Utilities.formatDate(date,
    SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(), 'yyyy-MM-dd HH:mm z');
}

/** Tell the client what to write in Discord, in the sheet's time zone instead of the player's. */
function withDropTime(result, body) {
  var droppedAt = dropTime(body);
  if (droppedAt) result.dropTime = sheetTime(droppedAt);
  return result;
}

function lateClaimHours(cfg) {
  var value = cfg.late_claim_hours;
  if (value == null || String(value).trim() === '') return LATE_CLAIM_HOURS;
  var hours = Object.prototype.toString.call(value) === '[object Date]' ? NaN : Number(value);
  if (!(hours >= 0 && hours <= LATE_CLAIM_MAX_HOURS)) {
    throw new Error('late_claim_hours must be a number from 0 to ' + LATE_CLAIM_MAX_HOURS);
  }
  return hours;
}

/** An ISO time for a date cell, or null for a blank or unreadable one. */
function isoOrNull(value) {
  if (value === '' || value == null) return null;
  var date = new Date(value);
  return isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Sheet date/time cells arrive as Date objects and therefore already represent an absolute
 * instant. Text boundaries are deliberately interpreted in the spreadsheet's timezone so
 * player, browser, and Apps Script timezones cannot change the event window.
 */
function parseEventBoundary(value, key) {
  if (value == null || String(value).trim() === '') return null;

  if (Object.prototype.toString.call(value) === '[object Date]') {
    if (!isNaN(value.getTime())) return value;
    throw new Error(key + ' is not a valid date/time');
  }

  var text = String(value).trim();
  var parsed;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {
    parsed = new Date(text);
  } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(text)) {
    var timeZone = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
    parsed = Utilities.parseDate(text, timeZone, 'yyyy-MM-dd HH:mm');
  } else {
    throw new Error(key +
      ' must be a Sheet date/time or text in yyyy-MM-dd HH:mm format');
  }

  if (!parsed || isNaN(parsed.getTime())) {
    throw new Error(key + ' is not a valid date/time');
  }
  return parsed;
}

function truthy(v) {
  return String(v).trim().toLowerCase() === 'true';
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------------------
// organizer tools: event validation
//
// Editor-only, like everything below this point. doGet and doPost dispatch to named handlers
// and must never reach any of it.
// ---------------------------------------------------------------------------

var SHEET_VALIDATION = 'Validation';
var VALIDATION_TITLE = 'Bingo with Dink Notifications Event Validation';
var FINDING_ERROR = 'ERROR';
var FINDING_WARNING = 'WARNING';

// The generated tokens are 36-character UUIDs. Anything much shorter was typed by hand.
var MIN_TOKEN_LENGTH = 16;

// Config rows whose values are sent to players. They must never hold a credential.
var PUBLIC_CONFIG_KEYS = ['event_id', 'event_name', 'verification_code'];

// Config rows that older versions read. The webhook is a live credential nothing uses.
var RETIRED_CONFIG_KEYS = ['discord_webhook', 'announce_from_backend'];

// Where setupLeaderboard puts its formulas, and the last row its team summary can spill into.
var LEADERBOARD_FORMULA_CELLS = ['A5', 'B5', 'C5', 'D5', 'E5', 'G5', 'A26', 'E25', 'E26'];
var LEADERBOARD_MAX_TEAMS = 20;

/**
 * Check the whole event configuration and list every problem on the Validation tab.
 *
 * Requests stop at the first problem they meet, so an organizer working from error responses
 * repairs one row at a time. This reports them all in one run. It writes to the Validation tab
 * and nowhere else: no event tab, credential, or claim changes.
 */
function validateEvent() {
  var now = new Date();
  var findings = collectEventFindings(now);
  writeValidationReport(findings, now);
  SpreadsheetApp.getUi().alert(validationSummary(findings) + '\n\n' +
    (findings.length ? 'Each problem and its fix is listed on the ' + SHEET_VALIDATION + ' tab.' :
      'Items, Teams, Claims, Config, and Leaderboard all passed.'));
}

/** Every detectable problem, in sheet order. Reads only. */
function collectEventFindings(now) {
  var findings = [];
  var tables = inspectSchema(findings);
  var catalog = tables[SHEET_ITEMS] ? inspectItems(tables[SHEET_ITEMS], findings) : null;
  var teams = tables[SHEET_TEAMS] ? inspectTeams(tables[SHEET_TEAMS], findings) : null;
  if (tables[SHEET_CLAIMS]) inspectClaims(tables[SHEET_CLAIMS], catalog, teams, findings);
  if (tables[SHEET_CONFIG]) inspectConfig(tables[SHEET_CONFIG], now, findings);
  inspectLeaderboard(teams, findings);

  // The checks above restate the request path's rules so they can keep going after a failure.
  // Before calling an event ready, ask the request path itself, so a rule added there and
  // forgotten here cannot produce a false "ready".
  if (!countFindings(findings, FINDING_ERROR)) {
    confirmWithBackend(SHEET_TEAMS, findings, function() { requireRoster(readRoster()); });
    confirmWithBackend(SHEET_CLAIMS, findings, function() { readClaims(readTiles()); });
    confirmWithBackend(SHEET_CONFIG, findings, function() { eventOpen(readConfig(), now); });
  }
  return findings;
}

function confirmWithBackend(sheetName, findings, check) {
  try {
    check();
  } catch (err) {
    addFinding(findings, FINDING_ERROR, sheetName, '', '',
      'Board and claim requests fail: ' + (err && err.message || err),
      'Correct the problem named here, then run validateEvent() again.');
  }
}

/**
 * Record one problem. Never pass a Config value: the report is an ordinary tab that gets
 * screenshotted and shared, so credentials are described only as missing or malformed.
 */
function addFinding(findings, severity, sheetName, row, field, problem, fix) {
  findings.push({
    severity: severity, sheet: sheetName, row: row, field: field, problem: problem, fix: fix
  });
}

function countFindings(findings, severity) {
  var n = 0;
  for (var i = 0; i < findings.length; i++) if (findings[i].severity === severity) n++;
  return n;
}

function validationSummary(findings) {
  var errors = countFindings(findings, FINDING_ERROR);
  var warnings = countFindings(findings, FINDING_WARNING);
  if (errors) return 'NOT READY: ' + errors + ' error(s), ' + warnings + ' warning(s)';
  if (warnings) return 'READY, with ' + warnings + ' warning(s) to review';
  return 'READY: no problems found';
}

/**
 * Check every tab against SHEET_HEADERS and return the ones whose columns can be read.
 *
 * Order matters as well as presence. Requests read columns by header but append rows by
 * position, and the Leaderboard formulas name column letters, so a tab with every column in
 * the wrong place reads correctly and then corrupts itself on the next write.
 */
function inspectSchema(findings) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var tables = {};
  for (var name in SHEET_HEADERS) {
    // Claims are still decided without these two; only the history and replay ledger are lost.
    var optional = name === SHEET_AUDIT || name === SHEET_ATTEMPTS;
    var severity = optional ? FINDING_WARNING : FINDING_ERROR;
    var sh = ss.getSheetByName(name);
    if (!sh) {
      addFinding(findings, severity, name, '', '', 'The tab is missing.',
        'Run setupSheet() to create it.');
      continue;
    }

    var values = sh.getDataRange().getValues();
    if (name === SHEET_CLAIMS) values = textValues(values);
    var columns = headerMap(values[0] || []);
    // The last column of these two is not needed: notes is for the organizer, and a sheet
    // without late_drop_at only loses late claims, which inspectClaims reports.
    var expected = name === SHEET_ITEMS || name === SHEET_CLAIMS ?
      SHEET_HEADERS[name].slice(0, -1) : SHEET_HEADERS[name];
    var missing = expected.filter(function(header) { return columns[header] == null; });
    for (var m = 0; m < missing.length; m++) {
      addFinding(findings, severity, name, 1, missing[m], 'The column is missing.',
        'Restore the header. For a sheet from an older version, run upgradeGroupedTiles().');
    }
    if (missing.length) continue;

    var misplaced = expected.filter(function(header, index) { return columns[header] !== index; });
    if (misplaced.length) {
      var derivedOnly = name === SHEET_ITEMS || name === SHEET_TEAMS;
      addFinding(findings, derivedOnly || name === SHEET_AUDIT ? FINDING_WARNING : FINDING_ERROR,
        name, 1, misplaced[0], derivedOnly ?
          'The columns are out of order, so the Leaderboard formulas read the wrong ones.' :
          'The columns are out of order or have an extra column among them, so values are ' +
          'written under the wrong headers.',
        'Arrange the first columns as: ' + expected.join(', ') +
          '. Move or delete anything between them.');
    }
    tables[name] = { sheet: sh, values: values, columns: columns };
  }
  return tables;
}

/**
 * Report every Items problem. Returns the tiles that could be read, for checking Claims.
 * An imported table brings its own rowRef, because its rows are lines or paths in a file.
 */
function inspectItems(table, findings) {
  var values = table.values;
  var rowRef = table.rowRef || function(row) { return 'row ' + row; };
  var columns = table.columns;
  var tiles = {};
  var order = [];
  var itemRows = {};

  for (var r = 1; r < values.length; r++) {
    if (values[r].join('') === '') continue;
    var row = r + 1;
    var tileId = String(values[r][columns.tile_id] || '').trim();
    var tileName = String(values[r][columns.tile_name] || '').trim();
    var itemText = String(values[r][columns.item_id]).trim();
    var itemId = /^\d+$/.test(itemText) ? parseInt(itemText, 10) : null;
    var points = numberOrOne(values[r][columns.points]);
    var required = numberOrOne(values[r][columns.required_count]);

    if (!tileId) itemsError(findings, row, 'tile_id', 'tile_id is blank.', 'Enter a tile id.');
    if (!tileName) {
      itemsError(findings, row, 'tile_name', 'tile_name is blank.', 'Enter a tile name.');
    }
    if (!String(values[r][columns.item_name] || '').trim()) {
      itemsError(findings, row, 'item_name', 'item_name is blank.', 'Enter the item name.');
    }
    if (itemId == null) {
      itemsError(findings, row, 'item_id', 'item_id is not a whole number.',
        'Enter the canonical OSRS item id from the wiki.');
    } else if (itemRows[itemId]) {
      itemsError(findings, row, 'item_id',
        'item_id ' + itemId + ' is already listed on ' + rowRef(itemRows[itemId]) + '.',
        'Keep one row for each item id.');
    } else {
      itemRows[itemId] = row;
    }
    if (!isFinite(points)) {
      itemsError(findings, row, 'points', 'points is not a number.',
        'Enter a number, or leave it blank for 1.');
    } else if (points < 0) {
      addFinding(findings, FINDING_WARNING, SHEET_ITEMS, row, 'points', 'points is negative.',
        'Check that this tile should subtract points.');
    }
    var requiredValid = isFinite(required) && Math.floor(required) === required && required >= 1;
    if (!requiredValid) {
      itemsError(findings, row, 'required_count',
        'required_count is not a whole number of at least 1.',
        'Enter how many distinct items complete the tile, or leave it blank for 1.');
    }

    if (!tileId) continue;
    var key = tileMapKey(tileId);
    var tile = tiles[key];
    if (!tile) {
      tile = tiles[key] = {
        id: tileId, row: row, ref: rowRef(row), name: tileName, points: points, required: required,
        requiredValid: requiredValid, items: {}, optionCount: 0, unreadable: false
      };
      order.push(tile);
    } else {
      // Compared field by field so a row with two mistakes is reported as two.
      if (tileName && tile.name && tile.name !== tileName) {
        inconsistentTile(findings, row, 'tile_name', tile);
      }
      if (isFinite(points) && isFinite(tile.points) && tile.points !== points) {
        inconsistentTile(findings, row, 'points', tile);
      }
      if (requiredValid && tile.requiredValid && tile.required !== required) {
        inconsistentTile(findings, row, 'required_count', tile);
      }
    }
    if (itemId == null) {
      tile.unreadable = true;
    } else if (!tile.items[itemId]) {
      tile.items[itemId] = true;
      tile.optionCount++;
    }
  }

  for (var t = 0; t < order.length; t++) {
    // An unreadable option is already reported and may be the one that makes up the count.
    if (order[t].requiredValid && !order[t].unreadable &&
        order[t].required > order[t].optionCount) {
      itemsError(findings, order[t].row, 'required_count',
        'tile_id "' + order[t].id + '" requires ' + order[t].required + ' items but lists ' +
        order[t].optionCount + '.', 'Lower required_count or add the missing options.');
    }
  }
  if (!order.length) {
    itemsError(findings, '', '', 'The board has no tiles.', 'Add at least one item row.');
  }
  return tiles;
}

function itemsError(findings, row, field, problem, fix) {
  addFinding(findings, FINDING_ERROR, SHEET_ITEMS, row, field, problem, fix);
}

function inconsistentTile(findings, row, field, tile) {
  itemsError(findings, row, field,
    field + ' differs from ' + tile.ref + ', which has the same tile_id "' + tile.id + '".',
    'Repeat the same ' + field + ' on every row of the tile, or give this row its own tile_id.');
}

/** A blank points or required_count means 1, as readTiles treats it. */
function numberOrOne(value) {
  return value === '' || value == null ? 1 : Number(value);
}

/** Report every Teams problem. Returns the exact team names in use. */
function inspectTeams(table, findings) {
  var values = table.values;
  var columns = table.columns;
  var playerRows = {};
  var spellings = {};
  var teams = { names: {}, count: 0 };
  var players = 0;

  for (var r = 1; r < values.length; r++) {
    var row = r + 1;
    var rsn = String(values[r][columns.rsn] || '').trim();
    // Untrimmed: requests trim the team but the Leaderboard formulas do not.
    var rawTeam = String(values[r][columns.team] || '');
    var team = rawTeam.trim();
    if (!rsn && !team) continue;

    var key = normalizeRsn(rsn);
    if (!key) {
      addFinding(findings, FINDING_ERROR, SHEET_TEAMS, row, 'rsn',
        rsn ? 'rsn has no usable characters.' : 'A team is assigned with no rsn.',
        'Enter the RuneScape name, or clear the row.');
    } else if (playerRows['$' + key]) {
      addFinding(findings, FINDING_ERROR, SHEET_TEAMS, row, 'rsn',
        '"' + rsn + '" is the same RuneScape name as row ' + playerRows['$' + key] +
        '; case, _ and repeated spaces are ignored.', 'Keep one row for each player.');
    } else {
      playerRows['$' + key] = row;
      players++;
    }

    if (!team) {
      addFinding(findings, FINDING_ERROR, SHEET_TEAMS, row, 'team', 'The player has no team.',
        'Enter a team, or clear the row.');
      continue;
    }
    if (!teams.names['$' + team]) {
      teams.names['$' + team] = true;
      teams.count++;
    }
    var teamKey = '$' + team.replace(/[\s_]+/g, ' ').toLowerCase();
    var first = spellings[teamKey];
    if (!first) {
      spellings[teamKey] = { raw: rawTeam, row: row };
    } else if (first.raw !== rawTeam) {
      addFinding(findings, FINDING_WARNING, SHEET_TEAMS, row, 'team',
        '"' + rawTeam + '" looks like "' + first.raw + '" on row ' + first.row +
        ' but is not identical. Team names are exact, so these can count as separate teams.',
        'Use one spelling, with the same capitals and no extra spaces.');
    }
  }
  if (!players) {
    addFinding(findings, FINDING_ERROR, SHEET_TEAMS, '', '', 'No players are listed.',
      'Add a row for each player.');
  }
  return teams;
}

/**
 * Report every Claims problem. claim_id and source come from whoever submitted the claim, so
 * they are located by row and never repeated.
 */
function inspectClaims(table, tiles, teams, findings) {
  var values = table.values;
  var columns = table.columns;
  var contributionRows = {};
  var claimIdRows = {};
  var lateColumn = columns[LATE_COLUMN];
  if (lateColumn == null) {
    addFinding(findings, FINDING_WARNING, SHEET_CLAIMS, 1, LATE_COLUMN,
      'The column is missing, so a claim that arrives after event_end cannot be recorded.',
      'Run setupSheet() to add it.');
  }

  for (var r = 1; r < values.length; r++) {
    if (values[r].join('') === '') continue;
    var row = r + 1;
    var team = String(values[r][columns.team] || '').trim();
    var tileId = String(values[r][columns.tile_id] || '').trim();
    var itemId = parseInt(values[r][columns.item_id], 10);
    if (!team || !tileId || isNaN(itemId)) {
      addFinding(findings, FINDING_WARNING, SHEET_CLAIMS, row, '',
        'The row has no team, tile_id, or numeric item_id, so it is ignored.',
        'Complete the row if it should count, or delete it.');
      continue;
    }

    // Without a readable Items tab every row would be reported for the same missing cause.
    if (tiles) {
      var tile = tiles[tileMapKey(tileId)];
      if (!tile) {
        claimsError(findings, row, 'tile_id', 'tile_id "' + tileId + '" is not in Items.',
          'Restore the tile in Items, or remove the row.');
      } else if (!tile.items[itemId]) {
        claimsError(findings, row, 'item_id',
          'item_id ' + itemId + ' is not an option of tile_id "' + tileId + '".',
          'Restore the option in Items, or remove the row.');
      }
    }
    if (teams && !teams.names['$' + team]) {
      addFinding(findings, FINDING_WARNING, SHEET_CLAIMS, row, 'team',
        '"' + team + '" is not a team on the Teams tab, so nobody receives this progress.',
        'Correct the spelling, or remove the row.');
    }

    var contributionKey = JSON.stringify([team, tileId, itemId]);
    if (contributionRows[contributionKey]) {
      claimsError(findings, row, 'item_id', 'The same team, tile, and item are credited on row ' +
        contributionRows[contributionKey] + '.', 'Remove one of the two rows.');
    } else {
      contributionRows[contributionKey] = row;
    }

    var claimId = String(values[r][columns.claim_id] || '');
    if (claimId && claimIdRows['$' + claimId]) {
      claimsError(findings, row, 'claim_id', 'claim_id is the same as on row ' +
        claimIdRows['$' + claimId] + '.', 'Clear claim_id on the row that was copied.');
    } else if (claimId) {
      claimIdRows['$' + claimId] = row;
    }

    if (lateColumn != null && String(values[r][lateColumn]).trim() !== '') {
      addFinding(findings, FINDING_WARNING, SHEET_CLAIMS, row, LATE_COLUMN,
        'A late claim: it arrived after event_end, for a drop the player\'s client says came before.',
        'Check it against the Discord post. Remove the row if it should not count.');
    }

    var claimedAt = values[r][columns.claimed_at];
    if (claimedAt && isNaN(new Date(claimedAt).getTime())) {
      claimsError(findings, row, 'claimed_at', 'claimed_at is not a date/time.',
        'Enter a Sheet date/time, or clear the cell.');
    }
  }
}

function claimsError(findings, row, field, problem, fix) {
  addFinding(findings, FINDING_ERROR, SHEET_CLAIMS, row, field, problem, fix);
}

/** Report every Config problem without repeating any value, or any key it does not know. */
function inspectConfig(table, now, findings) {
  var known = ['token', 'admin_token', 'event_start', 'event_end', 'late_claim_hours'].concat(
    PUBLIC_CONFIG_KEYS, RETIRED_CONFIG_KEYS);
  var entries = {};
  for (var r = 1; r < table.values.length; r++) {
    var key = String(table.values[r][0]).trim();
    if (known.indexOf(key) === -1) continue;
    if (entries[key]) {
      addFinding(findings, FINDING_WARNING, SHEET_CONFIG, r + 1, key,
        key + ' is also set on row ' + entries[key].row + '; only the last row is used.',
        'Keep one ' + key + ' row.');
    }
    entries[key] = { row: r + 1, value: table.values[r][1] };
  }

  inspectToken(entries.token, 'token', findings);
  inspectToken(entries.admin_token, 'admin_token', findings);
  if (entries.token && entries.admin_token && String(entries.token.value).trim() &&
      String(entries.token.value) === String(entries.admin_token.value)) {
    addFinding(findings, FINDING_ERROR, SHEET_CONFIG, entries.admin_token.row, 'admin_token',
      'admin_token is the same as token, so every player can remove claims.',
      'Replace admin_token with a different value.');
  }

  inspectEventId(entries, findings);
  inspectPublicText(entries, 'event_name', EVENT_NAME_MAX_LENGTH, findings);
  inspectPublicText(entries, 'verification_code', VERIFICATION_CODE_MAX_LENGTH, findings);

  var start = inspectBoundary(entries.event_start, 'event_start', findings);
  var end = inspectBoundary(entries.event_end, 'event_end', findings);
  if (start && end && start.getTime() > end.getTime()) {
    addFinding(findings, FINDING_ERROR, SHEET_CONFIG, entries.event_end.row, 'event_end',
      'event_end is before event_start.', 'Correct whichever boundary is wrong.');
  } else if (end && end.getTime() < now.getTime()) {
    addFinding(findings, FINDING_WARNING, SHEET_CONFIG, entries.event_end.row, 'event_end',
      'event_end has already passed, so every new drop is rejected.',
      'Set the end of the next event, or leave it if this one is over.');
  }

  if (entries.late_claim_hours) {
    try {
      lateClaimHours({ late_claim_hours: entries.late_claim_hours.value });
    } catch (err) {
      addFinding(findings, FINDING_ERROR, SHEET_CONFIG, entries.late_claim_hours.row,
        'late_claim_hours', 'late_claim_hours is not a number from 0 to ' + LATE_CLAIM_MAX_HOURS +
        ', so claims that arrive after event_end fail.',
        'Enter a number of hours, or leave it blank for ' + LATE_CLAIM_HOURS + '.');
    }
  }

  for (var i = 0; i < RETIRED_CONFIG_KEYS.length; i++) {
    var retired = entries[RETIRED_CONFIG_KEYS[i]];
    if (!retired) continue;
    addFinding(findings, FINDING_WARNING, SHEET_CONFIG, retired.row, RETIRED_CONFIG_KEYS[i],
      'This setting is from an older version and is no longer read.',
      RETIRED_CONFIG_KEYS[i] === 'discord_webhook' ?
        'Delete the row. If it ever held a webhook, delete that webhook in Discord too.' :
        'Delete the row.');
  }
}

function inspectToken(entry, key, findings) {
  if (!entry || entry.value == null || String(entry.value).trim() === '') {
    addFinding(findings, FINDING_ERROR, SHEET_CONFIG, entry ? entry.row : '', key,
      key + ' is missing, so requests that need it are refused.',
      'Enter a long random value, such as a new UUID.');
    return;
  }
  var text = String(entry.value);
  if (typeof entry.value !== 'string' || text !== text.trim()) {
    addFinding(findings, FINDING_ERROR, SHEET_CONFIG, entry.row, key,
      key + ' has an invalid format: it must be plain text with no spaces around it.',
      'Replace it with a new UUID.');
  } else if (text.length < MIN_TOKEN_LENGTH) {
    addFinding(findings, FINDING_WARNING, SHEET_CONFIG, entry.row, key,
      key + ' is short enough to guess.', 'Replace it with a new UUID.');
  }
}

/** The Config credentials in the shape the request path reads them. */
function configCredentials(entries) {
  return {
    token: entries.token && entries.token.value,
    admin_token: entries.admin_token && entries.admin_token.value
  };
}

function inspectEventId(entries, findings) {
  var entry = entries.event_id;
  if (!entry || String(entry.value).trim() === '') {
    addFinding(findings, FINDING_WARNING, SHEET_CONFIG, entry ? entry.row : '', 'event_id',
      'event_id is missing, so players cannot tell this event from another one.',
      'Run setupSheet() to fill it in.');
    return;
  }
  var cfg = configCredentials(entries);
  if (isCredential(cfg, String(entry.value))) {
    publicCredential(entry, 'event_id', findings);
    return;
  }
  cfg.event_id = entry.value;
  if (!eventIdOf(cfg)) {
    addFinding(findings, FINDING_ERROR, SHEET_CONFIG, entry.row, 'event_id',
      'event_id is not 8 to 64 letters, digits, and hyphens stored as text, so it is ignored.',
      'Clear the cell and run setupSheet() to generate one.');
  }
}

/** Check a value that players are shown. A blank one is allowed. */
function inspectPublicText(entries, key, maxLength, findings) {
  var entry = entries[key];
  if (!entry || entry.value === '' || entry.value == null) return;
  var cfg = configCredentials(entries);
  if (isCredential(cfg, String(entry.value))) {
    publicCredential(entry, key, findings);
    return;
  }
  cfg[key] = entry.value;
  if (publicConfigText(cfg, key, maxLength) !== String(entry.value).trim()) {
    addFinding(findings, FINDING_WARNING, SHEET_CONFIG, entry.row, key,
      key + ' is not one line of text of at most ' + maxLength +
      ' characters, so players see it shortened or not at all.',
      'Shorten it, and format the cell as plain text if Sheets turned it into a date.');
  }
}

function publicCredential(entry, key, findings) {
  addFinding(findings, FINDING_ERROR, SHEET_CONFIG, entry.row, key,
    key + ' contains one of the tokens. Players are shown this value, so it is not sent.',
    'Replace it with something that is not a credential.');
}

function inspectBoundary(entry, key, findings) {
  if (!entry) return null;
  try {
    return parseEventBoundary(entry.value, key);
  } catch (err) {
    addFinding(findings, FINDING_ERROR, SHEET_CONFIG, entry.row, key,
      key + ' is not a date/time the backend can read.',
      'Enter a Sheet date/time, or text as yyyy-MM-dd HH:mm.');
    return null;
  }
}

function inspectLeaderboard(teams, findings) {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LEADERBOARD);
  var fix = 'Run refreshLeaderboard().';
  if (!sh) {
    addFinding(findings, FINDING_WARNING, SHEET_LEADERBOARD, '', '', 'The tab is missing.', fix);
    return;
  }
  var range = sh.getRange('A1:G26');
  var formulas = range.getFormulas();
  var shown = range.getDisplayValues();
  for (var i = 0; i < LEADERBOARD_FORMULA_CELLS.length; i++) {
    var cell = LEADERBOARD_FORMULA_CELLS[i];
    var column = cell.charCodeAt(0) - 65;
    var row = parseInt(cell.substring(1), 10);
    if (!formulas[row - 1][column]) {
      addFinding(findings, FINDING_WARNING, SHEET_LEADERBOARD, row, cell,
        'The formula is missing or was typed over.', fix);
    } else if (String(shown[row - 1][column]).charAt(0) === '#') {
      addFinding(findings, FINDING_WARNING, SHEET_LEADERBOARD, row, cell,
        'The formula shows an error, usually because something was typed where it spills.',
        'Clear anything typed on the tab, then run refreshLeaderboard().');
    }
  }
  if (teams && teams.count > LEADERBOARD_MAX_TEAMS) {
    addFinding(findings, FINDING_WARNING, SHEET_LEADERBOARD, '', '',
      'The team summary has room for ' + LEADERBOARD_MAX_TEAMS + ' teams and there are ' +
      teams.count + '.', 'Claims are unaffected. Use fewer teams if you need the summary.');
  }
}

/** Replace the Validation tab's contents. Refuses a tab of that name it did not write. */
function writeValidationReport(findings, now) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_VALIDATION);
  if (!sh) {
    sh = ss.insertSheet(SHEET_VALIDATION);
  } else if (sh.getLastRow() > 0) {
    if (sh.getRange(1, 1).getValue() !== VALIDATION_TITLE) {
      throw new Error('The ' + SHEET_VALIDATION +
        ' tab holds something else; rename it and run validateEvent() again');
    }
    sh.getDataRange().clearContent();
  }

  var rows = [
    [VALIDATION_TITLE, '', '', '', '', ''],
    [validationSummary(findings), '', '', '', '', ''],
    ['Checked', now, '', '', '', ''],
    ['Severity', 'Sheet', 'Row', 'Field', 'Problem', 'How to fix']
  ];
  for (var i = 0; i < findings.length; i++) {
    var f = findings[i];
    rows.push([f.severity, f.sheet, f.row, f.field, sheetText(f.problem), sheetText(f.fix)]);
  }
  if (rows.length > sh.getMaxRows()) {
    sh.insertRowsAfter(sh.getMaxRows(), rows.length - sh.getMaxRows());
  }
  sh.getRange(1, 1, rows.length, 6).setValues(rows);
  sh.getRange(1, 1, 2, 1).setFontWeight('bold');
  sh.getRange(4, 1, 1, 6).setFontWeight('bold').setBackground('#f1f3f4');
  sh.setColumnWidths(5, 2, 420);
}

// ---------------------------------------------------------------------------
// organizer tools: starting a new event
// ---------------------------------------------------------------------------

var NEW_EVENT_PHRASE = 'NEW EVENT';

// Everything a new event starts without. Attempts is here because an old claim id must not
// answer for a new drop.
var EVENT_HISTORY_SHEETS = [SHEET_CLAIMS, SHEET_ATTEMPTS, SHEET_AUDIT];

// How long the reset keeps the script lock after replacing the tokens. A claim checks its
// token before it waits for the lock, so one that arrived with the old token could otherwise
// take the lock next and write an old drop into the new event. Longer than LOCK_TIMEOUT_MS
// means every such claim gives up first, and its retry presents a token that no longer works.
var RESET_DRAIN_MS = LOCK_TIMEOUT_MS + 5000;

/**
 * Archive the finished event and leave the sheet empty for the next one.
 *
 * Claims, Attempts, and Audit are copied to dated tabs, checked against the originals, and
 * only then cleared. Both tokens and the event id are replaced, and the event name, code, and
 * window are blanked. Items and Teams
 * are left alone. Run from the Apps Script editor; the confirmation opens in the spreadsheet.
 */
function startNewEvent() {
  var ui = SpreadsheetApp.getUi();
  // Before the lock: Apps Script drops locks while a dialog is open.
  var answer = ui.prompt('Start a new event?',
    'This copies Claims, Attempts, and Audit to dated archive tabs and clears the live ones, ' +
    'replaces both tokens and event_id so every player is disconnected, and blanks ' +
    'event_name, verification_code, event_start, and event_end. Items and Teams are not changed.' +
    '\n\nDrops from the old event that have not reached the sheet yet can no longer be ' +
    'claimed, so wait until late_claim_hours have passed since event_end.' +
    '\n\nType ' + NEW_EVENT_PHRASE + ' to continue.',
    ui.ButtonSet.OK_CANCEL);
  if (answer.getSelectedButton() !== ui.Button.OK ||
      String(answer.getResponseText()).trim().toUpperCase() !== NEW_EVENT_PHRASE) {
    ui.alert('Nothing was changed.');
    return;
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_TIMEOUT_MS)) {
    throw new Error('Could not acquire the script lock. Nothing was changed; try again.');
  }
  var result;
  try {
    result = resetEventLocked(new Date());
  } finally {
    lock.releaseLock();
  }

  ui.alert('The sheet is ready for a new event.\n\n' +
    (result.archives.length ? 'Archived to: ' + result.archives.join(', ') + '.' :
      'There was no history to archive.') +
    (result.leaderboardReady ? '' :
      '\n\nThe Leaderboard could not be refreshed. Run refreshLeaderboard().') +
    '\n\nNext:\n1. Update Items and Teams.\n' +
    '2. Set event_name, verification_code, event_start, and event_end in Config. While the dates are blank the event is open.\n' +
    '3. Run validateEvent().\n' +
    '4. Send players the new token from Config. The /exec URL has not changed.');
}

/** The reset itself. The caller holds the script lock and has the organizer's confirmation. */
function resetEventLocked(now) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var problems = [];
  var tables = inspectSchema(problems);
  var blocking = problems.filter(function(f) { return f.severity === FINDING_ERROR; });
  if (blocking.length) {
    throw new Error('Nothing was changed. Fix the sheet first: ' + blocking.map(function(f) {
      return f.sheet + (f.field ? ' ' + f.field : '') + ': ' + f.problem;
    }).join(' '));
  }

  var archives = archiveHistory(ss, now);
  var names = archives.map(function(archive) { return archive.name; });
  try {
    var cfg = tables[SHEET_CONFIG].sheet;
    setConfigValue(cfg, 'token', Utilities.getUuid());
    setConfigValue(cfg, 'admin_token', Utilities.getUuid());
    // With the tokens, so no claim is ever checked against a new token and the old event.
    setConfigValue(cfg, 'event_id', Utilities.getUuid());
    setConfigValue(cfg, 'event_name', '');
    setConfigValue(cfg, 'verification_code', '');
    SpreadsheetApp.flush();
    Utilities.sleep(RESET_DRAIN_MS);

    // The lock stops this script, not someone editing the sheet in a browser during the wait.
    archives.forEach(verifyArchive);
    archives.forEach(function(archive) { clearDataRows(archive.source); });
    // Last, so an interrupted reset keeps the old window rather than opening the event.
    setConfigValue(cfg, 'event_start', '');
    setConfigValue(cfg, 'event_end', '');
    SpreadsheetApp.flush();
  } catch (err) {
    throw new Error('The reset did not finish. ' +
      (names.length ? 'The history is safe in: ' + names.join(', ') + '. ' : '') +
      'Run startNewEvent() again before sending out a token. ' + (err && err.message || err));
  }

  var leaderboardReady = true;
  try {
    var leaderboard = ss.getSheetByName(SHEET_LEADERBOARD);
    setupLeaderboard(leaderboard || ss.insertSheet(SHEET_LEADERBOARD));
    SpreadsheetApp.flush();
  } catch (err) {
    // Derived view only; the event itself is already reset.
    console.error('leaderboard refresh failed: ' + err);
    leaderboardReady = false;
  }
  return { archives: names, leaderboardReady: leaderboardReady };
}

/**
 * Copy every history tab that has rows, and check each copy. Changes no live tab: if any copy
 * fails, the ones already made are removed and the event is exactly as it was.
 */
function archiveHistory(ss, now) {
  var stamp = Utilities.formatDate(now, ss.getSpreadsheetTimeZone(), 'yyyy-MM-dd HH.mm.ss');
  var archives = [];
  try {
    EVENT_HISTORY_SHEETS.forEach(function(name) {
      var source = ss.getSheetByName(name);
      if (!source || source.getLastRow() <= 1) return;
      var archive = { source: source, copy: source.copyTo(ss), name: name + ' ' + stamp };
      archives.push(archive);
      archive.copy.setName(archive.name);
    });
    SpreadsheetApp.flush();
    archives.forEach(verifyArchive);
  } catch (err) {
    archives.forEach(function(archive) {
      try {
        ss.deleteSheet(archive.copy);
      } catch (cleanupErr) {
        console.error('could not remove an incomplete archive tab: ' + cleanupErr);
      }
    });
    throw new Error('Archiving failed, so nothing was cleared and the tokens still work. ' +
      (err && err.message || err));
  }
  return archives;
}

function verifyArchive(archive) {
  var live = JSON.stringify(archive.source.getDataRange().getValues());
  if (JSON.stringify(archive.copy.getDataRange().getValues()) !== live) {
    throw new Error('"' + archive.name + '" does not match the live tab.');
  }
}

/** Clear contents rather than delete rows, which keeps formats and the Leaderboard's ranges. */
function clearDataRows(sh) {
  sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).clearContent();
}

/** Set every row holding this key, so a duplicate row cannot keep an old credential alive. */
function setConfigValue(sh, key, value) {
  var values = sh.getDataRange().getValues();
  var found = false;
  for (var r = 1; r < values.length; r++) {
    if (String(values[r][0]).trim() !== key) continue;
    sh.getRange(r + 1, 2).setValue(value);
    found = true;
  }
  if (!found) sh.appendRow([key, value]);
}

/**
 * Add the Config rows this version introduced, leaving every value that is already there.
 *
 * An event_id is generated only when the cell is blank: replacing one mid-event would make
 * every connected player's claims belong to a different event.
 */
function ensureEventMetadata(sh) {
  var defaults = { event_id: Utilities.getUuid(), event_name: '', verification_code: '',
    late_claim_hours: LATE_CLAIM_HOURS };
  for (var key in defaults) {
    var row = configRow(sh, key);
    if (!row) {
      sh.appendRow([key, '']);
      row = configRow(sh, key);
    }
    var cell = sh.getRange(row, 2);
    if (String(cell.getValue()).trim() !== '') continue;
    // Text, so Sheets keeps "0042" as typed and does not turn "2026-01" into a date.
    if (typeof defaults[key] === 'string') cell.setNumberFormat('@');
    if (defaults[key] !== '') cell.setValue(defaults[key]);
  }
}

/** Add the late-claim column after the last one, for a Claims tab that predates it. */
function ensureLateColumn(sh) {
  var headers = sh.getDataRange().getValues()[0] || [];
  if (headerMap(headers)[LATE_COLUMN] != null) return;
  var column = headers.length + 1;
  if (sh.getMaxColumns() < column) sh.insertColumnsAfter(sh.getMaxColumns(), 1);
  sh.getRange(1, column).setValue(LATE_COLUMN).setFontWeight('bold');
}

/** The last row holding this key, which is the one readConfig uses, or 0. */
function configRow(sh, key) {
  var values = sh.getDataRange().getValues();
  for (var r = values.length - 1; r >= 1; r--) {
    if (String(values[r][0]).trim() === key) return r + 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// organizer tools: spreadsheet menu
// ---------------------------------------------------------------------------

/** Runs when the spreadsheet opens. It may only build the menu: it has no other permission. */
function onOpen() {
  SpreadsheetApp.getUi().createMenu('Bingo')
    .addItem('Import board…', 'importBoard')
    .addItem('Correct claims…', 'correctClaims')
    .addToUi();
}

// The pages below are fixed text. Sheet values and pasted input reach them only through
// google.script.run and are shown with textContent, because claim fields come from players.
var PAGE_STYLE = '<base target="_top"><style>' +
  'body{font:13px Arial,sans-serif;margin:12px;color:#202124}' +
  'textarea,input[type=search]{width:100%;box-sizing:border-box;font:inherit}' +
  'textarea{height:220px;font-family:monospace;white-space:pre}' +
  'button{margin:6px 6px 6px 0;padding:5px 10px}h3{margin:12px 0 4px;font-size:13px}' +
  'ul{margin:0;padding-left:18px}.bad{color:#b3261e}.muted{color:#5f6368}' +
  '.tile{border-top:1px solid #dadce0;padding:8px 0}</style>';

// ---------------------------------------------------------------------------
// organizer tools: board import
// ---------------------------------------------------------------------------

/** Open the import dialog. Nothing changes until a preview has been shown and confirmed. */
function importBoard() {
  SpreadsheetApp.getUi().showModalDialog(
    HtmlService.createHtmlOutput(PAGE_STYLE + IMPORT_PAGE).setWidth(720).setHeight(580),
    'Import board');
}

/** Describe what importing this text would do. Reads only. */
function previewBoardImport(text) {
  var plan = planBoardImport(text);
  return {
    errors: plan.errors, warnings: plan.warnings, changes: plan.changes,
    conflicts: plan.conflicts, effects: plan.effects, stamp: plan.stamp
  };
}

/**
 * Replace Items with a previewed import.
 *
 * `stamp` comes from the preview. Everything is worked out again under the lock, and a stamp
 * that no longer matches means the organizer confirmed something other than what would happen.
 */
function applyBoardImport(text, stamp, acceptConflicts) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_TIMEOUT_MS)) {
    throw new Error('Nothing was changed. The sheet is busy recording a claim; try again.');
  }
  try {
    var plan = planBoardImport(text);
    if (plan.errors.length) throw new Error('Nothing was changed. ' + plan.errors.join(' '));
    if (!stamp || plan.stamp !== stamp) {
      throw new Error('Nothing was changed. The board or its claims are different from the ' +
        'preview; preview the import again.');
    }
    if (!plan.changes.length) throw new Error('Nothing was changed. Items already matches.');
    if (plan.conflicts.length && acceptConflicts !== true) {
      throw new Error('Nothing was changed. Confirm the conflicts with Claims first.');
    }
    return replaceItemsLocked(plan, new Date());
  } finally {
    lock.releaseLock();
  }
}

/** Parse, validate, and compare an import with the live sheet. Reads only. */
function planBoardImport(text) {
  var plan = {
    errors: [], warnings: [], changes: [], conflicts: [], effects: [], stamp: '',
    sheet: null, rows: [], usedRows: 0
  };
  var board = parseBoard(text, plan.errors);
  var tiles = null;
  if (board) {
    var findings = [];
    tiles = inspectItems(board, findings);
    findings.forEach(function(f) {
      (f.severity === FINDING_ERROR ? plan.errors : plan.warnings).push(
        (f.row === '' ? '' : board.rowRef(f.row) + (f.field ? ', ' + f.field : '') + ': ') +
        f.problem + ' ' + f.fix);
    });
    inspectImportText(board, plan.errors);
  }

  var problems = [];
  var tables = inspectSchema(problems);
  problems.forEach(function(f) {
    if (f.severity === FINDING_ERROR && (f.sheet === SHEET_ITEMS || f.sheet === SHEET_CLAIMS)) {
      plan.errors.push(f.sheet + (f.field ? ' ' + f.field : '') + ': ' + f.problem + ' ' + f.fix);
    }
  });
  var items = tables[SHEET_ITEMS];
  if (items) inspectImportTarget(items, plan.errors);
  if (plan.errors.length) return plan;

  plan.sheet = items.sheet;
  plan.usedRows = items.values.length - 1;
  plan.rows = itemRows(board);
  // The request path has the last word, so a rule added there cannot be missed here.
  try {
    buildTileCatalog(plan.rows.map(function(row) {
      return {
        tileId: row[0], tileName: row[1], itemId: row[2], itemName: row[3],
        points: row[4], required: row[5]
      };
    }));
  } catch (err) {
    plan.errors.push('The backend rejects this board: ' + (err && err.message || err));
    return plan;
  }

  var current = itemRows(items);
  plan.changes = diffBoards(current, plan.rows);
  var claimFindings = [];
  inspectClaims(tables[SHEET_CLAIMS], tiles, null, claimFindings);
  claimFindings.forEach(function(f) {
    if (f.severity === FINDING_ERROR) {
      plan.conflicts.push('Claims row ' + f.row + ': ' + f.problem);
    }
  });
  plan.effects = importEffects(current, plan.rows, tables[SHEET_CLAIMS]);
  plan.stamp = JSON.stringify([items.values, plan.rows, plan.conflicts, plan.effects]);
  return plan;
}

/** Text that Sheets would evaluate, or store without its first character, is refused. */
function inspectImportText(board, errors) {
  ['tile_id', 'tile_name', 'item_name', 'notes'].forEach(function(field) {
    for (var r = 1; r < board.values.length; r++) {
      var value = String(board.values[r][board.columns[field]] || '');
      if (value && (FORMULA_PREFIX + "'").indexOf(value.charAt(0)) !== -1) {
        errors.push(board.rowRef(r + 1) + ', ' + field + ": Text cannot start with =, +, -, @, or '.");
      }
    }
  });
}

/** The import replaces whole rows, so it needs the standard columns and nothing beside them. */
function inspectImportTarget(items, errors) {
  var headers = SHEET_HEADERS[SHEET_ITEMS];
  var actual = items.values[0].map(function(header) { return String(header).trim(); });
  if (actual.slice(0, headers.length).join() !== headers.join()) {
    errors.push('Items: the first columns must be ' + headers.join(', ') + '.');
  }
  var extra = items.values.some(function(row) {
    return row.slice(headers.length).join('') !== '';
  });
  if (extra) {
    errors.push('Items: there is data to the right of notes, which would no longer line up ' +
      'with its row. Move it to another tab first.');
  }
}

/** Rows in Items column order, with blanks and ids read the way readTiles reads them. */
function itemRows(table) {
  var c = table.columns;
  var rows = [];
  for (var r = 1; r < table.values.length; r++) {
    var row = table.values[r];
    if (row.join('') === '') continue;
    var itemId = String(row[c.item_id]).trim();
    rows.push([
      String(row[c.tile_id] || '').trim(),
      String(row[c.tile_name] || '').trim(),
      /^\d+$/.test(itemId) ? parseInt(itemId, 10) : itemId,
      String(row[c.item_name] || '').trim(),
      numberOrOne(row[c.points]),
      numberOrOne(row[c.required_count]),
      String(row[c.notes] || '').trim()
    ]);
  }
  return rows;
}

/**
 * Parse CSV or JSON into the same shape inspectItems reads from the sheet, plus a rowRef that
 * names a row the way the organizer sees it in their file. Returns null after a syntax error.
 */
function parseBoard(text, errors) {
  var source = String(text == null ? '' : text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!source.trim()) {
    errors.push('There is nothing to import.');
    return null;
  }
  var before = errors.length;
  var board = /^\s*[{\[]/.test(source) ?
    parseJsonBoard(source, errors) : parseCsvBoard(source, errors);
  return errors.length === before ? board : null;
}

/** Each record sits at its own line number, so findings point at the line in the file. */
function parseCsvBoard(text, errors) {
  var records = parseCsv(text, errors);
  if (!records) return null;
  records = records.filter(function(record) { return record.cells.join('') !== ''; });
  if (!records.length) {
    errors.push('There is nothing to import.');
    return null;
  }
  var headers = SHEET_HEADERS[SHEET_ITEMS];
  var given = records[0].cells;
  given.forEach(function(name, index) {
    if (headers.indexOf(name) === -1) {
      errors.push('line ' + records[0].line + ': Unknown column "' + name + '". Use: ' +
        headers.join(', ') + '.');
    } else if (given.indexOf(name) !== index) {
      errors.push('line ' + records[0].line + ': The column ' + name + ' appears twice.');
    }
  });
  headers.forEach(function(name) {
    if (name !== 'notes' && given.indexOf(name) === -1) {
      errors.push('line ' + records[0].line + ': The column ' + name + ' is missing.');
    }
  });

  var values = [headers];
  records.slice(1).forEach(function(record) {
    if (record.cells.length !== given.length) {
      errors.push('line ' + record.line + ': Expected ' + given.length + ' values and found ' +
        record.cells.length + '. Put quotes around a value that contains a comma.');
      return;
    }
    while (values.length < record.line - 1) values.push([]);
    values.push(headers.map(function(name) {
      var at = given.indexOf(name);
      return at === -1 ? '' : record.cells[at];
    }));
  });
  return {
    values: values, columns: headerMap(headers), rowRef: function(row) { return 'line ' + row; }
  };
}

/** Split CSV into trimmed cells, with quoted commas, line breaks, and doubled quotes. */
function parseCsv(text, errors) {
  var records = [];
  var line = 1;
  var record = { line: 1, cells: [] };
  var cell = '';
  var quoted = false; // inside quotes
  var closed = false; // after the closing quote
  var openedOn = 0;
  for (var i = 0; i <= text.length; i++) {
    var ch = i < text.length ? text.charAt(i) : '';
    if (quoted) {
      if (ch === '') {
        errors.push('line ' + openedOn + ': A quoted value is never closed.');
        return null;
      }
      if (ch === '"' && text.charAt(i + 1) === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
        closed = true;
      } else {
        if (ch === '\n') line++;
        cell += ch;
      }
    } else if (ch === ',' || ch === '\n' || ch === '') {
      record.cells.push(cell.trim());
      cell = '';
      closed = false;
      if (ch !== ',') {
        records.push(record);
        record = { line: ++line, cells: [] };
      }
    } else if (ch === '"' && !closed && !cell.trim()) {
      cell = '';
      quoted = true;
      openedOn = line;
    } else if (ch === '"' || (closed && ch.trim())) {
      errors.push('line ' + line + ': A quote is in the wrong place. Put quotes around the ' +
        'whole value and double any quote inside it.');
      return null;
    } else if (!closed) {
      cell += ch;
    }
  }
  return records;
}

function parseJsonBoard(text, errors) {
  var input;
  try {
    input = JSON.parse(text);
  } catch (err) {
    errors.push('The JSON cannot be read: ' + (err && err.message || err));
    return null;
  }
  if (!input || !Array.isArray(input.tiles)) {
    errors.push('The JSON must be an object with a "tiles" list.');
    return null;
  }
  checkJson(input, 'JSON', { tiles: 'list' }, errors);

  var values = [SHEET_HEADERS[SHEET_ITEMS]];
  var paths = ['', ''];
  input.tiles.forEach(function(tile, t) {
    var tilePath = 'tiles[' + t + ']';
    if (!checkJson(tile, tilePath, { tile_id: 'text', tile_name: 'text', points: 'number',
      required_count: 'number', notes: 'text', items: 'list' }, errors)) return;
    if (!Array.isArray(tile.items) || !tile.items.length) {
      errors.push(tilePath + '.items: List at least one item.');
      return;
    }
    tile.items.forEach(function(item, i) {
      var itemPath = tilePath + '.items[' + i + ']';
      if (!checkJson(item, itemPath,
        { item_id: 'number', item_name: 'text', notes: 'text' }, errors)) return;
      values.push([tile.tile_id, tile.tile_name, item.item_id, item.item_name, tile.points,
        tile.required_count, item.notes == null ? tile.notes : item.notes
      ].map(function(value) {
        return value == null ? '' : typeof value === 'string' ? value.trim() : value;
      }));
      paths.push(itemPath);
    });
  });
  return {
    values: values, columns: headerMap(values[0]), rowRef: function(row) { return paths[row]; }
  };
}

/** Check names and types. A misspelled name would otherwise quietly become a default. */
function checkJson(object, path, fields, errors) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) {
    errors.push(path + ': Expected an object.');
    return false;
  }
  Object.keys(object).forEach(function(name) {
    var kind = Object.prototype.hasOwnProperty.call(fields, name) ? fields[name] : null;
    if (!kind) {
      errors.push(path + ': Unknown name "' + name + '". Use: ' +
        Object.keys(fields).join(', ') + '.');
    } else if (kind === 'text' && typeof object[name] !== 'string') {
      errors.push(path + '.' + name + ': Put the value in quotes.');
    } else if (kind === 'number' && typeof object[name] !== 'number') {
      errors.push(path + '.' + name + ': Enter a number without quotes.');
    }
  });
  return true;
}

/** Added, removed, and changed tiles and options, one line each. Empty when nothing changes. */
function diffBoards(before, after) {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  var was = groupItemRows(before);
  var next = groupItemRows(after);
  var lines = [];
  next.order.forEach(function(tile) {
    var old = was.byId[tileMapKey(tile.id)];
    if (!old) {
      lines.push('Add ' + tileLabel(tile) + ', ' + tile.required + ' of ' + tile.items.length +
        ', points ' + tile.points + ': ' + tile.items.map(itemLabel).join(', '));
      return;
    }
    var changes = [];
    [['tile_name', 'name'], ['points', 'points'], ['required_count', 'required']]
      .forEach(function(field) {
        if (old[field[1]] !== tile[field[1]]) {
          changes.push(field[0] + ' ' + old[field[1]] + ' → ' + tile[field[1]]);
        }
      });
    tile.items.forEach(function(item) {
      var oldItem = findOption({ options: old.items }, item.id);
      if (!oldItem) {
        changes.push('add ' + itemLabel(item));
      } else if (oldItem.name !== item.name) {
        changes.push('rename ' + itemLabel(oldItem) + ' to ' + item.name);
      }
      if (oldItem && oldItem.notes !== item.notes) {
        changes.push('new notes on ' + itemLabel(item));
      }
    });
    old.items.forEach(function(item) {
      if (!findOption({ options: tile.items }, item.id)) changes.push('remove ' + itemLabel(item));
    });
    if (changes.length) lines.push('Change ' + tileLabel(tile) + ': ' + changes.join('; '));
  });
  was.order.forEach(function(tile) {
    if (!next.byId[tileMapKey(tile.id)]) {
      lines.push('Remove ' + tileLabel(tile) + ': ' + tile.items.map(itemLabel).join(', '));
    }
  });
  if (!lines.length) lines.push('Only the order or layout of the rows changes.');
  return lines;
}

function groupItemRows(rows) {
  var board = { order: [], byId: {} };
  rows.forEach(function(row) {
    var key = tileMapKey(row[0]);
    var tile = board.byId[key];
    if (!tile) {
      tile = board.byId[key] = {
        id: row[0], name: row[1], points: row[4], required: row[5], items: []
      };
      board.order.push(tile);
    }
    tile.items.push({ id: row[2], name: row[3], notes: row[6] });
  });
  return board;
}

function tileLabel(tile) {
  return '"' + tile.id + '" (' + tile.name + ')';
}

function itemLabel(item) {
  return item.name + ' (' + item.id + ')';
}

/** Teams whose recorded progress is worth something different on the new board. */
function importEffects(before, after, claims) {
  var was = groupItemRows(before);
  var next = groupItemRows(after);
  var progress = {};
  var order = [];
  for (var r = 1; r < claims.values.length; r++) {
    var team = String(claims.values[r][claims.columns.team] || '').trim();
    var tileId = String(claims.values[r][claims.columns.tile_id] || '').trim();
    if (!team || !tileId || isNaN(parseInt(claims.values[r][claims.columns.item_id], 10))) continue;
    var key = claimKey(team, tileId);
    if (!progress[key]) {
      progress[key] = { team: team, tileId: tileId, count: 0 };
      order.push(progress[key]);
    }
    progress[key].count++;
  }
  var effects = [];
  order.forEach(function(entry) {
    var old = was.byId[tileMapKey(entry.tileId)];
    var tile = next.byId[tileMapKey(entry.tileId)];
    if (!old || !tile) return;
    var wasDone = entry.count >= old.required;
    var done = entry.count >= tile.required;
    var where = entry.team + ', ' + tileLabel(tile) + ': ';
    if (wasDone !== done) {
      effects.push(where + (done ? 'becomes complete' : 'reopens') + ' at ' + entry.count + '/' +
        tile.required + (done ? ' and earns ' + tile.points : ' and loses ' + old.points) +
        ' points.');
    } else if (done && old.points !== tile.points) {
      effects.push(where + 'is worth ' + tile.points + ' points instead of ' + old.points + '.');
    }
  });
  return effects;
}

/**
 * Back up Items, write the new rows, and read them back. The caller holds the script lock.
 *
 * Old and new rows are covered by one write, so a claim reading Items at that moment never
 * sees an empty board. Claims read Items before they wait for the lock, so the lock is then
 * kept until every claim that saw the old board has given up; its retry reads the new one.
 */
function replaceItemsLocked(plan, now) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = plan.sheet;
  var width = SHEET_HEADERS[SHEET_ITEMS].length;
  var height = Math.max(plan.rows.length, plan.usedRows);
  // Before the backup, so that the backup covers every row being written.
  if (height + 1 > sh.getMaxRows()) {
    sh.insertRowsAfter(sh.getMaxRows(), height + 1 - sh.getMaxRows());
  }
  var backup = backupItems(ss, sh, now);

  try {
    try {
      var values = plan.rows.map(function(row) { return row.slice(); });
      while (values.length < height) values.push(['', '', '', '', '', '', '']);
      // Text columns as text, or "007" becomes 7 and "1-2" becomes a date.
      [1, 2, 4, 7].forEach(function(column) {
        sh.getRange(2, column, height, 1).setNumberFormat('@');
      });
      var target = sh.getRange(2, 1, height, width);
      target.setValues(values);
      SpreadsheetApp.flush();

      var stored = itemRows({
        values: [SHEET_HEADERS[SHEET_ITEMS]].concat(target.getValues()),
        columns: headerMap(SHEET_HEADERS[SHEET_ITEMS])
      });
      if (JSON.stringify(stored) !== JSON.stringify(plan.rows)) {
        throw new Error('Sheets stored a value differently from the import.');
      }
      readTiles();
    } catch (err) {
      restoreItems(sh, backup, height + 1, width, err);
    }
  } finally {
    Utilities.sleep(RESET_DRAIN_MS);
  }
  return 'Items now has ' + plan.rows.length + ' rows. The previous board is on the "' +
    backup.name + '" tab. Run validateEvent() to check the event.';
}

function backupItems(ss, sh, now) {
  var backup = { source: sh, copy: sh.copyTo(ss), name: '' };
  try {
    backup.name = SHEET_ITEMS + ' backup ' +
      Utilities.formatDate(now, ss.getSpreadsheetTimeZone(), 'yyyy-MM-dd HH.mm.ss');
    backup.copy.setName(backup.name);
    SpreadsheetApp.flush();
    verifyArchive(backup);
  } catch (err) {
    try {
      ss.deleteSheet(backup.copy);
    } catch (cleanupErr) {
      console.error('could not remove an incomplete backup tab: ' + cleanupErr);
    }
    throw new Error('Nothing was changed. The backup failed: ' + (err && err.message || err));
  }
  return backup;
}

/** Put the backup back, formulas and formats included, then report the original failure. */
function restoreItems(sh, backup, height, width, cause) {
  var reason = cause && cause.message || cause;
  try {
    backup.copy.getRange(1, 1, height, width).copyTo(sh.getRange(1, 1, height, width));
    SpreadsheetApp.flush();
    verifyArchive(backup);
  } catch (err) {
    throw new Error('The import failed and Items could not be restored. Copy the rows back from ' +
      'the "' + backup.name + '" tab. ' + reason);
  }
  throw new Error('The import failed and the previous board was restored. ' + reason);
}

var IMPORT_PAGE = `
<div id="edit">
  <p>Paste CSV or JSON, or choose a file. The import replaces every row in Items.</p>
  <input type="file" id="file" accept=".csv,.json,.txt">
  <textarea id="text" aria-label="Board as CSV or JSON"></textarea>
  <button id="preview">Preview</button>
</div>
<div id="status" role="status"></div>
<div id="report"></div>
<div id="confirm" hidden>
  <label id="accept" class="bad"><input type="checkbox" id="accepted">
    Import anyway. The board and all claims stop working until those Claims rows are fixed.</label>
  <p class="muted">This takes about ten seconds. Drops that land meanwhile are retried.</p>
  <button id="apply">Replace Items</button><button id="back">Back</button>
</div>
<script>
  var el = function(id) { return document.getElementById(id); };
  var stamp = '';
  function say(text, bad) {
    el('status').textContent = text;
    el('status').className = bad ? 'bad' : '';
  }
  function section(title, lines, bad) {
    if (!lines.length) return;
    var heading = document.createElement('h3');
    heading.textContent = title;
    if (bad) heading.className = 'bad';
    var list = document.createElement('ul');
    lines.forEach(function(line) {
      var entry = document.createElement('li');
      entry.textContent = line;
      list.appendChild(entry);
    });
    el('report').append(heading, list);
  }
  function reset() {
    stamp = '';
    el('report').textContent = '';
    el('edit').hidden = false;
    el('confirm').hidden = true;
    say('');
  }
  function fail(error) {
    reset();
    say(error.message, true);
  }
  function ready() {
    el('apply').disabled = !el('accept').hidden && !el('accepted').checked;
  }
  el('text').oninput = reset;
  el('accepted').onchange = ready;
  el('back').onclick = reset;
  el('file').onchange = function() {
    if (!el('file').files.length) return;
    var reader = new FileReader();
    reader.onload = function() { reset(); el('text').value = reader.result; };
    reader.readAsText(el('file').files[0]);
  };
  el('preview').onclick = function() {
    reset();
    say('Checking…');
    el('preview').disabled = true;
    google.script.run.withFailureHandler(function(error) {
      el('preview').disabled = false;
      fail(error);
    }).withSuccessHandler(function(plan) {
      el('preview').disabled = false;
      if (plan.errors.length) {
        say('Nothing was changed. Fix these and preview again.', true);
        section('Errors', plan.errors, true);
        return;
      }
      section('Warnings', plan.warnings);
      if (!plan.changes.length) {
        say('Items already matches this board.');
        return;
      }
      say('Nothing has changed yet. Check the changes, then confirm.');
      section('These claims conflict with the new board', plan.conflicts, true);
      section('Recorded progress that changes', plan.effects);
      section('Changes', plan.changes);
      stamp = plan.stamp;
      el('accept').hidden = !plan.conflicts.length;
      el('accepted').checked = false;
      el('edit').hidden = true;
      el('confirm').hidden = false;
      ready();
    }).previewBoardImport(el('text').value);
  };
  el('apply').onclick = function() {
    el('confirm').hidden = true;
    say('Replacing Items…');
    google.script.run.withFailureHandler(fail).withSuccessHandler(function(message) {
      el('report').textContent = '';
      say(message);
    }).applyBoardImport(el('text').value, stamp, el('accepted').checked);
  };
</script>`;

// ---------------------------------------------------------------------------
// organizer tools: claim corrections
//
// The sidebar runs with the permission of whoever has the Sheet open, so it never needs or sees
// admin_token. Its removals go through the same planUnclaim and unclaimLocked as the endpoint.
// ---------------------------------------------------------------------------

/** How many Audit rows the sidebar shows for one tile. */
var AUDIT_HISTORY_LIMIT = 50;

/** Open the corrections sidebar. */
function correctClaims() {
  SpreadsheetApp.getUi().showSidebar(
    HtmlService.createHtmlOutput(PAGE_STYLE + CORRECTIONS_PAGE).setTitle('Correct claims'));
}

/** Every team's claimed tiles with their contributions. Rows that fail validation are included. */
function listClaimedTiles() {
  var values = textValues(sheet(SHEET_CLAIMS).getDataRange().getValues());
  var columns = requireColumns(values[0], SHEET_CLAIMS,
    ['team', 'tile_id', 'tile_name', 'item_id', 'item_name', 'rsn', 'claimed_at', 'source']);
  var catalog = { byTileId: {} };
  try {
    catalog = readTiles();
  } catch (err) {
    // Items is broken; the claims can still be listed and corrected.
  }
  var groups = {};
  var out = [];
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var team = String(row[columns.team]).trim();
    var tileId = String(row[columns.tile_id]).trim();
    if (!team || !tileId) continue;
    var key = claimKey(team, tileId);
    var group = groups[key];
    if (!group) {
      var tile = catalog.byTileId[tileMapKey(tileId)];
      group = groups[key] = {
        team: team, tileId: tileId, tileName: tile ? tile.name : String(row[columns.tile_name]),
        progress: 0, required: tile ? tile.required : 0, items: []
      };
      out.push(group);
    }
    var itemId = parseInt(row[columns.item_id], 10);
    if (!isNaN(itemId) && !findOption({ options: group.items }, itemId)) group.progress++;
    group.items.push({
      id: isNaN(itemId) ? null : itemId, name: String(row[columns.item_name]),
      rsn: String(row[columns.rsn]), claimedAt: cellTime(row[columns.claimed_at]),
      source: String(row[columns.source])
    });
  }
  return out.sort(function(a, b) {
    return a.team.localeCompare(b.team) || a.tileName.localeCompare(b.tileName);
  });
}

/** The newest Audit rows naming this tile, for every team. The raw payload is left out. */
function listTileAudit(tileId) {
  var values = textValues(sheet(SHEET_AUDIT).getDataRange().getValues());
  var columns = requireColumns(values[0], SHEET_AUDIT,
    ['ts', 'rsn', 'item_id', 'result', 'notes', 'tile_id']);
  var out = [];
  for (var r = values.length - 1; r >= 1 && out.length < AUDIT_HISTORY_LIMIT; r--) {
    if (String(values[r][columns.tile_id]).trim() !== String(tileId).trim()) continue;
    out.push({
      at: cellTime(values[r][columns.ts]), rsn: String(values[r][columns.rsn]),
      itemId: String(values[r][columns.item_id]), result: String(values[r][columns.result]),
      notes: String(values[r][columns.notes])
    });
  }
  return out;
}

/** A cell as the sheet shows it: a date in its time zone, anything else as it is. */
function cellTime(value) {
  if (Object.prototype.toString.call(value) !== '[object Date]' || isNaN(value.getTime())) {
    return String(value == null ? '' : value);
  }
  return Utilities.formatDate(value,
    SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(), 'yyyy-MM-dd HH:mm');
}

/** Remove one contributed item, after confirmation. */
function removeClaimedItem(team, tileId, itemId) {
  // A missing item id must never widen into the whole tile.
  if (typeof itemId !== 'number' || Math.floor(itemId) !== itemId) {
    throw new Error('Nothing was changed. Choose an item in the sidebar.');
  }
  return correctClaim(team, tileId, itemId);
}

/** Remove every contribution to a tile, after confirmation. */
function reopenTile(team, tileId) {
  return correctClaim(team, tileId, null);
}

function correctClaim(team, tileId, itemId) {
  team = String(team || '').trim();
  tileId = String(tileId || '').trim();
  if (!team || !tileId) throw new Error('Nothing was changed. Choose a tile in the sidebar.');

  var shown = describeUnclaim(planUnclaim(team, tileId, itemId));
  // Before the lock: Apps Script drops locks while a dialog is open.
  var ui = SpreadsheetApp.getUi();
  var answer = ui.alert(itemId == null ? 'Reopen this tile?' : 'Remove this item?', shown.text,
    ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return 'Nothing was changed.';

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_TIMEOUT_MS)) {
    throw new Error('Nothing was changed. The sheet is busy recording a claim; try again.');
  }
  try {
    var plan = planUnclaim(team, tileId, itemId);
    if (describeUnclaim(plan).signature !== shown.signature) {
      throw new Error('Nothing was changed. This tile changed while you were confirming; ' +
        'check it and try again.');
    }
    var result = unclaimLocked(plan, 'EDITOR',
      { action: 'editor_unclaim', team: team, tile_id: tileId, item_id: itemId });
    return 'Removed ' + result.removed + (result.removed === 1 ? ' claim' : ' claims') +
      '. ' + team + ' is now at ' + result.progress + '/' + (result.required || '?') +
      ' on "' + tileId + '".';
  } finally {
    lock.releaseLock();
  }
}

/** The confirmation text, and a signature that changes if it would describe something else. */
function describeUnclaim(plan) {
  if (!plan.removing.length) {
    throw new Error('Nothing was changed. This is no longer recorded in Claims.');
  }
  var cell = function(entry, name) { return String(entry.cells[plan.columns[name]]); };
  var total = '/' + (plan.required || '?');
  var text = 'Team: ' + plan.team + '\n' +
    'Tile: ' + (plan.tile ? plan.tile.name : cell(plan.removing[0], 'tile_name')) +
    ' (' + plan.tileId + ')\n' +
    plan.removing.map(function(entry) {
      return 'Remove: ' + cell(entry, 'item_name') + ' (' + cell(entry, 'item_id') + '), from ' +
        cell(entry, 'rsn') + '\n';
    }).join('') +
    'Progress: ' + plan.before + total + ' → ' + plan.after + total + '\n\n';
  if (!plan.tile) {
    text += 'This tile could not be read from Items.';
  } else if (plan.before >= plan.required && plan.after < plan.required) {
    text += 'The tile reopens and the team loses its ' + plan.tile.points + ' points.';
  } else {
    text += 'The tile stays ' + (plan.after >= plan.required ? 'complete.' : 'open.');
  }
  text += ' What you remove can be claimed again.';
  return {
    text: text,
    signature: JSON.stringify([text, plan.removing.map(function(entry) { return entry.cells; })])
  };
}

var CORRECTIONS_PAGE = `
<input type="search" id="find" placeholder="Team, tile, item, or player" aria-label="Find a claim">
<button id="refresh">Refresh</button>
<div id="status" role="status"></div>
<div id="tiles"></div>
<script>
  var el = function(id) { return document.getElementById(id); };
  var tiles = [];
  function add(parent, tag, text, className) {
    var node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    parent.appendChild(node);
    return node;
  }
  function say(text, bad) {
    el('status').textContent = text;
    el('status').className = bad ? 'bad' : '';
  }
  function busy(on) {
    document.querySelectorAll('button').forEach(function(button) { button.disabled = on; });
  }
  function fail(error) {
    busy(false);
    say(error.message, true);
  }
  function load(message, bad) {
    busy(true);
    say(message || 'Loading…', bad);
    google.script.run.withFailureHandler(fail).withSuccessHandler(function(found) {
      tiles = found;
      busy(false);
      say(message || '', bad);
      draw();
    }).listClaimedTiles();
  }
  // Reload either way: a refused correction usually means the list is out of date.
  function correct(name, args) {
    busy(true);
    say('Confirm in the dialog.');
    var run = google.script.run.withFailureHandler(function(error) { load(error.message, true); })
      .withSuccessHandler(function(message) { load(message); });
    if (name === 'remove') run.removeClaimedItem(args[0], args[1], args[2]);
    else run.reopenTile(args[0], args[1]);
  }
  function showAudit(tile, box) {
    box.textContent = 'Loading…';
    google.script.run.withFailureHandler(function(error) { box.textContent = error.message; })
      .withSuccessHandler(function(rows) {
        box.textContent = '';
        add(box, 'h3', 'Audit for this tile, all teams, newest first');
        if (!rows.length) add(box, 'div', 'No Audit rows.', 'muted');
        rows.forEach(function(row) {
          add(box, 'div', [row.at, row.rsn, row.result, row.itemId && 'item ' + row.itemId,
            row.notes].filter(Boolean).join(' · '), 'muted');
        });
      }).listTileAudit(tile.tileId);
  }
  function matches(tile, words) {
    var text = [tile.team, tile.tileId, tile.tileName].concat(tile.items.map(function(item) {
      return item.id + ' ' + item.name + ' ' + item.rsn;
    })).join(' ').toLowerCase();
    return words.every(function(word) { return text.indexOf(word) !== -1; });
  }
  function draw() {
    var words = el('find').value.toLowerCase().split(/ +/).filter(Boolean);
    var shown = tiles.filter(function(tile) { return matches(tile, words); });
    el('tiles').textContent = '';
    if (!shown.length) add(el('tiles'), 'p', tiles.length ? 'No matching claims.' : 'No claims yet.');
    shown.forEach(function(tile) {
      var box = add(el('tiles'), 'div', '', 'tile');
      add(box, 'h3', tile.team + ': ' + tile.tileName + ' (' + tile.tileId + ')');
      add(box, 'div', tile.required ? tile.progress + '/' + tile.required +
        (tile.progress >= tile.required ? ', complete' : ', open') :
        'This tile could not be read from Items.', tile.required ? 'muted' : 'bad');
      tile.items.forEach(function(item) {
        add(box, 'div', item.name + ' (' + (item.id === null ? 'no item id' : item.id) +
          '), ' + item.rsn);
        add(box, 'div', [item.claimedAt, item.source].filter(Boolean).join(' · '), 'muted');
        if (item.id === null) return;
        add(box, 'button', 'Remove item').onclick = function() {
          correct('remove', [tile.team, tile.tileId, item.id]);
        };
      });
      var actions = add(box, 'div', '');
      add(actions, 'button', 'Reopen tile').onclick = function() {
        correct('reopen', [tile.team, tile.tileId]);
      };
      var audit = add(actions, 'button', 'Audit history');
      var rows = add(box, 'div', '');
      audit.onclick = function() { showAudit(tile, rows); };
    });
  }
  el('find').oninput = draw;
  el('refresh').onclick = function() { load(); };
  load();
</script>`;

// ---------------------------------------------------------------------------
// one-time setup
// ---------------------------------------------------------------------------

function setupSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  var tabs = {};
  for (var name in SHEET_HEADERS) {
    tabs[name] = ensureTab(ss, name);
    // Items, Claims, and Attempts each hold a tile_id, and a fresh Attempts tab used to be
    // the one that did not get this, so an organizer's "007" became 7 there and nowhere else.
    formatTileIdColumn(tabs[name]);
  }

  var cfg = tabs[SHEET_CONFIG];
  if (cfg.getLastRow() <= 1) {
    cfg.appendRow(['token', Utilities.getUuid()]);
    cfg.appendRow(['admin_token', Utilities.getUuid()]);
    cfg.appendRow(['event_start', '']);
    cfg.appendRow(['event_end', '']);
  }
  ensureEventMetadata(cfg);
  ensureLateColumn(tabs[SHEET_CLAIMS]);

  var items = tabs[SHEET_ITEMS];
  if (items.getLastRow() <= 1) {
    items.appendRow(['11832', 'Bandos chestplate', 11832, 'Bandos chestplate', 1, 1, '']);
    items.appendRow(['21034', 'Dexterous prayer scroll', 21034, 'Dexterous prayer scroll', 1, 1, '']);
    items.appendRow(['4151', 'Abyssal whip', 4151, 'Abyssal whip', 1, 1, '']);
  }

  var leaderboard = ss.getSheetByName(SHEET_LEADERBOARD);
  if (!leaderboard) leaderboard = ss.insertSheet(SHEET_LEADERBOARD);
  if (leaderboard.getLastRow() === 0) {
    setupLeaderboard(leaderboard);
  }

  SpreadsheetApp.getUi().alert('Bingo with Dink Notifications tabs and leaderboard are ready. Fill in Items and Teams, run validateEvent, then Deploy > New deployment > Web app.');
}

/**
 * Upgrades the original one-item-per-tile schema without deleting source data.
 * Existing rows remain one-of-one tiles until the organizer assigns shared tile ids and
 * required counts.
 */
function upgradeGroupedTiles() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_TIMEOUT_MS)) {
    throw new Error('Could not acquire the script lock');
  }
  try {
    var items = sheet(SHEET_ITEMS);
    var itemValues = items.getDataRange().getValues();
    var itemColumns = headerMap(itemValues[0]);
    if (itemColumns.tile_id == null) {
      if (itemColumns.item_id == null || itemColumns.item_name == null) {
        throw new Error('unsupported Items schema: missing item_id or item_name');
      }
      items.insertColumnsBefore(1, 2);
      items.getRange(1, 1, 1, 2).setValues([['tile_id', 'tile_name']]);
      if (itemValues.length > 1) {
        var itemBackfill = [];
        for (var i = 1; i < itemValues.length; i++) {
          itemBackfill.push([
            String(itemValues[i][itemColumns.item_id] || ''),
            String(itemValues[i][itemColumns.item_name] || '')
          ]);
        }
        items.getRange(2, 1, itemBackfill.length, 2).setValues(itemBackfill);
      }
    }
    items.getRange('A:A').setNumberFormat('@');
    itemValues = items.getDataRange().getValues();
    itemColumns = headerMap(itemValues[0]);
    if (itemColumns.required_count == null) {
      var requiredColumn = itemColumns.notes == null ? itemValues[0].length + 1 : itemColumns.notes + 1;
      items.insertColumnBefore(requiredColumn);
      items.getRange(1, requiredColumn).setValue('required_count');
      if (itemValues.length > 1) {
        var requiredBackfill = [];
        for (var q = 1; q < itemValues.length; q++) requiredBackfill.push([1]);
        items.getRange(2, requiredColumn, requiredBackfill.length, 1).setValues(requiredBackfill);
      }
    }

    var claims = sheet(SHEET_CLAIMS);
    var claimValues = claims.getDataRange().getValues();
    var claimColumns = headerMap(claimValues[0]);
    if (claimColumns.tile_id == null) {
      if (claimColumns.item_id == null || claimColumns.item_name == null) {
        throw new Error('unsupported Claims schema: missing item_id or item_name');
      }
      claims.insertColumnsAfter(1, 2);
      claims.getRange(1, 2, 1, 2).setValues([['tile_id', 'tile_name']]);
      if (claimValues.length > 1) {
        var claimBackfill = [];
        for (var c = 1; c < claimValues.length; c++) {
          claimBackfill.push([
            String(claimValues[c][claimColumns.item_id] || ''),
            String(claimValues[c][claimColumns.item_name] || '')
          ]);
        }
        claims.getRange(2, 2, claimBackfill.length, 2).setValues(claimBackfill);
      }
    }
    claims.getRange('B:B').setNumberFormat('@');
    claimValues = claims.getDataRange().getValues();
    claimColumns = headerMap(claimValues[0]);
    if (claimColumns.progress_after == null) {
      var progressColumn = claimValues[0].length + 1;
      claims.getRange(1, progressColumn, 1, 2)
        .setValues([['progress_after', 'completed_tile']]);
      if (claimValues.length > 1) {
        var progressBackfill = [];
        for (var p = 1; p < claimValues.length; p++) progressBackfill.push([1, true]);
        claims.getRange(2, progressColumn, progressBackfill.length, 2).setValues(progressBackfill);
      }
    }

    var auditSheet = sheet(SHEET_AUDIT);
    var auditValues = auditSheet.getDataRange().getValues();
    if (headerMap(auditValues[0]).tile_id == null) {
      auditSheet.getRange(1, auditValues[0].length + 1).setValue('tile_id');
    }

    // Terminal-rejection ledger. Without it a retry after a lost response is re-evaluated
    // against current state and can return a different answer for the same claim id.
    formatTileIdColumn(ensureTab(SpreadsheetApp.getActiveSpreadsheet(), SHEET_ATTEMPTS));
    ensureEventMetadata(sheet(SHEET_CONFIG));
    ensureLateColumn(claims);

    SpreadsheetApp.flush();
    setupLeaderboard(sheet(SHEET_LEADERBOARD));
  } finally {
    lock.releaseLock();
  }

  SpreadsheetApp.getUi().alert(
    'The Attempts ledger and the event id are ready. ' +
    'Grouped-tile threshold columns were added and existing rows remain one-of-one tiles. ' +
    'Assign the same tile_id, tile_name, points, and required_count to alternative Items rows, ' +
    'then deploy a new version.'
  );
}

/**
 * Re-applies the derived leaderboard formulas and formatting without changing any source tab.
 * Run this after updating Code.gs for an existing event sheet.
 */
function refreshLeaderboard() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var leaderboard = ss.getSheetByName(SHEET_LEADERBOARD);
  if (!leaderboard) leaderboard = ss.insertSheet(SHEET_LEADERBOARD);
  setupLeaderboard(leaderboard);
  SpreadsheetApp.getUi().alert(
    'Leaderboard formulas and formatting refreshed. Items, Teams, Claims, Audit, and Config were not changed.'
  );
}

/**
 * One-time upgrade helper for sheets used before the security hardening release.
 * Redacts legacy raw audit payloads and clears the retired account_hash column.
 * Rotate token/admin_token manually after this completes.
 */
function scrubLegacySensitiveData() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_TIMEOUT_MS)) {
    throw new Error('Could not acquire the script lock');
  }
  try {
    var auditSheet = sheet(SHEET_AUDIT);
    var auditValues = auditSheet.getDataRange().getValues();
    if (auditValues.length > 1) {
      var payloadColumn = auditValues[0].indexOf('raw_payload');
      if (payloadColumn >= 0) {
        var sanitized = [];
        for (var r = 1; r < auditValues.length; r++) {
          var payload = {};
          try {
            payload = JSON.parse(String(auditValues[r][payloadColumn] || '{}'));
          } catch (err) {
            // A malformed legacy payload is not useful enough to retain at the cost of secrets.
          }
          sanitized.push([JSON.stringify(sanitizeAuditPayload(payload)).slice(0, 4000)]);
        }
        auditSheet.getRange(2, payloadColumn + 1, sanitized.length, 1).setValues(sanitized);
      }
    }

    var claimsSheet = sheet(SHEET_CLAIMS);
    var claimValues = claimsSheet.getDataRange().getValues();
    if (claimValues.length > 1) {
      var accountHashColumn = claimValues[0].indexOf('account_hash');
      if (accountHashColumn >= 0) {
        claimsSheet.getRange(2, accountHashColumn + 1, claimValues.length - 1, 1).clearContent();
      }
    }
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }

  SpreadsheetApp.getUi().alert(
    'Legacy audit payloads were redacted and account hashes cleared. ' +
    'Now rotate token and admin_token in Config, then give participants the new event token.'
  );
}

// ---------------------------------------------------------------------------
// leaderboard formula fragments
//
// The derived columns are five variations on one question: for each team and each tile, how
// many distinct items has that team contributed, and is that at least the tile's threshold?
// Every column needs the same sub-expressions to ask it, and they were written out once per
// column -- so "required_count is blank, treat it as 1" appeared four times, and a correction
// to any of these rules had to be made in every copy or the columns would stop adding up.
//
// They are spreadsheet source text, not JavaScript, and they name the LET bindings the
// formulas below declare: TEAMS and TILE_IDS stand alone, REQUIRED reads `tileIds`, and
// PROGRESS reads `team` and `tileId`.
// ---------------------------------------------------------------------------

/** Every team on the Teams tab, deduplicated and sorted, ignoring blank padding rows. */
var TEAMS = 'SORT(UNIQUE(FILTER(Teams!B2:B,Teams!B2:B<>"")))';

/** Every logical tile on the Items tab, in first-seen order. */
var TILE_IDS = 'UNIQUE(FILTER(Items!A2:A,Items!A2:A<>""))';

/** Each tile's threshold, defaulting a blank required_count to 1, as the backend does. */
var REQUIRED = 'MAP(tileIds,LAMBDA(tileId,LET(value,' +
  'INDEX(FILTER(Items!F2:F,Items!A2:A=tileId),1),IF(value="",1,value))))';

/** Each tile's points value, which may be blank; the callers default it to 1. */
var TILE_POINTS = 'MAP(tileIds,LAMBDA(tileId,INDEX(FILTER(Items!E2:E,Items!A2:A=tileId),1)))';

/**
 * How many distinct items a team has contributed to a tile.
 *
 * The trailing "<>" is load-bearing: without it COUNTUNIQUEIFS counts "no matches" as one
 * distinct value, so every team would show one item of progress on every tile.
 */
var PROGRESS = 'COUNTUNIQUEIFS(Claims!D2:D,Claims!A2:A,team,Claims!B2:B,tileId,' +
  'Claims!D2:D,"<>")';

/**
 * Tiles per team, counting those whose progress stands in the given relation to the
 * threshold: '>=' for completed, '<' for remaining.
 */
function tileCountFormula(comparator) {
  return '=IFERROR(LET(teams,' + TEAMS + ',' +
    'tileIds,' + TILE_IDS + ',' +
    'required,' + REQUIRED + ',' +
    'MAP(teams,LAMBDA(team,SUM(MAP(tileIds,required,LAMBDA(tileId,needed,' +
    'IF(' + PROGRESS + comparator + 'needed,1,0))))))),"")';
}

/** The same split as {@link tileCountFormula}, weighted by each tile's points. */
function tilePointsFormula(comparator) {
  return '=IFERROR(LET(teams,' + TEAMS + ',' +
    'tileIds,' + TILE_IDS + ',' +
    'tilePoints,' + TILE_POINTS + ',' +
    'required,' + REQUIRED + ',' +
    'MAP(teams,LAMBDA(team,SUM(MAP(tileIds,tilePoints,required,LAMBDA(tileId,points,needed,' +
    'IF(' + PROGRESS + comparator + 'needed,' +
    'IF(points="",1,points),0))))))),"")';
}

/**
 * Creates a derived, read-only event view. Claims remains authoritative; these formulas
 * only summarize it and recalculate automatically when Items, Teams, or Claims changes.
 */
function setupLeaderboard(sh) {
  // Leave generous room for team columns so four-team events (and much larger ones) spill
  // without organizers needing to resize the sheet.
  if (sh.getMaxColumns() < 100) {
    sh.insertColumnsAfter(sh.getMaxColumns(), 100 - sh.getMaxColumns());
  }

  sh.getRange('A1').setValue('Bingo with Dink Notifications Leaderboard');
  sh.getRange('A2').setValue(
    'Read-only view derived from Items, Teams, and Claims. Make event changes on those tabs.'
  );

  sh.getRange('A4:E4').setValues([
    ['Team', 'Completed', 'Points', 'Remaining Tiles', 'Remaining Points']
  ]);
  sh.getRange('A5').setFormula('=IFERROR(' + TEAMS + ',"")');
  // Completed and Remaining Tiles are the same count either side of the threshold, as are
  // Points and Remaining Points. Building each pair from one expression is what keeps them
  // adding up to the whole board after someone edits the definition of "done".
  sh.getRange('B5').setFormula(tileCountFormula('>='));
  sh.getRange('C5').setFormula(tilePointsFormula('>='));
  sh.getRange('D5').setFormula(tileCountFormula('<'));
  sh.getRange('E5').setFormula(tilePointsFormula('<'));

  // The backend refuses board and claim requests while any Claims row fails validation, but
  // the organizer is looking at this tab, not an HTTP response. Surface the same check here,
  // pointing at the repair. Ids are authoritative; renamed display text is not a problem.
  sh.getRange('G4').setValue('Claims integrity');
  sh.getRange('G5').setFormula(
    '=IFERROR(LET(invalid,SUMPRODUCT((Claims!A2:A<>"")*' +
    '(COUNTIFS(Items!A2:A,Claims!B2:B,Items!C2:C,Claims!D2:D)=0)),' +
    'IF(invalid=0,"OK — every contribution matches an Items option",' +
    'invalid&" Claims row(s) credit a tile/item pair that is not in Items. ' +
    'Board and claim requests fail until they are corrected.")),"")'
  );

  sh.getRange('A25:CV1000').clearContent();
  sh.getRange('A25:D25').setValues([['Tile ID', 'Tile', 'Points', 'Required']]);
  sh.getRange('A26').setFormula(
    '=IFERROR(UNIQUE(FILTER({Items!A2:A,Items!B2:B,Items!E2:E,Items!F2:F},' +
    'Items!A2:A<>"")),"")'
  );
  sh.getRange('E25').setFormula('=IFERROR(TRANSPOSE(' + TEAMS + '),"")');
  sh.getRange('E26').setFormula(
    '=IFERROR(LET(tileIds,' + TILE_IDS + ',' +
    'required,' + REQUIRED + ',' +
    'teams,' + TEAMS + ',' +
    'MAKEARRAY(ROWS(tileIds),ROWS(teams),LAMBDA(rowIndex,columnIndex,' +
    'LET(team,INDEX(teams,columnIndex,1),tileId,INDEX(tileIds,rowIndex,1),' +
    'needed,INDEX(required,rowIndex,1),progress,' + PROGRESS + ',' +
    'claimedBy,IF(progress>=needed,INDEX(FILTER(Claims!F2:F,Claims!A2:A=team,' +
    'Claims!B2:B=tileId),needed),""),winningItem,IF(progress>=needed,' +
    'INDEX(FILTER(Claims!E2:E,Claims!A2:A=team,Claims!B2:B=tileId),needed),""),' +
    'IF(progress>=needed,"✓ "&progress&"/"&needed&" "&claimedBy&" — "&winningItem,' +
    'progress&"/"&needed))))),"")'
  );

  sh.getRange('A1').setFontSize(16).setFontWeight('bold');
  sh.getRange('A2').setFontColor('#5f6368');
  sh.getRange('A4:E4').setBackground('#f1f3f4').setFontWeight('bold');
  sh.getRange('G4').setBackground('#f1f3f4').setFontWeight('bold');
  sh.setColumnWidth(7, 420);
  sh.getRange('A25:CV25').setBackground('#f1f3f4').setFontWeight('bold');
  sh.getRange('B5:E24').setNumberFormat('0');
  sh.setColumnWidth(1, 90);
  sh.setColumnWidth(2, 220);
  sh.setColumnWidth(3, 70);
  sh.setColumnWidth(4, 70);
  sh.setColumnWidths(5, 2, 150);
  sh.setFrozenColumns(4);
  sh.setTabColor('#34a853');

  var claimedRule = SpreadsheetApp.newConditionalFormatRule()
    .whenTextStartsWith('✓')
    .setBackground('#d9ead3')
    .setFontColor('#274e13')
    .setRanges([sh.getRange('E26:CV1000')])
    .build();
  var integrityRule = SpreadsheetApp.newConditionalFormatRule()
    .whenTextDoesNotContain('OK —')
    .setBackground('#fce8e6')
    .setFontColor('#a50e0e')
    .setRanges([sh.getRange('G5')])
    .build();
  sh.setConditionalFormatRules([claimedRule, integrityRule]);
}
