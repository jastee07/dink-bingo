const assert = require("assert");
const fs = require("fs");
const vm = require("vm");

const sheets = {
  Items: [
    ["tile_id", "tile_name", "item_id", "item_name", "points", "required_count", "notes"],
    ["rare-drop", "Any rare drop", 4151, "Abyssal whip", 3, 1, ""],
    ["rare-drop", "Any rare drop", 21034, "Dexterous prayer scroll", 3, 1, ""],
    ["11832", "Bandos chestplate", 11832, "Bandos chestplate", 1, 1, ""]
  ],
  Teams: [
    ["rsn", "team"],
    ["jake", "Team One"]
  ],
  Claims: [
    ["team", "tile_id", "tile_name", "item_id", "item_name", "rsn", "claimed_at",
      "claim_id", "source", "progress_after", "completed_tile", "late_drop_at"]
  ],
  Audit: [
    ["ts", "rsn", "item_id", "result", "notes", "raw_payload", "tile_id"]
  ],
  Attempts: [
    ["claim_id", "rsn", "team", "item_id", "status", "tile_id", "tile_name", "item_name",
      "complete", "recorded_at"]
  ],
  Config: [
    ["key", "value"],
    ["token", "participant-secret"],
    ["admin_token", "organizer-secret"]
  ]
};

// Tracks which tabs are read while the script lock is held. Every getDataRange() call is a
// slow round trip, so anything recorded here lengthens the hold time for every other claim.
let lockDepth = 0;
const sheetReadsUnderLock = [];

// Rejected-auth diagnostics live here instead of the Audit tab; see noteRejectedAuth.
const scriptCache = {};

// Sheets treats any leading apostrophe as a text marker, not as cell content. The raw row
// in `sheets` keeps the marker (so a test can see the cell was stored as text). getValues()
// returns the text without it, which is what replay compares.
function sheetCellValue(cell) {
  return typeof cell === "string" && cell.charAt(0) === "'" ? cell.slice(1) : cell;
}

// Every claim in this file arrives at once as far as the clock is concerned, so sections that
// are not about the claim cap start from a new window.
function clearClaimCounters() {
  Object.keys(scriptCache)
    .filter(key => key.startsWith("claim_"))
    .forEach(key => delete scriptCache[key]);
}

function fakeSheet(name) {
  return {
    getDataRange() {
      if (lockDepth > 0) sheetReadsUnderLock.push(name);
      return { getValues: () => sheets[name].map(row => row.map(sheetCellValue)) };
    },
    appendRow(row) {
      sheets[name].push(row.slice());
    },
    deleteRow(rowNumber) {
      sheets[name].splice(rowNumber - 1, 1);
    }
  };
}

const context = {
  console,
  ContentService: {
    MimeType: { JSON: "application/json" },
    createTextOutput(text) {
      return {
        text,
        setMimeType() {
          return this;
        }
      };
    }
  },
  SpreadsheetApp: {
    getActiveSpreadsheet() {
      return {
        getSheetByName: name => sheets[name] ? fakeSheet(name) : null,
        getSpreadsheetTimeZone: () => "America/New_York"
      };
    },
    flush() {}
  },
  LockService: {
    getScriptLock() {
      let held = false;
      return {
        tryLock() {
          if (!held) {
            held = true;
            lockDepth++;
          }
          return true;
        },
        hasLock() {
          return held;
        },
        releaseLock() {
          if (held) {
            held = false;
            lockDepth--;
          }
        }
      };
    }
  },
  UrlFetchApp: {
    fetch(url) {
      throw new Error(
        "the backend must not make outbound requests; see the announcement boundary in AGENTS.md"
      );
    }
  },
  CacheService: {
    getScriptCache() {
      return {
        get: key => (key in scriptCache ? scriptCache[key] : null),
        put(key, value) {
          scriptCache[key] = String(value);
        }
      };
    }
  },
  Utilities: {
    getUuid: () => "generated-uuid",
    parseDate(text, timeZone, format) {
      assert.strictEqual(timeZone, "America/New_York");
      assert.strictEqual(format, "yyyy-MM-dd HH:mm");
      const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(text);
      if (!match) throw new Error("invalid test date");
      // These tests use winter dates, when America/New_York is UTC-05:00.
      return new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:00-05:00`);
    }
  }
};
vm.createContext(context);
const code = fs.readFileSync("backend/Code.gs", "utf8");
vm.runInContext(code, context);

function output(result) {
  return JSON.parse(result.text);
}

// setupLeaderboard's formulas, captured by running it against a recording sheet.
//
// Previously these were scraped out of Code.gs with a regex over the source text and
// re-evaluated, which only worked while every formula was one self-contained literal laid out
// in exactly the expected shape. Running the real function instead tests what an organizer
// would actually get, and does not care how the formula is assembled.
const leaderboardFormulas = (() => {
  const formulas = {};
  const range = cell => ({
    setFormula(formula) {
      formulas[cell] = formula;
      return this;
    },
    setValue() {
      return this;
    },
    setValues() {
      return this;
    },
    setBackground() {
      return this;
    },
    setFontWeight() {
      return this;
    },
    setFontColor() {
      return this;
    },
    setFontSize() {
      return this;
    },
    setNumberFormat() {
      return this;
    },
    clearContent() {
      return this;
    }
  });
  const sheet = {
    getRange: range,
    getMaxColumns: () => 100,
    insertColumnsAfter() {},
    setColumnWidth() {},
    setColumnWidths() {},
    setFrozenColumns() {},
    setTabColor() {},
    setConditionalFormatRules() {}
  };
  // setupLeaderboard builds conditional format rules; the chained builder is stubbed here
  // because the rules themselves are formatting, not the derived values under test.
  const ruleBuilder = {
    whenTextStartsWith: () => ruleBuilder,
    whenTextDoesNotContain: () => ruleBuilder,
    setBackground: () => ruleBuilder,
    setFontColor: () => ruleBuilder,
    setRanges: () => ruleBuilder,
    build: () => ({})
  };
  const previous = context.SpreadsheetApp.newConditionalFormatRule;
  context.SpreadsheetApp.newConditionalFormatRule = () => ruleBuilder;
  try {
    context.setupLeaderboard(sheet);
  } finally {
    context.SpreadsheetApp.newConditionalFormatRule = previous;
  }
  return formulas;
})();

function generatedFormula(cell) {
  const formula = leaderboardFormulas[cell];
  assert(formula, `missing generated formula for ${cell}`);
  return formula;
}

function assertBalancedFormula(cell) {
  const formula = generatedFormula(cell);
  let depth = 0;
  for (const character of formula) {
    if (character === "(") depth++;
    if (character === ")") depth--;
    assert(depth >= 0, `${cell} closes a parenthesis before it opens`);
  }
  assert.strictEqual(depth, 0, `${cell} has unbalanced parentheses: ${formula}`);
}

// quantity is no longer part of the claim contract; an older client still sending it must not
// have it written into the Audit tab's raw_payload blob.
const sanitized = context.sanitizeAuditPayload({
  action: "unclaim",
  quantity: 20,
  token: "participant-secret",
  admin_token: "organizer-secret",
  discord_webhook: "https://discord.invalid/webhook",
  accountHash: 123456789,
  rsn: "Jake",
  itemId: 4151,
  claimId: "claim-123",
  team: "Team One"
});

assert.deepStrictEqual(JSON.parse(JSON.stringify(sanitized)), {
  action: "unclaim",
  rsn: "Jake",
  itemId: 4151,
  claimId: "claim-123",
  team: "Team One"
});
assert.strictEqual(context.tokenValid({}, "anything"), false);
assert.strictEqual(context.tokenValid({token: "expected"}, "expected"), true);
assert.strictEqual(context.tokenValid({token: "expected"}, "wrong"), false);

const eventStart = new Date("2026-01-10T15:00:00Z");
const eventEnd = new Date("2026-01-10T17:00:00Z");
assert.strictEqual(context.eventOpen(
  {event_start: eventStart, event_end: eventEnd},
  new Date("2026-01-10T15:00:00Z")
), true, "the start instant is inclusive");
assert.strictEqual(context.eventOpen(
  {event_start: eventStart, event_end: eventEnd},
  new Date("2026-01-10T17:00:00Z")
), true, "the end instant is inclusive");
assert.strictEqual(context.eventOpen(
  {event_start: eventStart, event_end: eventEnd},
  new Date("2026-01-10T17:00:00.001Z")
), false, "claims after the end instant are closed");
assert.strictEqual(context.eventOpen(
  {event_start: "2026-01-10 10:00", event_end: "2026-01-10 12:00"},
  new Date("2026-01-10T16:00:00Z")
), true, "text boundaries use the spreadsheet timezone");
assert.throws(
  () => context.eventOpen({event_start: "01/10/2026 10:00"}, eventStart),
  /must be a Sheet date\/time/,
  "ambiguous text dates fail closed"
);
assert.throws(
  () => context.eventOpen({event_start: eventEnd, event_end: eventStart}, eventStart),
  /event_start must be before event_end/
);

sheets.Config.push(["event_start", new Date(Date.now() + 60 * 60 * 1000)]);
const claimsBeforeClosedAttempt = sheets.Claims.length;
const closed = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  itemName: "Abyssal whip",
  claimId: "before-event"
}));
assert.strictEqual(closed.status, "event_closed");
assert.strictEqual(
  sheets.Claims.length,
  claimsBeforeClosedAttempt,
  "an out-of-window drop must not create a Claims row"
);
sheets.Config.pop();

const first = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  itemName: "Abyssal whip",
  source: "Abyssal demon",
  claimId: "group-claim-1"
}));
assert.strictEqual(first.status, "claimed");
assert.strictEqual(first.tileId, "rare-drop");
assert.strictEqual(first.tileName, "Any rare drop");
assert.strictEqual(first.itemId, 4151);
assert.strictEqual(first.remaining, 1);
assert.strictEqual(first.total, 2);
assert.strictEqual(sheets.Claims.length, 2);

const alternative = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 21034,
  itemName: "Dexterous prayer scroll",
  claimId: "group-claim-2"
}));
assert.strictEqual(alternative.status, "duplicate");
assert.strictEqual(alternative.tileId, "rare-drop");
assert.strictEqual(alternative.itemId, 4151, "duplicate response identifies the winning item");
assert.strictEqual(sheets.Claims.length, 2, "alternatives create only one logical claim");

const replay = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  claimId: "group-claim-1"
}));
assert.strictEqual(replay.status, "claimed");
assert.strictEqual(replay.replay, true);
assert.strictEqual(replay.itemId, 4151);
assert.strictEqual(sheets.Claims.length, 2);

// Only the mutable Claims tab may be read while the lock is held. Items and Teams are static
// for the duration of an event, so reading them under the lock would inflate the hold time
// for every concurrent claim without buying any consistency.
sheetReadsUnderLock.length = 0;
const lockScoped = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 11832,
  itemName: "Bandos chestplate",
  claimId: "lock-scope-1"
}));
assert.strictEqual(lockScoped.status, "claimed");
assert.deepStrictEqual(
  Array.from(new Set(sheetReadsUnderLock)).sort(),
  ["Attempts", "Claims"],
  "only mutable state may be read while the script lock is held"
);
assert.strictEqual(lockDepth, 0, "handleClaim must release the lock it took");

const undoLockScoped = output(context.handleUnclaim({
  admin_token: "organizer-secret",
  team: "Team One",
  tile_id: "11832"
}));
assert.strictEqual(undoLockScoped.status, "unclaimed");

sheetReadsUnderLock.length = 0;
const strangerClaim = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Not On Any Team",
  itemId: 4151,
  itemName: "Abyssal whip",
  claimId: "stranger-1"
}));
assert.strictEqual(strangerClaim.status, "not_on_team");
assert.deepStrictEqual(
  Array.from(new Set(sheetReadsUnderLock)).sort(),
  ["Attempts", "Claims"],
  "a not_on_team rejection must not read Items or Teams under the lock"
);

sheetReadsUnderLock.length = 0;
const offBoardClaim = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 995,
  itemName: "Coins",
  claimId: "off-board-1"
}));
assert.strictEqual(offBoardClaim.status, "not_on_board");
assert.deepStrictEqual(
  Array.from(new Set(sheetReadsUnderLock)).sort(),
  ["Attempts", "Claims"],
  "a not_on_board rejection must not read Items or Teams under the lock"
);
assert.strictEqual(lockDepth, 0, "the rejection paths release the lock");

// Rosters change mid-event when a player is subbed out. A retry of a claim the Sheet already
// committed must still replay: the client treats not_on_team as a resolved outcome, so a
// rejection here would stop the retry and lose the announcement for a real claim. This is why
// the team check stays behind the claimId replay check even though Teams is read earlier.
const teamsBeforeSubOut = sheets.Teams.map(row => row.slice());
sheets.Teams = [["rsn", "team"], ["substitute", "Team One"]];
const replayAfterSubOut = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  itemName: "Abyssal whip",
  claimId: "group-claim-1"
}));
assert.strictEqual(replayAfterSubOut.status, "claimed");
assert.strictEqual(replayAfterSubOut.replay, true);
assert.strictEqual(replayAfterSubOut.team, "Team One");

// A brand new claim from the subbed-out player is still rejected.
const freshAfterSubOut = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 21034,
  itemName: "Dexterous prayer scroll",
  claimId: "after-sub-out"
}));
assert.strictEqual(freshAfterSubOut.status, "not_on_team");
sheets.Teams = teamsBeforeSubOut;
assert.strictEqual(sheets.Claims.length, 2, "the sub-out probes must not write a claim");

const board = output(context.handleBoard({
  token: "participant-secret",
  rsn: "Jake"
}));
assert.strictEqual(board.tiles.length, 2);
assert.strictEqual(board.remaining, 1);
assert.strictEqual(board.tiles[0].options.length, 2);
assert.strictEqual(board.tiles[0].claimedItem.id, 4151);

const unclaimed = output(context.handleUnclaim({
  admin_token: "organizer-secret",
  team: "Team One",
  tile_id: "rare-drop"
}));
assert.strictEqual(unclaimed.status, "unclaimed");
assert.strictEqual(sheets.Claims.length, 1);

// Real organizer example: a numeric-looking tile_id with three accepted dye items.
sheets.Items.push(
  [26807, "Abyssal dye", 26807, "Abyssal green dye", "", 2, ""],
  [26807, "Abyssal dye", 26809, "Abyssal blue dye", "", 2, ""],
  [26807, "Abyssal dye", 26811, "Abyssal red dye", "", 2, ""]
);

const dyeBoard = output(context.handleBoard({
  token: "participant-secret",
  rsn: "Jake"
}));
const dyeTile = dyeBoard.tiles.find(tile => tile.id === "26807");
assert(dyeTile, "numeric-looking tile ids are normalized to strings");
assert.strictEqual(dyeTile.name, "Abyssal dye");
assert.strictEqual(dyeTile.points, 1, "blank points default to one point");
assert.strictEqual(dyeTile.required, 2);
assert.deepStrictEqual(
  dyeTile.options.map(option => option.id),
  [26807, 26809, 26811]
);

const blueDye = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 26809,
  itemName: "Abyssal blue dye",
  claimId: "dye-claim-1"
}));
assert.strictEqual(blueDye.status, "progress");
assert.strictEqual(blueDye.tileId, "26807");
assert.strictEqual(blueDye.tileName, "Abyssal dye");
assert.strictEqual(blueDye.itemId, 26809);
assert.strictEqual(blueDye.itemName, "Abyssal blue dye");
assert.strictEqual(blueDye.progress, 1);
assert.strictEqual(blueDye.required, 2);
assert.strictEqual(blueDye.complete, false);
assert.strictEqual(blueDye.points, 0, "partial progress does not award tile points");

const blueDyeReplay = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 26809,
  itemName: "Abyssal blue dye",
  claimId: "dye-claim-1"
}));
assert.strictEqual(blueDyeReplay.status, "progress");
assert.strictEqual(blueDyeReplay.replay, true);
assert.strictEqual(blueDyeReplay.progress, 1, "replay returns the original progress");

const redDye = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 26811,
  itemName: "Abyssal red dye",
  claimId: "dye-claim-2"
}));
assert.strictEqual(redDye.status, "claimed");
assert.strictEqual(redDye.tileId, "26807");
assert.strictEqual(redDye.itemId, 26811);
assert.strictEqual(redDye.progress, 2);
assert.strictEqual(redDye.complete, true);
assert.strictEqual(redDye.points, 1, "points are awarded by the completing contribution");
assert.strictEqual(sheets.Claims.length, 3, "two distinct dyes produce two contribution rows");

const blueReplayAfterCompletion = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 26809,
  itemName: "Abyssal blue dye",
  claimId: "dye-claim-1"
}));
assert.strictEqual(blueReplayAfterCompletion.status, "progress");
assert.strictEqual(blueReplayAfterCompletion.progress, 1);
assert.strictEqual(
  blueReplayAfterCompletion.complete,
  false,
  "a replay preserves its original partial outcome even if the tile later completed"
);
assert.strictEqual(blueReplayAfterCompletion.points, 0);
assert.strictEqual(blueReplayAfterCompletion.claimedBy, null);

const greenAfterCompletion = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 26807,
  itemName: "Abyssal green dye",
  claimId: "dye-claim-3"
}));
assert.strictEqual(greenAfterCompletion.status, "duplicate");
assert.strictEqual(greenAfterCompletion.duplicateReason, "tile_complete");
assert.strictEqual(greenAfterCompletion.itemId, 26811, "duplicate reports the completing dye");
assert.strictEqual(greenAfterCompletion.points, 0, "duplicates never award points");
assert.strictEqual(sheets.Claims.length, 3);

const removeBlue = output(context.handleUnclaim({
  admin_token: "organizer-secret",
  team: "Team One",
  tile_id: "26807",
  item_id: 26809
}));
assert.strictEqual(removeBlue.status, "unclaimed");
assert.strictEqual(removeBlue.removed, 1);
assert.strictEqual(removeBlue.progress, 1);
assert.strictEqual(removeBlue.complete, false);

const resetDyes = output(context.handleUnclaim({
  admin_token: "organizer-secret",
  team: "Team One",
  tile_id: "26807"
}));
assert.strictEqual(resetDyes.status, "unclaimed");
assert.strictEqual(resetDyes.removed, 1);
assert.strictEqual(resetDyes.progress, 0);
assert.strictEqual(sheets.Claims.length, 1);

// The same generic threshold logic also handles 3-of-5 tiles.
sheets.Items.push(
  ["five-way", "Three of five", 30001, "Option one", 5, 3, ""],
  ["five-way", "Three of five", 30002, "Option two", 5, 3, ""],
  ["five-way", "Three of five", 30003, "Option three", 5, 3, ""],
  ["five-way", "Three of five", 30004, "Option four", 5, 3, ""],
  ["five-way", "Three of five", 30005, "Option five", 5, 3, ""]
);
const threeOfFiveStatuses = [30001, 30002, 30003].map((itemId, index) =>
  output(context.handleClaim({
    token: "participant-secret",
    rsn: "Jake",
    itemId,
    itemName: `Option ${index + 1}`,
    claimId: `five-way-${index + 1}`
  }))
);
assert.deepStrictEqual(
  threeOfFiveStatuses.map(result => result.status),
  ["progress", "progress", "claimed"]
);
assert.deepStrictEqual(
  threeOfFiveStatuses.map(result => result.progress),
  [1, 2, 3]
);
assert.strictEqual(threeOfFiveStatuses[2].required, 3);
assert.strictEqual(threeOfFiveStatuses[2].complete, true);
assert.strictEqual(threeOfFiveStatuses[2].points, 5);
const fourthOfCompletedTile = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 30004,
  itemName: "Option four",
  claimId: "five-way-4"
}));
assert.strictEqual(fourthOfCompletedTile.status, "duplicate");
assert.strictEqual(fourthOfCompletedTile.duplicateReason, "tile_complete");

assert.throws(() => context.buildTileCatalog([
  {tileId: "one", tileName: "First", itemId: 4151, itemName: "Whip", points: 1, required: 1},
  {tileId: "two", tileName: "Second", itemId: 4151, itemName: "Whip", points: 1, required: 1}
]), /appears more than once/);
assert.throws(() => context.buildTileCatalog([
  {tileId: "one", tileName: "First", itemId: 4151, itemName: "Whip", points: 1, required: 1},
  {tileId: "one", tileName: "Different", itemId: 21034, itemName: "Scroll", points: 1, required: 1}
]), /inconsistent/);
assert.throws(() => context.buildTileCatalog([
  {tileId: "too-many", tileName: "Too many", itemId: 4151, itemName: "Whip", points: 1, required: 2}
]), /requires more items/);
assert.notStrictEqual(
  context.claimKey("Team||One", "tile"),
  context.claimKey("Team", "One||tile"),
  "team and tile ids must not collide in the in-memory claim index"
);
["A5", "B5", "C5", "D5", "E5", "A26", "E25", "E26"].forEach(assertBalancedFormula);
const claimCountFormulaCells = ["B5", "C5", "D5", "E5", "E26"];
claimCountFormulaCells.forEach(cell => {
  const formula = generatedFormula(cell);
  assert(
    formula.includes("COUNTUNIQUEIFS(Claims!D2:D") &&
      formula.includes('Claims!D2:D,"<>"'),
    cell + " must count distinct nonblank contributed item ids without treating no matches as one"
  );
});
const remainingTilesFormula = generatedFormula("D5");
assert(
  remainingTilesFormula.includes("Items!F2:F") && remainingTilesFormula.includes("<needed"),
  "remaining tiles must compare progress with required_count"
);
const earnedPointsFormula = generatedFormula("C5");
assert(
  earnedPointsFormula.includes(">=needed") && earnedPointsFormula.includes("IF(points=\"\",1,points),0"),
  "points must be awarded only when the threshold is complete"
);
assert(
  generatedFormula("E26").includes('progress&\"/\"&needed'),
  "the team matrix must display partial K-of-N progress"
);

// Completed and Remaining Tiles must partition the board, as must Points and Remaining
// Points. They are the same count either side of the threshold, so the pair has to differ
// only in the comparator: any other difference means a team's completed and remaining columns
// no longer add up to the whole board.
[["B5", "D5"], ["C5", "E5"]].forEach(([done, left]) => {
  assert.strictEqual(
    generatedFormula(done).replace(">=needed", "<needed"),
    generatedFormula(left),
    `${done} and ${left} must be the same expression either side of the threshold`
  );
});

// Every column that reads required_count has to default a blank one to 1, exactly as
// buildTileCatalog does, or a tile the organizer left blank reads as unreachable.
["B5", "C5", "D5", "E5", "E26"].forEach(cell => {
  assert(
    generatedFormula(cell).includes('IF(value="",1,value)'),
    cell + " must treat a blank required_count as 1, as the backend does"
  );
});

// A tab's header row is the backend's contract with the sheet, so the two ways of creating
// one must agree. setupSheet builds every tab from SHEET_HEADERS and upgradeGroupedTiles adds
// Attempts from the same place; a hand-written second copy is how a column gets added for new
// events and forgotten for upgraded ones.
// Array.from because SHEET_HEADERS is built inside the vm context and its arrays carry that
// context's prototype, which deepStrictEqual compares.
["Items", "Teams", "Claims", "Audit", "Attempts", "Config"].forEach(tab => {
  assert.deepStrictEqual(
    Array.from(context.SHEET_HEADERS[tab]),
    sheets[tab][0],
    tab + "'s schema must match the header row these tests run against"
  );
});
const upgradeSource = code.slice(code.indexOf("function upgradeGroupedTiles"));
assert(
  !/appendRow\(\s*\[\s*'claim_id'/.test(upgradeSource),
  "upgradeGroupedTiles must create Attempts from SHEET_HEADERS, not its own column list"
);

// ---------------------------------------------------------------------------
// Rejected authentication must not write to the authoritative spreadsheet (#35).
//
// The /exec deployment has to be public, so anyone who learns the URL can post invalid-token
// requests forever without knowing the event token. Auditing each attempt would let that
// traffic grow the sheet, burn write quota, and take the script lock away from real claims.
// ---------------------------------------------------------------------------

const auditRowsBeforeBadAuth = sheets.Audit.length;
const claimRowsBeforeBadAuth = sheets.Claims.length;

for (let attempt = 0; attempt < 25; attempt++) {
  const rejected = output(context.handleClaim({
    token: "not-the-event-token",
    rsn: "Jake",
    itemId: 4151,
    itemName: "Abyssal whip",
    claimId: "flood-" + attempt
  }));
  assert.strictEqual(rejected.error, "bad_token");
}

assert.strictEqual(
  sheets.Audit.length,
  auditRowsBeforeBadAuth,
  "repeated invalid-token claims must not append Audit rows"
);
assert.strictEqual(
  sheets.Claims.length,
  claimRowsBeforeBadAuth,
  "an invalid-token claim must not append a Claims row"
);
assert.strictEqual(lockDepth, 0, "a rejected claim must not leave the script lock held");

const badBoard = output(context.handleBoard({token: "not-the-event-token", rsn: "Jake"}));
assert.strictEqual(badBoard.error, "bad_token");

const badAdmin = output(context.handleUnclaim({
  admin_token: "not-the-admin-token",
  team: "Team One",
  tile_id: "rare-drop"
}));
assert.strictEqual(badAdmin.error, "bad_admin_token");
assert.strictEqual(
  sheets.Audit.length,
  auditRowsBeforeBadAuth,
  "invalid board and admin credentials must not append Audit rows either"
);
assert.strictEqual(
  sheets.Claims.length,
  claimRowsBeforeBadAuth,
  "a rejected unclaim must not delete or add Claims rows"
);

// Visibility is retained out-of-band, bounded by a coarse time bucket rather than one record
// per attempt, and never records the attempted credential.
const rejectionKeys = Object.keys(scriptCache).filter(key => key.startsWith("auth_reject_"));
assert.strictEqual(
  rejectionKeys.length,
  2,
  "rejected-auth counters are bucketed, not one entry per attempt: " + rejectionKeys.join(", ")
);
const participantKey = rejectionKeys.find(key => key.includes("participant"));
assert.strictEqual(
  scriptCache[participantKey],
  "26",
  "every rejected participant-token attempt is counted in its bucket"
);
const cachedValues = rejectionKeys.join(" ") + " " + Object.values(scriptCache).join(" ");
assert(
  !cachedValues.includes("not-the-event-token") && !cachedValues.includes("not-the-admin-token"),
  "the attempted credential must never be stored"
);

// A valid token with an unusable payload is authenticated traffic and stays auditable.
const badRequest = output(context.handleClaim({
  token: "participant-secret",
  rsn: "",
  itemId: "not-a-number"
}));
assert.strictEqual(badRequest.error, "bad_request");
assert.strictEqual(
  sheets.Audit.length,
  auditRowsBeforeBadAuth + 1,
  "authenticated rejections remain auditable"
);

// ---------------------------------------------------------------------------
// The backend never announces (#32).
//
// Announcing from Apps Script meant calling UrlFetchApp while the script lock was held, so a
// slow or rate-limited Discord endpoint could extend the hold and turn concurrent drops into
// lock_timeout retries. The announcement is the client's job regardless: only the plugin can
// screenshot the drop. The UrlFetchApp stub above throws, so any claim path that tried to
// reach the network would fail this suite rather than silently regress.
// ---------------------------------------------------------------------------

assert.strictEqual(
  typeof context.postDiscord,
  "undefined",
  "postDiscord must not exist; the backend has no announcement path"
);

// Even with the retired Config keys still present on an organizer's sheet, a claim must
// neither read them nor act on them.
sheets.Config.push(["announce_from_backend", "true"]);
sheets.Config.push(["discord_webhook", "https://discord.invalid/webhook"]);
const claimWithLegacyAnnounceConfig = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 11832,
  itemName: "Bandos chestplate",
  claimId: "no-backend-announce"
}));
assert.strictEqual(
  claimWithLegacyAnnounceConfig.status,
  "claimed",
  "a claim still succeeds when retired announcement keys linger in Config"
);
assert.strictEqual(lockDepth, 0, "the claim released the script lock");
sheets.Config.pop();
sheets.Config.pop();

// setupSheet must not reintroduce a place to paste a webhook into the sheet.
const setupSource = code.slice(code.indexOf("function setupSheet"));
assert(
  !setupSource.includes("discord_webhook") && !setupSource.includes("announce_from_backend"),
  "setupSheet must not seed retired announcement Config keys"
);

// ---------------------------------------------------------------------------
// Teams validation and display casing (#38).
//
// resolveTeam used to return the first row whose normalized name matched, so two rows for the
// same player silently resolved to whichever came first, and a half-filled row looked exactly
// like an unlisted player. Teams is as load-bearing as Items and now fails just as visibly.
// ---------------------------------------------------------------------------

const teamsBeforeRosterTests = sheets.Teams.map(row => row.slice());
const claimsBeforeRosterTests = sheets.Claims.map(row => row.slice());

// RuneScape names ignore case, treat _ and space as equivalent, and never contain runs of
// separators. All of these are one player.
["Jake Steele", "jake_steele", "JAKE__STEELE", "  Jake   Steele  ", "jake_ steele"]
  .forEach(variant => {
    assert.strictEqual(
      context.normalizeRsn(variant),
      "jake steele",
      variant + " must normalize to a single lookup key"
    );
  });
assert.strictEqual(context.normalizeRsn("  "), null, "a blank name has no lookup key");
assert.strictEqual(context.normalizeRsn(null), null);

// Two spellings of one name on different teams is ambiguous configuration, not a silent
// first-row win. The error names both rows so the organizer can find them.
sheets.Teams = [
  ["rsn", "team"],
  ["Jake_Steele", "Team One"],
  ["jake steele", "Team Two"]
];
assert.throws(
  () => context.handleBoard({token: "participant-secret", rsn: "Jake_Steele"}),
  /Teams rows 2 and 3 are the same RuneScape name/,
  "duplicate normalized RSNs must fail with both row numbers"
);

// A name with no team reads as an unlisted player unless it is called out explicitly.
sheets.Teams = [["rsn", "team"], ["Jake_Steele", ""]];
assert.throws(
  () => context.handleBoard({token: "participant-secret", rsn: "Jake_Steele"}),
  /Teams row 2 has rsn "Jake_Steele" with no team/,
  "a nonblank rsn with a blank team must identify its row"
);

sheets.Teams = [["rsn", "team"], ["", "Team One"]];
assert.throws(
  () => context.handleBoard({token: "participant-secret", rsn: "Jake"}),
  /Teams row 2 assigns a team with no rsn/
);

// Trailing blank rows are ordinary spreadsheet padding and must not fail the event.
sheets.Teams = [["rsn", "team"], ["Jake_Steele", "Team One"], ["", ""], ["", ""]];
const paddedBoard = output(context.handleBoard({
  token: "participant-secret",
  rsn: "jake steele"
}));
assert.strictEqual(paddedBoard.status, "ok");
assert.strictEqual(
  paddedBoard.team,
  "Team One",
  "blank padding rows are skipped and lookup stays separator-insensitive"
);

// Claims record the organizer's spelling, not the normalized lookup key, so the sidebar and
// Leaderboard show the name a human recognises.
sheets.Claims = [claimsBeforeRosterTests[0].slice()];
const casedClaim = output(context.handleClaim({
  token: "participant-secret",
  rsn: "JAKE__STEELE",
  itemId: 11832,
  itemName: "Bandos chestplate",
  claimId: "display-casing-1"
}));
assert.strictEqual(casedClaim.status, "claimed");
assert.strictEqual(
  casedClaim.claimedBy,
  "Jake_Steele",
  "the claim response reports the canonical Teams spelling"
);
const rsnColumn = claimsBeforeRosterTests[0].indexOf("rsn");
assert.strictEqual(
  sheets.Claims[1][rsnColumn],
  "Jake_Steele",
  "the Claims row stores the canonical Teams spelling"
);
const casedBoard = output(context.handleBoard({
  token: "participant-secret",
  rsn: "jake_steele"
}));
const casedTile = casedBoard.tiles.find(tile => tile.id === "11832");
assert.strictEqual(casedTile.claimedBy, "Jake_Steele", "the board shows the canonical spelling");

// A Teams tab that goes ambiguous mid-event must not strand a claim the Sheet already
// committed. The client treats a rejection as resolved, so a retry that failed here would
// lose the announcement for a real claim -- the same reason not_on_team sits behind the
// replay check.
sheets.Teams = [
  ["rsn", "team"],
  ["Jake_Steele", "Team One"],
  ["jake steele", "Team Two"]
];
const replayThroughBadRoster = output(context.handleClaim({
  token: "participant-secret",
  rsn: "JAKE__STEELE",
  itemId: 11832,
  claimId: "display-casing-1"
}));
assert.strictEqual(replayThroughBadRoster.status, "claimed");
assert.strictEqual(replayThroughBadRoster.replay, true);
assert.strictEqual(
  replayThroughBadRoster.claimedBy,
  "Jake_Steele",
  "the replay reports the spelling recorded at claim time"
);
assert.strictEqual(lockDepth, 0, "the replay released the script lock");

// A brand new claim against the same ambiguous roster still fails visibly.
assert.throws(
  () => context.handleClaim({
    token: "participant-secret",
    rsn: "Jake_Steele",
    itemId: 4151,
    itemName: "Abyssal whip",
    claimId: "ambiguous-roster-1"
  }),
  /Teams rows 2 and 3 are the same RuneScape name/,
  "a fresh claim must not pick a team out of an ambiguous roster"
);
assert.strictEqual(lockDepth, 0, "the failed claim released the script lock");

sheets.Teams = teamsBeforeRosterTests;
sheets.Claims = claimsBeforeRosterTests;

// ---------------------------------------------------------------------------
// Claims rows are validated against the Items catalog (#34).
//
// Tile completion counts contributions, so a mistyped manual Claims row naming an unrelated
// item used to advance or complete a tile and award points. Claims is the documented
// correction surface, so a bad edit has to fail visibly instead of changing the result.
// ---------------------------------------------------------------------------

const claimsBeforeIntegrity = sheets.Claims.map(row => row.slice());
const claimRow = (team, tileId, tileName, itemId, itemName, claimId) =>
  [team, tileId, tileName, itemId, itemName, "Jake", new Date(), claimId, "", 1, true];

// A tile that no longer exists in Items must not silently count or silently vanish.
sheets.Claims = [claimsBeforeIntegrity[0].slice(),
  claimRow("Team One", "ghost-tile", "Deleted tile", 4151, "Abyssal whip", "orphan-1")];
assert.throws(
  () => context.handleBoard({token: "participant-secret", rsn: "Jake"}),
  /Claims row 2 credits tile_id "ghost-tile", which is not in Items/,
  "an unknown tile_id must fail with its Claims row"
);

// The whip is an option of rare-drop, not of tile 11832. Counting it toward 11832 would
// complete a tile nobody earned.
sheets.Claims = [claimsBeforeIntegrity[0].slice(),
  claimRow("Team One", "11832", "Bandos chestplate", 4151, "Abyssal whip", "wrong-tile-1")];
assert.throws(
  () => context.handleBoard({token: "participant-secret", rsn: "Jake"}),
  /Claims row 2 credits item_id 4151 to tile_id "11832", which does not list that item/,
  "an item credited to the wrong tile must fail with its Claims row"
);

// New claims fail closed while Claims integrity is invalid rather than counting the bad row.
const claimsLengthWhileInvalid = sheets.Claims.length;
assert.throws(
  () => context.handleClaim({
    token: "participant-secret",
    rsn: "Jake",
    itemId: 21034,
    itemName: "Dexterous prayer scroll",
    claimId: "while-invalid-1"
  }),
  /Claims row 2 credits item_id 4151/,
  "a new claim must not be evaluated against invalid Claims state"
);
assert.strictEqual(
  sheets.Claims.length,
  claimsLengthWhileInvalid,
  "the failed claim wrote nothing"
);
assert.strictEqual(lockDepth, 0, "the failed claim released the script lock");

// Admin unclaim is how the organizer repairs this, so it must keep working while the rows it
// is being asked to remove are exactly the ones failing validation.
const repaired = output(context.handleUnclaim({
  admin_token: "organizer-secret",
  team: "Team One",
  tile_id: "11832"
}));
assert.strictEqual(repaired.status, "unclaimed");
assert.strictEqual(repaired.removed, 1);
assert.strictEqual(
  sheets.Claims.length,
  1,
  "admin unclaim removed the invalid contribution"
);
const boardAfterRepair = output(context.handleBoard({token: "participant-secret", rsn: "Jake"}));
assert.strictEqual(
  boardAfterRepair.status,
  "ok",
  "the board recovers once the invalid row is removed"
);

// An orphaned row whose tile is gone from Items is removable the same way.
sheets.Claims = [claimsBeforeIntegrity[0].slice(),
  claimRow("Team One", "ghost-tile", "Deleted tile", 4151, "Abyssal whip", "orphan-2")];
const orphanRemoved = output(context.handleUnclaim({
  admin_token: "organizer-secret",
  team: "Team One",
  tile_id: "ghost-tile"
}));
assert.strictEqual(orphanRemoved.status, "unclaimed");
assert.strictEqual(orphanRemoved.removed, 1);
assert.strictEqual(sheets.Claims.length, 1, "the orphaned row is gone");

// Ids are authoritative; display text is historical. Renaming a tile or item in Items must
// not invalidate the claims already recorded under the old names.
sheets.Claims = [claimsBeforeIntegrity[0].slice(),
  claimRow("Team One", "rare-drop", "Any rare drop (old name)", 4151,
    "Abyssal whip (old name)", "renamed-1")];
const renamedBoard = output(context.handleBoard({token: "participant-secret", rsn: "Jake"}));
assert.strictEqual(renamedBoard.status, "ok", "renamed display text is not an integrity error");
const renamedTile = renamedBoard.tiles.find(tile => tile.id === "rare-drop");
assert.strictEqual(renamedTile.claimed, true);
assert.strictEqual(
  renamedTile.claimedItem.name,
  "Abyssal whip (old name)",
  "the historical name recorded at claim time is preserved"
);

// Structural duplicates still fail, and now say which row.
sheets.Claims = [claimsBeforeIntegrity[0].slice(),
  claimRow("Team One", "rare-drop", "Any rare drop", 4151, "Abyssal whip", "dupe-a"),
  claimRow("Team One", "rare-drop", "Any rare drop", 4151, "Abyssal whip", "dupe-b")];
assert.throws(
  () => context.handleBoard({token: "participant-secret", rsn: "Jake"}),
  /multiple Claims rows for team Team One, tile_id rare-drop, item_id 4151 \(Claims row 3\)/,
  "a duplicate contribution names the offending row"
);

sheets.Claims = [claimsBeforeIntegrity[0].slice(),
  claimRow("Team One", "rare-drop", "Any rare drop", 4151, "Abyssal whip", "same-id"),
  claimRow("Team One", "11832", "Bandos chestplate", 11832, "Bandos chestplate", "same-id")];
assert.throws(
  () => context.handleBoard({token: "participant-secret", rsn: "Jake"}),
  /claim_id appears more than once: same-id \(Claims row 3\)/,
  "a duplicate claim_id names the offending row"
);

sheets.Claims = claimsBeforeIntegrity;

// The organizer looks at the Leaderboard, not at an HTTP response, so the same check is
// surfaced there.
const integrityFormula = generatedFormula("G5");
assert(
  integrityFormula.includes("COUNTIFS(Items!A2:A,Claims!B2:B,Items!C2:C,Claims!D2:D)=0"),
  "the leaderboard must flag Claims rows whose tile/item pair is absent from Items"
);
assert(
  integrityFormula.includes("Claims!A2:A<>"),
  "blank Claims padding rows must not be reported as invalid"
);

// ---------------------------------------------------------------------------
// Terminal rejections are idempotent across a lost response (#36).
//
// Accepted contributions already replay from their Claims row. Rejections went only to Audit,
// which is never consulted, so a retry of the same claimId after a lost HTTP response was
// re-evaluated against whatever the state had become by then.
// ---------------------------------------------------------------------------

const claimsBeforeLedger = sheets.Claims.map(row => row.slice());
const itemsBeforeLedger = sheets.Items.map(row => row.slice());
const teamsBeforeLedger = sheets.Teams.map(row => row.slice());
sheets.Claims = [claimsBeforeLedger[0].slice()];

// A drop rejected just before event_start used to be accepted by its own retry a moment
// after the event opened, silently extending the event for one player.
sheets.Config.push(["event_start", new Date(Date.now() + 60 * 60 * 1000)]);
const rejectedBeforeStart = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  itemName: "Abyssal whip",
  claimId: "lost-response-start"
}));
assert.strictEqual(rejectedBeforeStart.status, "event_closed");
sheets.Config.pop();

const retryAfterEventOpened = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  itemName: "Abyssal whip",
  claimId: "lost-response-start"
}));
assert.strictEqual(
  retryAfterEventOpened.status,
  "event_closed",
  "a retry must return the original outcome even though the event has since opened"
);
assert.strictEqual(retryAfterEventOpened.replay, true);
assert.strictEqual(
  sheets.Claims.length,
  1,
  "the replayed rejection must not create a Claims row"
);

// A fresh drop of the same item is a different operation and is accepted normally.
const freshAfterOpen = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  itemName: "Abyssal whip",
  claimId: "fresh-after-open"
}));
assert.strictEqual(
  freshAfterOpen.status,
  "claimed",
  "a new claim id is evaluated against current state, not the ledger"
);

// A roster edit between attempts used to turn not_on_team into an accepted claim.
sheets.Claims = [claimsBeforeLedger[0].slice()];
sheets.Teams = [["rsn", "team"], ["someone else", "Team One"]];
const rejectedOffRoster = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  itemName: "Abyssal whip",
  claimId: "lost-response-team"
}));
assert.strictEqual(rejectedOffRoster.status, "not_on_team");

sheets.Teams = [["rsn", "team"], ["jake", "Team One"]];
const retryAfterRosterFixed = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  itemName: "Abyssal whip",
  claimId: "lost-response-team"
}));
assert.strictEqual(
  retryAfterRosterFixed.status,
  "not_on_team",
  "a retry must not become an accepted claim because Teams changed"
);
assert.strictEqual(retryAfterRosterFixed.replay, true);
assert.strictEqual(sheets.Claims.length, 1, "the replayed rejection wrote nothing");

// The same for a board edit between attempts.
const rejectedOffBoard = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 995,
  itemName: "Coins",
  claimId: "lost-response-board"
}));
assert.strictEqual(rejectedOffBoard.status, "not_on_board");

sheets.Items.push(["coins", "Coins", 995, "Coins", 1, 1, ""]);
const retryAfterBoardGrew = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 995,
  itemName: "Coins",
  claimId: "lost-response-board"
}));
assert.strictEqual(
  retryAfterBoardGrew.status,
  "not_on_board",
  "a retry must not become an accepted claim because Items changed"
);
assert.strictEqual(retryAfterBoardGrew.replay, true);
assert.strictEqual(
  retryAfterBoardGrew.itemName,
  "Coins",
  "the replay carries the fields the client needs to describe the outcome"
);
sheets.Items = itemsBeforeLedger.map(row => row.slice());

// A duplicate is terminal too, and replays with the fields describe() renders.
sheets.Claims = [claimsBeforeLedger[0].slice()];
output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  itemName: "Abyssal whip",
  claimId: "ledger-winner"
}));
const duplicateRejection = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 21034,
  itemName: "Dexterous prayer scroll",
  claimId: "lost-response-duplicate"
}));
assert.strictEqual(duplicateRejection.status, "duplicate");

const retriedDuplicate = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 21034,
  itemName: "Dexterous prayer scroll",
  claimId: "lost-response-duplicate"
}));
assert.strictEqual(retriedDuplicate.status, "duplicate");
assert.strictEqual(retriedDuplicate.replay, true);
assert.strictEqual(
  retriedDuplicate.complete,
  true,
  "the replayed duplicate still reports that the tile was already complete"
);
assert.strictEqual(retriedDuplicate.tileName, "Any rare drop");

// Claims stays authoritative: an accepted contribution replays from its own row, never from
// the ledger, because a row in Claims means the contribution really happened.
const acceptedReplay = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  claimId: "ledger-winner"
}));
assert.strictEqual(acceptedReplay.status, "claimed");
assert.strictEqual(acceptedReplay.replay, true);

// A claim id names one operation. Reusing it for a different player or item must fail closed
// rather than report somebody else's outcome.
const conflictingRsn = output(context.handleClaim({
  token: "participant-secret",
  rsn: "someone else",
  itemId: 21034,
  itemName: "Dexterous prayer scroll",
  claimId: "lost-response-duplicate"
}));
assert.strictEqual(conflictingRsn.error, "claim_id_conflict");

const conflictingItem = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 11832,
  itemName: "Bandos chestplate",
  claimId: "lost-response-duplicate"
}));
assert.strictEqual(conflictingItem.error, "claim_id_conflict");
assert.strictEqual(lockDepth, 0, "the conflict path released the script lock");

// The ledger holds operational fields only.
const ledgerText = JSON.stringify(sheets.Attempts);
["participant-secret", "organizer-secret", "discord", "token"].forEach(secret => {
  assert(
    !ledgerText.includes(secret),
    "the Attempts ledger must never store credentials: found " + secret
  );
});

// A deployment that has not re-run setupSheet has no Attempts tab. Claims must keep working
// with the old semantics rather than every claim failing mid-event on a missing tab.
const ledgerRows = sheets.Attempts;
delete sheets.Attempts;
sheets.Claims = [claimsBeforeLedger[0].slice()];
const legacyRejection = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 995,
  itemName: "Coins",
  claimId: "legacy-backend-1"
}));
assert.strictEqual(
  legacyRejection.status,
  "not_on_board",
  "a sheet without the Attempts tab still decides claims"
);
const legacyAccepted = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  itemName: "Abyssal whip",
  claimId: "legacy-backend-2"
}));
assert.strictEqual(legacyAccepted.status, "claimed");
assert.strictEqual(lockDepth, 0, "the legacy path released the script lock");
sheets.Attempts = ledgerRows;

sheets.Claims = claimsBeforeLedger;
sheets.Teams = teamsBeforeLedger;

// ---------------------------------------------------------------------------
// Each rejectClaim branch records one Audit row and one Attempts row, and a retry of that
// claim id returns the same decision after the sheet has changed underneath it. A new claim
// id, issued after that change, is the control: it must see the new state, or the test
// would pass even if the retry were re-evaluated instead of replayed.
// ---------------------------------------------------------------------------

const rejectClaimSnapshot = ["Items", "Teams", "Claims", "Audit", "Attempts", "Config"]
  .reduce((saved, name) => {
    saved[name] = sheets[name].map(row => row.slice());
    return saved;
  }, {});

function participantClaim(overrides) {
  return Object.assign({
    token: "participant-secret",
    rsn: "Jake",
    itemId: 4151,
    itemName: "Abyssal whip",
    source: "test"
  }, overrides);
}

function assertRejectClaimRecorded(label, request, mutate, freshRequest) {
  const claimsBefore = sheets.Claims.length;
  const auditBefore = sheets.Audit.length;
  const attemptsBefore = sheets.Attempts.length;
  const first = output(context.handleClaim(request));

  const auditAdded = sheets.Audit.slice(auditBefore);
  const attemptsAdded = sheets.Attempts.slice(attemptsBefore);
  assert.strictEqual(auditAdded.length, 1, label + " writes one Audit row");
  assert.strictEqual(attemptsAdded.length, 1, label + " writes one Attempts row");
  assert.strictEqual(String(auditAdded[0][3]), first.status, label + " Audit result");
  assert.strictEqual(sheetCellValue(attemptsAdded[0][0]), request.claimId, label + " Attempts claim id");
  assert.strictEqual(String(attemptsAdded[0][4]), first.status, label + " Attempts status");
  assert.strictEqual(sheets.Claims.length, claimsBefore, label + " writes no Claims row");

  mutate();
  const fresh = output(context.handleClaim(freshRequest));
  assert.notStrictEqual(
    fresh.status,
    first.status,
    label + " control: a new claim id is evaluated against the sheet now"
  );

  const auditAfter = sheets.Audit.length;
  const attemptsAfter = sheets.Attempts.length;
  const claimsAfter = sheets.Claims.length;
  const replay = output(context.handleClaim(request));
  assert.strictEqual(replay.status, first.status, label + " replay keeps the original status");
  assert.strictEqual(replay.replay, true, label + " replay is marked as one");
  // The fields describe() reads. A completed-tile duplicate's body names the contribution
  // that finished the tile, while the ledger names the item that was submitted: that is
  // what makes a reused claim id fail closed, and the chat line only needs the tile.
  ["tileId", "tileName", "complete", "team"].forEach(field => {
    if (Object.prototype.hasOwnProperty.call(first, field)) {
      assert.strictEqual(replay[field], first[field], label + " replay keeps " + field);
    }
  });
  if (first.itemId === request.itemId) {
    assert.strictEqual(replay.itemId, first.itemId, label + " replay keeps itemId");
    if (first.itemName != null) {
      assert.strictEqual(replay.itemName, first.itemName, label + " replay keeps itemName");
    }
  }
  const again = output(context.handleClaim(request));
  assert.deepStrictEqual(again, replay, label + " a second replay returns the same response");
  assert.strictEqual(sheets.Audit.length, auditAfter, label + " replay writes no Audit row");
  assert.strictEqual(sheets.Attempts.length, attemptsAfter, label + " replay writes no Attempts row");
  assert.strictEqual(sheets.Claims.length, claimsAfter, label + " replay writes no Claims row");
  return first;
}

function resetClaimWorld() {
  clearClaimCounters();
  sheets.Items = [
    ["tile_id", "tile_name", "item_id", "item_name", "points", "required_count", "notes"],
    ["rare-drop", "Any rare drop", 4151, "Abyssal whip", 3, 1, ""],
    ["rare-drop", "Any rare drop", 21034, "Dexterous prayer scroll", 3, 1, ""],
    ["pair", "Any two", 111, "Item A", 1, 2, ""],
    ["pair", "Any two", 222, "Item B", 1, 2, ""]
  ];
  sheets.Teams = [["rsn", "team"], ["jake", "Team One"]];
  sheets.Claims = [[
    "team", "tile_id", "tile_name", "item_id", "item_name", "rsn", "claimed_at",
    "claim_id", "source", "progress_after", "completed_tile"
  ]];
  sheets.Config = [
    ["key", "value"],
    ["token", "participant-secret"],
    ["admin_token", "organizer-secret"]
  ];
}

resetClaimWorld();
sheets.Config.push(["event_start", new Date(Date.now() + 60 * 60 * 1000)]);
assertRejectClaimRecorded(
  "event_closed",
  participantClaim({ claimId: "reject-closed", itemId: 4151, itemName: "Abyssal whip" }),
  () => { sheets.Config.pop(); },
  participantClaim({ claimId: "reject-closed-fresh", itemId: 4151, itemName: "Abyssal whip" })
);

resetClaimWorld();
assertRejectClaimRecorded(
  "not_on_team",
  participantClaim({
    claimId: "reject-team", rsn: "Ghost", itemId: 4151, itemName: "Abyssal whip"
  }),
  () => { sheets.Teams.push(["Ghost", "Team One"]); },
  participantClaim({
    claimId: "reject-team-fresh", rsn: "Ghost", itemId: 4151, itemName: "Abyssal whip"
  })
);

resetClaimWorld();
assertRejectClaimRecorded(
  "not_on_board",
  participantClaim({ claimId: "reject-board", itemId: 995, itemName: "Coins" }),
  () => { sheets.Items.push(["coins", "Coins", 995, "Coins", 1, 1, ""]); },
  participantClaim({ claimId: "reject-board-fresh", itemId: 995, itemName: "Coins" })
);

resetClaimWorld();
const completedTile = output(context.handleClaim(
  participantClaim({ claimId: "reject-complete-setup" })
));
assert.strictEqual(completedTile.status, "claimed");
const tileDuplicate = assertRejectClaimRecorded(
  "duplicate tile_complete",
  participantClaim({
    claimId: "reject-tile-complete",
    itemId: 21034,
    itemName: "Dexterous prayer scroll"
  }),
  () => { sheets.Claims = [sheets.Claims[0].slice()]; },
  participantClaim({
    claimId: "reject-tile-complete-fresh",
    itemId: 21034,
    itemName: "Dexterous prayer scroll"
  })
);
assert.strictEqual(tileDuplicate.duplicateReason, "tile_complete");

resetClaimWorld();
const progressedTile = output(context.handleClaim(participantClaim({
  claimId: "reject-progress-setup",
  itemId: 111,
  itemName: "Item A"
})));
assert.strictEqual(progressedTile.status, "progress");
const itemDuplicate = assertRejectClaimRecorded(
  "duplicate item_recorded",
  participantClaim({
    claimId: "reject-item-recorded",
    itemId: 111,
    itemName: "Item A"
  }),
  () => { sheets.Claims = [sheets.Claims[0].slice()]; },
  participantClaim({
    claimId: "reject-item-recorded-fresh",
    itemId: 111,
    itemName: "Item A"
  })
);
assert.strictEqual(itemDuplicate.duplicateReason, "item_recorded");

Object.keys(rejectClaimSnapshot).forEach(name => {
  sheets[name] = rejectClaimSnapshot[name];
});

// ---------------------------------------------------------------------------
// Caller-controlled cells are stored as text, never as formulas (#59).
//
// The event token is enough to send source, itemName, or rsn starting with
// =, +, -, or @. Those cells share a spreadsheet with admin_token. The raw row keeps
// Sheets' leading apostrophe; getValues() (and therefore replay) sees the original text.
// ---------------------------------------------------------------------------

const formulaSnapshot = ["Items", "Teams", "Claims", "Audit", "Attempts"].reduce((saved, name) => {
  saved[name] = sheets[name].map(row => row.slice());
  return saved;
}, {});

sheets.Items = [
  ["tile_id", "tile_name", "item_id", "item_name", "points", "required_count", "notes"],
  ["rare-drop", "Any rare drop", 4151, "Abyssal whip", 3, 1, ""],
  ["11832", "Bandos chestplate", 11832, "Bandos chestplate", 1, 1, ""]
];
sheets.Teams = [["rsn", "team"], ["jake", "Team One"]];
sheets.Claims = [formulaSnapshot.Claims[0].slice()];
sheets.Attempts = [formulaSnapshot.Attempts[0].slice()];
sheets.Audit = [formulaSnapshot.Audit[0].slice()];

["Collection log", "General Graardor", "Nex", "Abyssal demon"].forEach(source => {
  assert.strictEqual(context.sheetText(source), source, source + " must be stored unchanged");
});
["=", "+", "-", "@"].forEach(prefix => {
  const value = prefix + '1+1';
  assert.strictEqual(context.sheetText(value), "'" + value);
  assert.strictEqual(
    context.readSheetText("'" + value),
    value,
    "a preserved text marker still matches the claim id"
  );
  assert.strictEqual(
    context.readSheetText(value),
    value,
    "a marker Sheets already consumed still matches the claim id"
  );
});
assert.strictEqual(context.sheetText(4151), 4151);
assert.strictEqual(context.sheetText(""), "");
assert.strictEqual(context.readSheetText("'Collection log"), "'Collection log");

const claimColumns = sheets.Claims[0];
const attemptColumns = sheets.Attempts[0];
const claimIdColumn = claimColumns.indexOf("claim_id");
const sourceColumn = claimColumns.indexOf("source");
const claimItemColumn = claimColumns.indexOf("item_name");
const attemptClaimColumn = attemptColumns.indexOf("claim_id");
const attemptRsnColumn = attemptColumns.indexOf("rsn");
const attemptItemColumn = attemptColumns.indexOf("item_name");

const collection = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 11832,
  itemName: "Bandos chestplate",
  source: "Collection log",
  claimId: "collection-log-1"
}));
assert.strictEqual(collection.status, "claimed");
assert.strictEqual(sheets.Claims[1][sourceColumn], "Collection log");
assert.strictEqual(sheets.Claims[1][claimIdColumn], "'collection-log-1");
assert.strictEqual(sheets.Claims[1][claimItemColumn], "Bandos chestplate");
const collectionReplay = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 11832,
  claimId: "collection-log-1"
}));
assert.strictEqual(collectionReplay.replay, true);
assert.strictEqual(sheets.Claims.length, 2, "a normal claim id still replays from the sheet");

const formulaSource = '=IMPORTDATA("https://example.invalid/sheet")';
const formulaClaimId = "formula-source-1";
const accepted = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  itemName: "Abyssal whip",
  source: formulaSource,
  claimId: formulaClaimId,
  admin_token: "organizer-secret",
  discord_webhook: "https://discord.invalid/webhook"
}));
assert.strictEqual(accepted.status, "claimed");
assert.strictEqual(sheets.Claims[2][claimIdColumn], "'" + formulaClaimId);
assert.strictEqual(sheets.Claims[2][sourceColumn], "'" + formulaSource);
assert.strictEqual(sheets.Claims[2][claimItemColumn], "Abyssal whip");
const acceptedAudit = sheets.Audit[sheets.Audit.length - 1];
const acceptedPayload = JSON.parse(acceptedAudit[5]);
assert.strictEqual(acceptedPayload.source, formulaSource);
assert.strictEqual(acceptedPayload.claimId, formulaClaimId);
assert.strictEqual(acceptedPayload.token, undefined);
assert.strictEqual(acceptedPayload.admin_token, undefined);
assert.strictEqual(acceptedPayload.discord_webhook, undefined);
assert(!acceptedAudit[5].includes("participant-secret"));
assert(!acceptedAudit[5].includes("organizer-secret"));
assert(!acceptedAudit[5].includes("discord"));
assert.strictEqual(acceptedAudit[5].charAt(0), "{", "audit JSON itself must not be a formula");
const formulaReplay = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 4151,
  itemName: "Abyssal whip",
  source: formulaSource,
  claimId: formulaClaimId
}));
assert.strictEqual(formulaReplay.status, "claimed");
assert.strictEqual(formulaReplay.replay, true);
assert.strictEqual(sheets.Claims.length, 3, "a claim with a formula-shaped source must replay, not claim twice");
assert.strictEqual(sheets.Audit.length, 3, "an accepted replay writes no second audit row");

const attemptSource = "@SUM(A1)";
const attemptClaimId = "formula-item-1";
const attemptItemName = "@Coins";
const offBoard = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 995,
  itemName: attemptItemName,
  source: attemptSource,
  claimId: attemptClaimId,
  admin_token: "organizer-secret",
  discord_webhook: "https://discord.invalid/webhook"
}));
assert.strictEqual(offBoard.status, "not_on_board");
const attemptRow = sheets.Attempts[sheets.Attempts.length - 1];
assert.strictEqual(attemptRow[attemptClaimColumn], "'" + attemptClaimId);
assert.strictEqual(attemptRow[attemptColumns.indexOf("status")], "not_on_board");
assert.strictEqual(attemptRow[attemptItemColumn], "'" + attemptItemName);
const offBoardAudit = sheets.Audit[sheets.Audit.length - 1];
assert.strictEqual(offBoardAudit[3], "not_on_board");
const offBoardPayload = JSON.parse(offBoardAudit[5]);
assert.strictEqual(offBoardPayload.source, attemptSource);
assert.strictEqual(offBoardPayload.claimId, attemptClaimId);
assert.strictEqual(offBoardPayload.token, undefined);
assert.strictEqual(offBoardPayload.admin_token, undefined);
assert.strictEqual(offBoardPayload.discord_webhook, undefined);
assert(!offBoardAudit[5].includes("participant-secret"));
assert(!offBoardAudit[5].includes("organizer-secret"));
assert(!offBoardAudit[5].includes("discord"));
assert(!JSON.stringify(attemptRow).includes("participant-secret"));
assert(!JSON.stringify(attemptRow).includes("organizer-secret"));
const offBoardReplay = output(context.handleClaim({
  token: "participant-secret",
  rsn: "Jake",
  itemId: 995,
  itemName: attemptItemName,
  source: attemptSource,
  claimId: attemptClaimId
}));
assert.strictEqual(offBoardReplay.status, "not_on_board");
assert.strictEqual(offBoardReplay.replay, true);
assert.strictEqual(offBoardReplay.itemName, attemptItemName);
assert.strictEqual(sheets.Attempts.length, 2, "a rejection with formula-shaped text must replay");

const formulaRsn = '=IMPORTRANGE("https://docs.google.com/spreadsheets/d/x","Config!A1")';
const rsnRejection = output(context.handleClaim({
  token: "participant-secret",
  rsn: formulaRsn,
  itemId: 4151,
  itemName: "Abyssal whip",
  source: "General Graardor",
  claimId: "formula-rsn-1"
}));
assert.strictEqual(rsnRejection.status, "not_on_team");
const rsnAttempt = sheets.Attempts[sheets.Attempts.length - 1];
assert.strictEqual(rsnAttempt[attemptClaimColumn], "'formula-rsn-1");
assert.strictEqual(rsnAttempt[attemptRsnColumn], "'" + formulaRsn.toLowerCase());
const rsnAudit = sheets.Audit[sheets.Audit.length - 1];
assert.strictEqual(rsnAudit[1], "'" + formulaRsn.toLowerCase());
const rsnPayload = JSON.parse(rsnAudit[5]);
assert.strictEqual(rsnPayload.source, "General Graardor");
assert.strictEqual(rsnPayload.rsn, formulaRsn);
assert(!rsnAudit[5].includes("participant-secret"));
const rsnReplay = output(context.handleClaim({
  token: "participant-secret",
  rsn: formulaRsn,
  itemId: 4151,
  claimId: "formula-rsn-1"
}));
assert.strictEqual(rsnReplay.status, "not_on_team");
assert.strictEqual(rsnReplay.replay, true);

assert(!code.includes("sheet(SHEET_CLAIMS).appendRow"));
assert(!code.includes("sheet(SHEET_ATTEMPTS).appendRow"));
assert(!code.includes("sheet(SHEET_AUDIT).appendRow"));
assert(!/\bUrlFetchApp\s*\./.test(code), "the backend must not call UrlFetchApp");
assert.strictEqual(lockDepth, 0, "the formula-text paths released the script lock");

Object.keys(formulaSnapshot).forEach(name => {
  sheets[name] = formulaSnapshot[name];
});

// ---------------------------------------------------------------------------
// A claim id must read back from the sheet exactly as it was sent.
//
// Sheets drops a leading apostrophe, so "'x" was stored as "x" and never matched its own row.
// Sending it for two tiles credited both under one id, and readClaims then refused the tab, which
// stopped every board fetch and claim in the event.
// ---------------------------------------------------------------------------

resetClaimWorld();
["'=x", "'abc", "=1-1", "+1-1", "-1", "@a-b", " a-b", "a-b ", "a-b\n", "a_b-c", "abc", "007",
  "constructor", "__proto__", "a".repeat(64) + "-", 7, true, ["a-b"], {}].forEach(claimId => {
  clearClaimCounters();
  const claimsBefore = sheets.Claims.length;
  const attemptsBefore = sheets.Attempts.length;
  const auditBefore = sheets.Audit.length;
  const label = JSON.stringify(claimId);
  const answer = output(context.handleClaim(participantClaim({ claimId, itemId: 4151 })));
  assert.strictEqual(answer.status, "error", label);
  assert.strictEqual(answer.error, "bad_claim_id", label);
  assert.strictEqual(answer.retryable, false, label);
  assert.strictEqual(sheets.Claims.length, claimsBefore, label + " writes no Claims row");
  assert.strictEqual(sheets.Attempts.length, attemptsBefore, label + " writes no Attempts row");
  assert.strictEqual(sheets.Audit.length, auditBefore + 1, label + " is audited");
});
assert.strictEqual(lockDepth, 0);

// What the plugin sends, and an id Sheets would otherwise turn into a date.
clearClaimCounters();
["123e4567-e89b-42d3-a456-426614174000", "2026-01-10"].forEach((claimId, index) => {
  const request = participantClaim({ claimId, itemId: [111, 222][index] });
  assert.strictEqual(output(context.handleClaim(request)).replay, false);
  assert.strictEqual(sheets.Claims[sheets.Claims.length - 1][7], "'" + claimId, "stored as text");
  assert.strictEqual(output(context.handleClaim(request)).replay, true);
});
const rejectedAsText = participantClaim({ claimId: "2026-01-11", itemId: 995 });
assert.strictEqual(output(context.handleClaim(rejectedAsText)).status, "not_on_board");
assert.strictEqual(sheets.Attempts[sheets.Attempts.length - 1][0], "'2026-01-11");
assert.strictEqual(output(context.handleClaim(rejectedAsText)).replay, true);

// An omitted id is still allowed; the backend generates one.
assert.strictEqual(output(context.handleClaim(participantClaim({ itemId: 4151 }))).status, "claimed");

// ---------------------------------------------------------------------------
// Authenticated claim traffic is capped per player (#67).
// ---------------------------------------------------------------------------

const sheetRows = () => ["Claims", "Attempts", "Audit"]
  .reduce((total, name) => total + sheets[name].length, 0);
const assertRateLimited = (request, label) => {
  const rowsBefore = sheetRows();
  const realLock = context.LockService.getScriptLock;
  context.LockService.getScriptLock = () => { throw new Error("a capped claim took the lock"); };
  try {
    const answer = output(context.doPost({ postData: { contents: JSON.stringify(request) } }));
    assert.deepStrictEqual(answer, { status: "error", error: "rate_limited", retryable: false }, label);
  } finally {
    context.LockService.getScriptLock = realLock;
  }
  assert.strictEqual(sheetRows(), rowsBefore, label + " appends nothing");
};
const spend = (count, overrides) => {
  for (let i = 0; i < count; i++) {
    const answer = output(context.handleClaim(participantClaim(
      Object.assign({ claimId: "spend-" + i, itemId: 995 }, overrides && overrides(i)))));
    assert.notStrictEqual(answer.error, "rate_limited", "claim " + (i + 1) + " is under the cap");
  }
};

// The last claim under the cap is accepted, and its retries still replay once the cap is reached.
resetClaimWorld();
sheets.Teams.push(["sam", "Team Two"]);
spend(context.CLAIM_CAP - 1);
const lastUnderCap = participantClaim({ claimId: "last-under-cap", itemId: 4151 });
assert.strictEqual(output(context.handleClaim(lastUnderCap)).status, "claimed");
assertRateLimited(participantClaim({ claimId: "over-cap-1", itemId: 111 }), "a new claim over the cap");
for (let retry = 2; retry <= 4; retry++) {
  const replayed = output(context.handleClaim(lastUnderCap));
  assert.strictEqual(replayed.status, "claimed", "attempt " + retry);
  assert.strictEqual(replayed.replay, true, "attempt " + retry);
}
assert.strictEqual(output(context.handleClaim(participantClaim({ claimId: "spend-0", itemId: 995 }))).replay,
  true, "a recorded rejection replays too");

// Retrying is not a way around the cap, and neither is reusing an admitted id for another item.
for (let i = 0; i < context.CLAIM_FREE_ATTEMPTS; i++) context.handleClaim(lastUnderCap);
assertRateLimited(lastUnderCap, "endless retries");
assertRateLimited(participantClaim({ claimId: "spend-1", itemId: 111 }), "an admitted id for another item");
assertRateLimited(participantClaim({ rsn: "JAKE", claimId: "over-cap-2", itemId: 111 }), "another spelling");

// One player at the cap does not stop another, and the next window starts fresh.
assert.strictEqual(output(context.handleClaim(
  participantClaim({ rsn: "Sam", claimId: "sam-1", itemId: 111 }))).status, "progress");
const contextDate = vm.runInContext("Date", context);
context.Date = class extends contextDate {
  constructor(...args) {
    super(...(args.length ? args : [contextDate.now() + context.CLAIM_CAP_WINDOW_MS]));
  }
};
try {
  assert.strictEqual(output(context.handleClaim(
    participantClaim({ claimId: "next-window", itemId: 111 }))).status, "progress");
} finally {
  context.Date = contextDate;
}

// Invented names share one allowance, however strange, and so do requests with no usable name.
resetClaimWorld();
spend(context.CLAIM_CAP, i => ({ rsn: "stranger " + i }));
assertRateLimited(participantClaim({ rsn: "one more", claimId: "stranger-x", itemId: 4151 }), "a new name");
assertRateLimited(participantClaim({ rsn: "\ud800", claimId: "stranger-y", itemId: 4151 }), "a lone surrogate");
assertRateLimited(participantClaim({ rsn: "", itemId: "x" }), "a request with no name");
assert.strictEqual(output(context.handleClaim(
  participantClaim({ claimId: "jake-still-ok", itemId: 4151 }))).status, "claimed");

// Requests that fail validation spend the allowance, because each one is audited.
resetClaimWorld();
spend(context.CLAIM_CAP, () => ({ claimId: "'bad" }));
assertRateLimited(participantClaim({ claimId: "'bad", itemId: 4151 }), "malformed claim ids");

// So does an unreadable Teams tab, which fails before the claim reaches the lock.
resetClaimWorld();
const teamsTab = sheets.Teams;
delete sheets.Teams;
const brokenTeams = () => output(context.doPost({ postData: { contents: JSON.stringify(
  participantClaim({ itemId: 4151 })) } }));
for (let i = 0; i < context.CLAIM_CAP; i++) assert.notStrictEqual(brokenTeams().error, "rate_limited");
assertRateLimited(participantClaim({ itemId: 4151 }), "a broken Teams tab");
sheets.Teams = teamsTab;

// Nothing in the cache is a credential, and every key fits the service's limit.
clearClaimCounters();
context.handleClaim(participantClaim({
  rsn: "x".repeat(5000), claimId: "a-" + "b".repeat(62), itemId: 1e21 }));
Object.keys(scriptCache).forEach(key => {
  assert(key.length <= 250, "cache key is too long: " + key.length);
  assert(!key.includes("participant-secret"));
});

// A cache outage must not cost anyone a drop.
resetClaimWorld();
const realCache = context.CacheService.getScriptCache;
context.CacheService.getScriptCache = () => { throw new Error("cache down"); };
try {
  assert.strictEqual(output(context.handleClaim(
    participantClaim({ claimId: "no-cache", itemId: 4151 }))).status, "claimed");
} finally {
  context.CacheService.getScriptCache = realCache;
}
assert.strictEqual(lockDepth, 0);

// ---------------------------------------------------------------------------
// Organizer tools: validateEvent (#47) and startNewEvent (#40).
//
// These read and write whole tabs, so they run against a small in-memory workbook in their own
// vm context rather than the row-array stubs above.
// ---------------------------------------------------------------------------

function columnNumber(letters) {
  return letters.split("").reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);
}

function organizerWorld(tabs) {
  const events = [];
  const logs = [];
  const alerts = [];
  const world = {
    events, logs, alerts, tabs: new Map(), maxRows: 1000, held: false, uuid: 0,
    answer: { button: "OK", text: "NEW EVENT" }, prompts: 0, onSleep() {}, failOn: {},
    menu: [], pages: [], choice: "YES", onAlert() {}
  };

  function makeSheet(name, rows) {
    const cells = rows.map(row => row.slice());
    const formulas = {};
    // Columns formatted as plain text. Elsewhere Sheets turns digits into numbers.
    const textColumns = new Set();
    let maxRows = world.maxRows;
    const lastRow = () => {
      for (let r = cells.length; r > 0; r--) {
        if ((cells[r - 1] || []).some(cell => cell !== "" && cell != null)) return r;
      }
      return 0;
    };
    const lastColumn = () => cells.reduce((widest, row) => Math.max(widest, row.length), 0);
    const read = (r, c) => {
      const cell = cells[r - 1] && cells[r - 1][c - 1];
      return cell == null ? "" : sheetCellValue(cell);
    };
    const write = (r, c, value) => {
      if (r > maxRows) throw new Error("range is outside the sheet");
      while (cells.length < r) cells.push([]);
      while (cells[r - 1].length < c) cells[r - 1].push("");
      cells[r - 1][c - 1] = value;
    };
    const sh = {
      cells, formulas, textColumns,
      getName: () => name,
      setName(next) {
        if (world.failOn.setName && next.startsWith(world.failOn.setName)) {
          throw new Error("rename failed");
        }
        world.tabs.delete(name);
        name = next;
        world.tabs.set(name, sh);
        return sh;
      },
      copyTo() {
        events.push("copy " + name);
        const copied = cells.map(row => row.slice());
        if (world.failOn.truncateCopy === name) copied.pop();
        const copy = makeSheet("Copy of " + name, copied);
        Object.assign(copy.formulas, formulas);
        world.tabs.set("Copy of " + name, copy);
        return copy;
      },
      getLastRow: lastRow,
      getLastColumn: lastColumn,
      getMaxRows: () => maxRows,
      insertRowsAfter(_, count) { maxRows += count; },
      insertRowAfter(r) {
        maxRows++;
        cells.splice(r, 0, []);
      },
      deleteRow(r) {
        assert.strictEqual(world.held, true, "rows are only removed under the script lock");
        if (world.failOn.deleteRow === r) throw new Error("delete failed");
        cells.splice(r - 1, 1);
      },
      getMaxColumns: () => 100,
      appendRow(row) {
        const at = lastRow() + 1;
        row.forEach((cell, index) => write(at, index + 1, cell));
      },
      getDataRange: () => sh.getRange(1, 1, Math.max(lastRow(), 1), Math.max(lastColumn(), 1)),
      getRange(a, b, height, width) {
        let row = a, column = b;
        height = height || 1;
        width = width || 1;
        if (typeof a === "string") {
          const ref = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(a);
          row = Number(ref[2]);
          column = columnNumber(ref[1]);
          if (ref[3]) {
            height = Number(ref[4]) - row + 1;
            width = columnNumber(ref[3]) - column + 1;
          }
        }
        const grid = pick => Array.from({ length: height }, (_, r) =>
          Array.from({ length: width }, (_, c) => pick(row + r, column + c)));
        const range = {
          getValues: () => grid(read),
          getValue: () => read(row, column),
          getFormulas: () => grid((r, c) => formulas[r + "," + c] || ""),
          getDisplayValues: () => grid((r, c) => String(read(r, c))),
          setFormula(formula) {
            formulas[row + "," + column] = formula;
            return range;
          },
          setValue(value) {
            events.push("set " + name + " " + read(row, 1));
            write(row, column, value);
            return range;
          },
          setValues(values) {
            events.push("write " + name);
            values.forEach((line, r) => line.forEach((cell, c) => {
              const typed = !textColumns.has(column + c) && /^\d+$/.test(cell) ? Number(cell) : cell;
              delete formulas[(row + r) + "," + (column + c)];
              write(row + r, column + c, typed);
            }));
            if (world.failOn.write === name) throw new Error("write failed");
            return range;
          },
          setNumberFormat(format) {
            for (let c = column; c < column + width; c++) {
              if (format === "@") textColumns.add(c);
            }
            return range;
          },
          copyTo(target) {
            if (world.failOn.restore) throw new Error("restore failed");
            grid((r, c) => target.paste(r - row, c - column, cells[r - 1] && cells[r - 1][c - 1],
              formulas[r + "," + c]));
          },
          paste(r, c, cell, formula) {
            write(row + r, column + c, cell == null ? "" : cell);
            delete formulas[(row + r) + "," + (column + c)];
            if (formula) formulas[(row + r) + "," + (column + c)] = formula;
          },
          clearContent() {
            if (world.failOn.clear === name) throw new Error("clear failed");
            events.push("clear " + name);
            grid((r, c) => {
              if (cells[r - 1] && c <= cells[r - 1].length) cells[r - 1][c - 1] = "";
              delete formulas[r + "," + c];
            });
            return range;
          }
        };
        ["setBackground", "setFontWeight", "setFontColor", "setFontSize"]
          .forEach(method => { range[method] = () => range; });
        return range;
      }
    };
    ["setColumnWidth", "setColumnWidths", "setFrozenColumns", "setTabColor", "insertColumnsAfter",
      "setConditionalFormatRules"].forEach(method => { sh[method] = () => {}; });
    return sh;
  }

  Object.keys(tabs).forEach(name => world.tabs.set(name, makeSheet(name, tabs[name])));
  const spreadsheet = {
    getSheetByName: name => world.tabs.get(name) || null,
    insertSheet(name) {
      const sh = makeSheet(name, []);
      world.tabs.set(name, sh);
      return sh;
    },
    deleteSheet(sh) { world.tabs.delete(sh.getName()); },
    getSpreadsheetTimeZone: () => "America/New_York"
  };
  const rule = new Proxy({}, { get: (_, key) => key === "build" ? () => ({}) : () => rule });
  const ui = {
    Button: { OK: "OK", CANCEL: "CANCEL", YES: "YES", NO: "NO", CLOSE: "CLOSE" },
    ButtonSet: { OK_CANCEL: "OK_CANCEL", YES_NO: "YES_NO" },
    createMenu(name) {
      const menu = {
        addItem(label, handler) {
          world.menu.push([name, label, handler]);
          return menu;
        },
        addToUi() {}
      };
      return menu;
    },
    showModalDialog(page) { world.pages.push(page.html); },
    showSidebar(page) { world.pages.push(page.html); },
    alert(...args) {
      assert.strictEqual(world.held, false, "a dialog drops the script lock");
      alerts.push(args.length > 1 ? args[1] : args[0]);
      world.onAlert();
      return world.choice;
    },
    prompt() {
      assert.strictEqual(world.held, false, "a dialog drops the script lock");
      world.prompts++;
      return {
        getSelectedButton: () => world.answer.button,
        getResponseText: () => world.answer.text
      };
    }
  };
  const log = (...args) => logs.push(args.join(" "));
  world.context = vm.createContext({
    console: { log, warn: log, error: log },
    ContentService: context.ContentService,
    CacheService: context.CacheService,
    SpreadsheetApp: {
      getActiveSpreadsheet: () => spreadsheet,
      getUi: () => ui,
      flush() {},
      newConditionalFormatRule: () => rule
    },
    HtmlService: {
      createHtmlOutput(html) {
        const page = { html, setWidth: () => page, setHeight: () => page, setTitle: () => page };
        return page;
      }
    },
    LockService: {
      getScriptLock: () => ({
        tryLock() {
          if (world.lockBusy) return false;
          world.held = true;
          return true;
        },
        hasLock: () => world.held,
        releaseLock() { world.held = false; }
      })
    },
    Utilities: {
      getUuid: () => "00000000-0000-4000-8000-" + String(++world.uuid).padStart(12, "0"),
      parseDate: context.Utilities.parseDate,
      formatDate(date, zone, format) {
        assert.strictEqual(zone, "America/New_York", "times are written in the sheet's zone");
        // Winter dates, when that zone is UTC-05:00.
        return format.endsWith(" z") ?
          new Date(date.getTime() - 5 * 60 * 60 * 1000).toISOString().slice(0, 16)
            .replace("T", " ") + " EST" : "2026-01-20 12.00.00";
      },
      sleep(ms) {
        events.push("sleep");
        world.sleep = { ms, held: world.held };
        world.onSleep();
      }
    }
  });
  vm.runInContext(code, world.context);
  world.context.setupLeaderboard(
    world.tabs.get("Leaderboard") || spreadsheet.insertSheet("Leaderboard"));
  events.length = 0;
  world.rows = name => world.tabs.get(name).getDataRange().getValues();
  world.config = key => world.rows("Config").filter(row => row[0] === key).map(row => row[1]);
  world.names = () => Array.from(world.tabs.keys()).sort();
  world.snapshot = () => JSON.stringify(Array.from(world.tabs.keys()).sort()
    .filter(name => name !== "Validation").map(name => [name, world.rows(name)]));
  return world;
}

const PLAYER_TOKEN = "player-secret-0123456789";
const ADMIN_TOKEN = "admin-secret-0123456789";
const EVENT_ID = "event-one-0123";
const claimedOn = new Date("2026-01-10T15:00:00Z");

function eventTabs() {
  return {
    Items: [
      sheets.Items[0].slice(),
      ["whip", "Whip", 4151, "Abyssal whip", 3, 1, ""],
      ["dye", "Any two dyes", 26807, "Green dye", 5, 2, ""],
      ["dye", "Any two dyes", 26809, "Blue dye", 5, 2, ""],
      ["dye", "Any two dyes", 26811, "Red dye", 5, 2, ""]
    ],
    Teams: [["rsn", "team"], ["Jake", "Team One"], ["Sam", "Team One"], ["Alex", "Team Two"]],
    Claims: [
      Array.from(context.SHEET_HEADERS.Claims),
      ["Team One", "whip", "Whip", 4151, "Abyssal whip", "Jake", claimedOn, "claim-a", "'=x", 1, true],
      ["Team One", "dye", "Any two dyes", 26807, "Green dye", "Sam", claimedOn, "claim-b", "", 1, false]
    ],
    Audit: [sheets.Audit[0].slice(), [claimedOn, "jake", 4151, "claimed", "", "{}", "whip"]],
    Attempts: [
      sheets.Attempts[0].slice(),
      ["claim-c", "jake", "Team One", 4151, "duplicate", "whip", "Whip", "Abyssal whip", true, claimedOn]
    ],
    Config: [
      ["key", "value"], ["token", PLAYER_TOKEN], ["admin_token", ADMIN_TOKEN],
      ["event_start", "2026-01-10 10:00"], ["event_end", "2999-01-10 10:00"],
      ["event_id", EVENT_ID]
    ]
  };
}

function worldWith(change) {
  const tabs = eventTabs();
  if (change) change(tabs);
  return organizerWorld(tabs);
}

function findingsFor(change) {
  const world = worldWith(change);
  return Array.from(world.context.collectEventFindings(new Date()));
}

const healthy = worldWith();
const healthyBefore = healthy.snapshot();
healthy.context.validateEvent();
assert.strictEqual(healthy.rows("Validation")[1][0], "READY: no problems found");
assert(healthy.alerts[0].startsWith("READY: no problems found"));
assert.strictEqual(healthy.snapshot(), healthyBefore, "validation changes no event tab");

// Every category, each located. "row" is the row an organizer has to open.
[
  ["missing tab", t => delete t.Teams, "ERROR", "Teams", "", ""],
  ["missing optional tab", t => delete t.Attempts, "WARNING", "Attempts", "", ""],
  ["missing column", t => { t.Items[0][5] = ""; }, "ERROR", "Items", 1, "required_count"],
  ["retired column left among the live ones",
    t => t.Claims.forEach(row => row.splice(9, 0, "")), "ERROR", "Claims", 1, "progress_after"],
  ["reordered Teams", t => t.Teams.forEach(row => row.reverse()), "WARNING", "Teams", 1, "rsn"],
  ["blank tile_id", t => { t.Items[1][0] = ""; t.Claims.splice(1, 1); },
    "ERROR", "Items", 2, "tile_id"],
  ["blank tile_name", t => { t.Items[1][1] = ""; }, "ERROR", "Items", 2, "tile_name"],
  ["blank item_name", t => { t.Items[1][3] = ""; }, "ERROR", "Items", 2, "item_name"],
  ["malformed item id", t => { t.Items[4][2] = "26811x"; }, "ERROR", "Items", 5, "item_id"],
  ["duplicate item id", t => t.Items.push(["w2", "W2", 4151, "Whip", 1, 1, ""]),
    "ERROR", "Items", 6, "item_id"],
  ["bad points", t => { t.Items[1][4] = "three"; }, "ERROR", "Items", 2, "points"],
  ["negative points", t => { t.Items[1][4] = -1; }, "WARNING", "Items", 2, "points"],
  ["bad threshold", t => { t.Items[1][5] = 0; }, "ERROR", "Items", 2, "required_count"],
  ["inconsistent name", t => { t.Items[4][1] = "Dyes"; }, "ERROR", "Items", 5, "tile_name"],
  ["inconsistent points", t => { t.Items[4][4] = 6; }, "ERROR", "Items", 5, "points"],
  ["inconsistent threshold", t => { t.Items[4][5] = 3; }, "ERROR", "Items", 5, "required_count"],
  ["unreachable threshold", t => { t.Items[1][5] = 2; }, "ERROR", "Items", 2, "required_count"],
  ["empty board", t => { t.Items.splice(1); t.Claims.splice(1); }, "ERROR", "Items", "", ""],
  ["duplicate player", t => t.Teams.push(["JAKE_", "Team One"]), "ERROR", "Teams", 5, "rsn"],
  ["player without team", t => t.Teams.push(["Pat", ""]), "ERROR", "Teams", 5, "team"],
  ["team without player", t => t.Teams.push(["", "Team One"]), "ERROR", "Teams", 5, "rsn"],
  ["team variant by case", t => t.Teams.push(["Pat", "team one"]), "WARNING", "Teams", 5, "team"],
  ["team variant by whitespace", t => t.Teams.push(["Pat", "Team One "]),
    "WARNING", "Teams", 5, "team"],
  ["claim for unknown tile", t => { t.Claims[1][1] = "gone"; }, "ERROR", "Claims", 2, "tile_id"],
  ["claim for unlisted item", t => { t.Claims[1][3] = 995; }, "ERROR", "Claims", 2, "item_id"],
  ["claim for unknown team", t => { t.Claims[1][0] = "Team Zero"; },
    "WARNING", "Claims", 2, "team"],
  ["duplicate contribution", t => t.Claims.push(t.Claims[1].slice(0, 7).concat("d", "", 1, true)),
    "ERROR", "Claims", 4, "item_id"],
  ["duplicate claim id", t => { t.Claims[2][7] = "claim-a"; }, "ERROR", "Claims", 3, "claim_id"],
  ["incomplete claim", t => { t.Claims[2][0] = ""; }, "WARNING", "Claims", 3, ""],
  ["bad claim date", t => { t.Claims[1][6] = "tuesday"; }, "ERROR", "Claims", 2, "claimed_at"],
  ["missing token", t => { t.Config[1][1] = ""; }, "ERROR", "Config", 2, "token"],
  ["missing admin token", t => t.Config.splice(2, 1), "ERROR", "Config", "", "admin_token"],
  ["padded token", t => { t.Config[1][1] += " "; }, "ERROR", "Config", 2, "token"],
  ["numeric token", t => { t.Config[2][1] = 1234567890123456; },
    "ERROR", "Config", 3, "admin_token"],
  ["short token", t => { t.Config[1][1] = "bingo"; }, "WARNING", "Config", 2, "token"],
  ["shared token", t => { t.Config[2][1] = PLAYER_TOKEN; }, "ERROR", "Config", 3, "admin_token"],
  ["duplicate key", t => t.Config.push(["token", "another-secret-0123456789"]),
    "WARNING", "Config", 7, "token"],
  ["unreadable start", t => { t.Config[3][1] = "01/10/2026"; },
    "ERROR", "Config", 4, "event_start"],
  ["reversed window", t => { t.Config[4][1] = "2026-01-09 10:00"; },
    "ERROR", "Config", 5, "event_end"],
  ["finished event", t => { t.Config[4][1] = "2026-01-11 10:00"; },
    "WARNING", "Config", 5, "event_end"],
  ["retired webhook", t => t.Config.push(["discord_webhook", "https://discord.invalid/hook"]),
    "WARNING", "Config", 7, "discord_webhook"],
  ["missing event id", t => t.Config.pop(), "WARNING", "Config", "", "event_id"],
  ["blank event id", t => { t.Config[5][1] = ""; }, "WARNING", "Config", 6, "event_id"],
  ["malformed event id", t => { t.Config[5][1] = "event one!"; }, "ERROR", "Config", 6, "event_id"],
  ["admin token as event id", t => { t.Config[5][1] = ADMIN_TOKEN; },
    "ERROR", "Config", 6, "event_id"],
  ["token in the event name", t => t.Config.push(["event_name", "Join with " + PLAYER_TOKEN]),
    "ERROR", "Config", 7, "event_name"],
  ["oversized event name", t => t.Config.push(["event_name", "x".repeat(61)]),
    "WARNING", "Config", 7, "event_name"],
  ["event name read as a date", t => t.Config.push(["event_name", claimedOn]),
    "WARNING", "Config", 7, "event_name"],
  ["admin token as the code", t => t.Config.push(["verification_code", ADMIN_TOKEN]),
    "ERROR", "Config", 7, "verification_code"],
  ["oversized code", t => t.Config.push(["verification_code", "x".repeat(25)]),
    "WARNING", "Config", 7, "verification_code"],
  ["code read as a date", t => t.Config.push(["verification_code", claimedOn]),
    "WARNING", "Config", 7, "verification_code"],
  ["unreadable late window", t => t.Config.push(["late_claim_hours", "a day"]),
    "ERROR", "Config", 7, "late_claim_hours"],
  ["oversized late window", t => t.Config.push(["late_claim_hours", 169]),
    "ERROR", "Config", 7, "late_claim_hours"],
  ["no late column", t => t.Claims[0].pop(), "WARNING", "Claims", 1, "late_drop_at"],
  ["late claim to review", t => t.Claims[1].push(claimedOn),
    "WARNING", "Claims", 2, "late_drop_at"],
  ["retired announce flag", t => t.Config.push(["announce_from_backend", true]),
    "WARNING", "Config", 7, "announce_from_backend"]
].forEach(([label, change, severity, sheetName, row, field]) => {
  const found = findingsFor(change);
  assert.deepStrictEqual(
    found.map(f => [f.severity, f.sheet, f.row, f.field]),
    [[severity, sheetName, row, field]],
    label + ": " + JSON.stringify(found)
  );
  assert(found[0].problem && found[0].fix, label + " says what is wrong and how to fix it");
});

// A blank points or required_count is a documented default, not a mistake.
assert.strictEqual(findingsFor(t => { t.Items[1][4] = ""; t.Items[1][5] = ""; }).length, 0);

// One run reports problems across every tab, and none of the secrets on them.
const broken = worldWith(t => {
  t.Items[1][4] = "three";
  t.Teams.push(["Pat", ""]);
  t.Claims[1][3] = 995;
  t.Claims[2][7] = "claim-a";
  t.Config[1][1] = PLAYER_TOKEN + " ";
  t.Config[3][1] = "not a date " + ADMIN_TOKEN;
  t.Config.push(["discord_webhook", "https://discord.invalid/hook"]);
});
broken.context.validateEvent();
const brokenReport = broken.rows("Validation");
assert.strictEqual(brokenReport[1][0], "NOT READY: 6 error(s), 1 warning(s)");
assert.deepStrictEqual(Array.from(new Set(brokenReport.slice(4).map(row => row[1]))),
  ["Items", "Teams", "Claims", "Config"]);
[PLAYER_TOKEN, ADMIN_TOKEN, "discord.invalid", "claim-a"].forEach(secret => {
  assert(!JSON.stringify([brokenReport, broken.alerts, broken.logs]).includes(secret),
    "the report must not repeat " + secret);
});

// A shorter report leaves nothing behind from a longer one.
broken.tabs.get("Items").cells[1][4] = 3;
broken.context.validateEvent();
assert.strictEqual(broken.rows("Validation").length, brokenReport.length - 1);

// More findings than the tab has rows still fit.
const crowded = worldWith(t => {
  for (let i = 0; i < 1100; i++) t.Teams.push(["Player " + i, ""]);
});
crowded.context.validateEvent();
assert.strictEqual(crowded.rows("Validation").length, 1104);

// An organizer's own Validation tab is not ours to overwrite.
const taken = worldWith(t => { t.Validation = [["my notes"]]; });
assert.throws(() => taken.context.validateEvent(), /holds something else/);
assert.deepStrictEqual(taken.rows("Validation"), [["my notes"]]);

// If the request path rejects something the report has no check for, it is still not ready.
const drifted = worldWith();
drifted.context.readTiles = () => { throw new Error("a newer rule"); };
const driftedFindings = drifted.context.collectEventFindings(new Date());
assert(driftedFindings.some(f => f.severity === "ERROR" && f.problem.includes("a newer rule")));

// Leaderboard readiness.
const derived = worldWith();
assert.deepStrictEqual(
  Array.from(derived.context.LEADERBOARD_FORMULA_CELLS).sort(),
  Object.keys(leaderboardFormulas).sort(),
  "every formula setupLeaderboard writes is checked"
);
delete derived.tabs.get("Leaderboard").formulas["5,2"];
derived.tabs.get("Leaderboard").cells[25] = ["#REF!"];
assert.deepStrictEqual(
  Array.from(derived.context.collectEventFindings(new Date())).map(f => f.field), ["B5", "A26"]);
derived.tabs.delete("Leaderboard");
assert.strictEqual(derived.context.collectEventFindings(new Date())[0].sheet, "Leaderboard");
assert(findingsFor(t => {
  for (let i = 0; i < 20; i++) t.Teams.push(["Player " + i, "Squad " + i]);
})[0].problem.includes("room for 20 teams"));

// Starting a new event: history is archived, the live tabs are emptied, both tokens change.
const history = ["Claims", "Attempts", "Audit"];
const fresh = worldWith(t => t.Config.push(["token", "stale-duplicate-token-123"]));
const historyBefore = history.map(name => fresh.rows(name));
const itemsAndTeams = JSON.stringify([fresh.rows("Items"), fresh.rows("Teams")]);
fresh.onSleep = () => {
  assert.strictEqual(fresh.rows("Claims").length, 3, "nothing is cleared before the wait");
  assert(!fresh.config("token").includes(PLAYER_TOKEN), "the old token is dead before the wait");
};
fresh.context.startNewEvent();
history.forEach((name, index) => {
  assert.deepStrictEqual(fresh.rows(name + " 2026-01-20 12.00.00"), historyBefore[index]);
  assert.strictEqual(fresh.tabs.get(name).getLastRow(), 1, name + " keeps only its header");
  assert.deepStrictEqual(fresh.rows(name)[0], historyBefore[index][0]);
});
assert.strictEqual(JSON.stringify([fresh.rows("Items"), fresh.rows("Teams")]), itemsAndTeams);
assert.strictEqual(fresh.sleep.held, true, "the lock is held through the wait");
assert(fresh.sleep.ms > fresh.context.LOCK_TIMEOUT_MS,
  "a claim that checked the old token must give up on the lock before the reset releases it");
assert.strictEqual(fresh.held, false, "the lock is released");
assert.notStrictEqual(fresh.config("event_id")[0], EVENT_ID, "a new event has a new id");
assert(!fresh.config("token").concat(fresh.config("admin_token"))
  .includes(fresh.config("event_id")[0]), "the event id is not a credential");
assert.deepStrictEqual(fresh.config("event_name"), [""], "the old name is not carried over");
assert.deepStrictEqual(fresh.config("verification_code"), [""], "nor is the old code");
const newTokens = fresh.config("token").concat(fresh.config("admin_token"));
assert.strictEqual(newTokens.length, 3);
assert.strictEqual(newTokens[0], newTokens[1], "a duplicate row cannot keep an old token");
assert.notStrictEqual(newTokens[0], newTokens[2], "players do not receive the admin token");
assert.notStrictEqual(newTokens[2], ADMIN_TOKEN, "the old admin token stops working");
[PLAYER_TOKEN, ADMIN_TOKEN, "stale-duplicate-token-123"].concat(newTokens).forEach(token => {
  assert(!JSON.stringify([fresh.logs, fresh.alerts]).includes(token), "tokens are never shown");
});
assert.deepStrictEqual([fresh.config("event_start"), fresh.config("event_end")], [[""], [""]]);
Object.keys(leaderboardFormulas).forEach(cell => {
  assert.strictEqual(fresh.tabs.get("Leaderboard").getRange(cell).getFormulas()[0][0],
    leaderboardFormulas[cell], cell + " is refreshed");
});

// The emptied sheet takes a claim with the new token, on row 2, and refuses the old one.
const claimWith = token => output(fresh.context.handleClaim({
  token, rsn: "Jake", itemId: 4151, itemName: "Abyssal whip", claimId: "claim-a"
}));
assert.strictEqual(claimWith(PLAYER_TOKEN).error, "bad_token");
const firstClaim = claimWith(newTokens[0]);
assert.strictEqual(firstClaim.status, "claimed");
assert(!firstClaim.replay, "an old claim id does not replay into the new event");
assert.strictEqual(fresh.rows("Claims").length, 2);

// Even with the new token, a claim held over from the old event is refused.
const carriedOver = output(fresh.context.handleClaim({
  token: newTokens[0], rsn: "Sam", itemId: 26807, claimId: "claim-old", eventId: EVENT_ID
}));
assert.deepStrictEqual(carriedOver, { status: "error", error: "event_changed", retryable: false });
assert.strictEqual(fresh.rows("Claims").length, 2, "an old event's claim adds no row");
assert.strictEqual(output(fresh.context.handleClaim({
  token: newTokens[0], rsn: "Sam", itemId: 26807, claimId: "claim-new",
  eventId: fresh.config("event_id")[0]
})).status, "progress");

// Running it on an already empty sheet makes no archive tabs.
const twice = worldWith(t => history.forEach(name => t[name].splice(1)));
const twiceNames = twice.names();
twice.context.startNewEvent();
assert.deepStrictEqual(twice.names(), twiceNames);
assert(twice.alerts[0].includes("no history to archive"));

function assertUntouched(label, prepare, change) {
  const world = worldWith(change);
  prepare(world);
  const before = world.snapshot();
  let failure = null;
  try {
    world.context.startNewEvent();
  } catch (err) {
    failure = err;
  }
  assert.strictEqual(world.snapshot(), before, label + " leaves the event exactly as it was");
  assert.strictEqual(world.held, false, label + " releases the lock");
  return { world, failure };
}

[
  ["cancelling", { button: "CANCEL", text: "NEW EVENT" }],
  ["the wrong phrase", { button: "OK", text: "yes" }]
].forEach(([label, answer]) => {
  const { world, failure } = assertUntouched(label, w => { w.answer = answer; });
  assert.strictEqual(failure, null);
  assert.deepStrictEqual(world.alerts, ["Nothing was changed."]);
});
assert(/script lock/.test(
  assertUntouched("a busy lock", w => { w.lockBusy = true; }).failure.message));
assert(/Nothing was changed.*progress_after/.test(assertUntouched("a damaged schema", () => {},
  t => t.Claims.forEach(row => row.splice(9, 0, ""))).failure.message));
assert(/Archiving failed/.test(assertUntouched("a failed rename",
  w => { w.failOn.setName = "Audit"; }).failure.message));
assert(/does not match/.test(assertUntouched("an incomplete copy",
  w => { w.failOn.truncateCopy = "Attempts"; }).failure.message));

// A hand edit during the wait is not in the archive, so it must stop the clear.
const edited = worldWith();
edited.onSleep = () => { edited.tabs.get("Claims").cells[1][5] = "Sam"; };
assert.throws(() => edited.context.startNewEvent(), /did not finish.*Run startNewEvent\(\) again/);
assert.strictEqual(edited.rows("Claims").length, 3, "the edited row is kept");

// A failure after the tokens change names the archives, keeps the window, and can be rerun.
const interrupted = worldWith();
interrupted.failOn.clear = "Attempts";
assert.throws(() => interrupted.context.startNewEvent(), /history is safe in: Claims 2026/);
assert.strictEqual(interrupted.held, false);
assert.deepStrictEqual(interrupted.config("event_end"), ["2999-01-10 10:00"]);
assert(!interrupted.config("token").includes(PLAYER_TOKEN));

// ---------------------------------------------------------------------------
// Event identity and version negotiation (#51).
// ---------------------------------------------------------------------------

const boardOf = (world, request) => output(world.context.handleBoard(
  Object.assign({ token: PLAYER_TOKEN, rsn: "Jake" }, request)));
const claimTo = (world, request) => output(world.context.handleClaim(
  Object.assign({ token: PLAYER_TOKEN, rsn: "Alex", itemId: 4151, claimId: "claim-n" }, request)));

const named = worldWith(t => t.Config.push(["event_name", "  Winter\n Bingo "]));
const namedBoard = boardOf(named, { apiVersion: 3 });
assert.strictEqual(namedBoard.eventId, EVENT_ID);
assert.strictEqual(namedBoard.eventName, "Winter Bingo");
assert.strictEqual(namedBoard.apiVersion, named.context.API_VERSION);
assert.strictEqual(namedBoard.minClientApiVersion, named.context.MIN_CLIENT_API_VERSION);
assert.strictEqual(boardOf(named).eventId, EVENT_ID, "the id is stable, and old clients still load");

// A credential pasted into a row players are shown is withheld.
const leaky = worldWith(t => {
  t.Config[5][1] = ADMIN_TOKEN;
  t.Config.push(["event_name", "admin is " + ADMIN_TOKEN]);
});
const leakyBoard = boardOf(leaky);
assert.strictEqual(leakyBoard.eventId, null);
assert.strictEqual(leakyBoard.eventName, "");
assert(!JSON.stringify(leakyBoard).includes(ADMIN_TOKEN));

// An unusable id cannot confirm a claim that names one, but a legacy client still claims.
assert.strictEqual(claimTo(leaky, { eventId: EVENT_ID }).error, "event_changed");
assert.strictEqual(claimTo(leaky).status, "claimed");

// The mismatch is audited, adds no claim, and is not recorded as the claim id's answer.
const mismatched = worldWith();
assert.strictEqual(claimTo(mismatched, { eventId: "event-two-0123" }).error, "event_changed");
assert.strictEqual(mismatched.rows("Claims").length, 3);
assert.strictEqual(mismatched.rows("Attempts").length, 2);
assert.strictEqual(mismatched.rows("Audit")[2][3], "event_changed");
assert.strictEqual(claimTo(mismatched, { eventId: EVENT_ID }).status, "claimed");
assert.strictEqual(claimTo(mismatched, { eventId: EVENT_ID }).replay, true);

// Raising the minimum turns older clients away by name, on both requests and after the token.
const strict = worldWith();
strict.context.MIN_CLIENT_API_VERSION = 3;
[boardOf(strict), claimTo(strict), claimTo(strict, { apiVersion: 2 })].forEach(answer => {
  assert.strictEqual(answer.error, "client_outdated");
  assert.strictEqual(answer.minClientApiVersion, 3);
});
assert.strictEqual(boardOf(strict, { token: "wrong" }).error, "bad_token");
assert.strictEqual(boardOf(strict, { apiVersion: 3 }).status, "ok");
assert.strictEqual(strict.rows("Claims").length, 3);

// The setup and upgrade helpers fill in what is missing and nothing else.
["setupSheet", "upgradeGroupedTiles"].forEach(helper => {
  const old = worldWith(t => {
    t.Config.pop();
    t.Claims[0].pop();
  });
  // The workbook stub has no whole-column ranges, which only the formatting steps use.
  const items = old.tabs.get("Items"), claims = old.tabs.get("Claims");
  [items, claims].forEach(sh => {
    const real = sh.getRange;
    sh.getRange = (a, ...rest) => /^[A-Z]:[A-Z]$/.test(a) ?
      { setNumberFormat() {} } : real(a, ...rest);
  });
  old.context[helper]();
  const generated = old.config("event_id")[0];
  assert(old.context.EVENT_ID_PATTERN.test(generated), helper + " generates an id");
  assert.strictEqual(old.config("token")[0], PLAYER_TOKEN, helper + " leaves the token alone");
  assert.deepStrictEqual(old.config("late_claim_hours"), [1]);
  assert.strictEqual(old.rows("Claims")[0][11], "late_drop_at", helper + " adds the late column");
  assert.strictEqual(old.held, false);
  old.context[helper]();
  assert.deepStrictEqual(old.config("event_id"), [generated], helper + " keeps an existing id");
});

// The verification code (#50) comes from Config, bounded, and is never a credential.
const codeFor = value => boardOf(worldWith(t => {
  if (value !== undefined) t.Config.push(["verification_code", value]);
})).verificationCode;
[
  ["SUMMER26", "SUMMER26"], ["  Red \n Fox ", "Red Fox"], [2026, "2026"], ["", ""],
  [undefined, ""], ["x".repeat(500), "x".repeat(24)], [claimedOn, ""],
  [PLAYER_TOKEN, ""], ["code " + ADMIN_TOKEN, ""]
].forEach(([configured, sent]) => {
  assert.strictEqual(codeFor(configured), sent, "verification_code " + configured);
});
const recoded = worldWith(t => t.Config.push(["verification_code", "FIRST"]));
recoded.tabs.get("Config").cells[6][1] = "SECOND";
assert.strictEqual(boardOf(recoded).verificationCode, "SECOND", "an edit shows on the next board");
assert.strictEqual(boardOf(recoded, { token: "wrong" }).verificationCode, undefined);

// ---------------------------------------------------------------------------
// Late claims (#43): a drop from before event_end that reaches the backend after it.
// ---------------------------------------------------------------------------

const HOUR = 60 * 60 * 1000;
const windowEnd = new Date(Date.now() - HOUR / 2);
const windowStart = new Date(Date.now() - 48 * HOUR);
const endedWorld = change => worldWith(t => {
  t.Config[3][1] = windowStart;
  t.Config[4][1] = windowEnd;
  if (change) change(t);
});
const inTime = windowEnd.getTime() - 60 * 1000;
const lateClaim = overrides => Object.assign(
  { eventId: EVENT_ID, droppedAt: inTime, claimId: "late-1" }, overrides);

const ended = endedWorld();
const acceptedLate = claimTo(ended, lateClaim());
assert.strictEqual(acceptedLate.status, "claimed");
assert.strictEqual(acceptedLate.late, true, "the client is told, so it can label the post");
const lateRow = ended.rows("Claims")[3];
assert.strictEqual(lateRow[11].getTime(), inTime, "the row is marked with the reported time");
assert(lateRow[6].getTime() > windowEnd.getTime(), "claimed_at stays the time it was recorded");
const inTimeEst = ended.context.sheetTime(new Date(inTime));
assert(/^\d{4}-\d\d-\d\d \d\d:\d\d EST$/.test(inTimeEst));
assert(ended.rows("Audit")[2][4].startsWith("LATE CLAIM, drop reported at " + inTimeEst));
assert.strictEqual(acceptedLate.dropTime, inTimeEst, "the post can use the sheet's time zone");
const lateReplay = claimTo(ended, lateClaim());
assert.deepStrictEqual(
  [lateReplay.status, lateReplay.replay, lateReplay.late, lateReplay.dropTime],
  ["claimed", true, true, inTimeEst]);
assert.strictEqual(ended.rows("Claims").length, 4);
assert.strictEqual(claimTo(ended, lateClaim({ claimId: "late-2" })).late, false,
  "a duplicate is not a late claim");
assert(Array.from(ended.context.collectEventFindings(new Date())).some(f =>
  f.sheet === "Claims" && f.row === 4 && f.field === "late_drop_at"), "it is listed for review");

// The boundaries are inclusive, as the event window is.
[windowEnd.getTime(), windowStart.getTime()].forEach(droppedAt =>
  assert.strictEqual(claimTo(endedWorld(), lateClaim({ droppedAt })).status, "claimed"));

// Without a setting the period is one hour.
[[59, "claimed"], [61, "event_closed"]].forEach(([minutes, status]) => {
  const end = Date.now() - minutes * 60 * 1000;
  const world = endedWorld(t => { t.Config[4][1] = new Date(end); });
  assert.strictEqual(claimTo(world, lateClaim({ droppedAt: end - 1000 })).status, status,
    minutes + " minutes after the end");
  if (status === "event_closed") {
    assert(world.rows("Audit")[2][4].endsWith("received more than 1 hour after event_end"));
  }
});

// Everything else stays closed, says why in Audit, and keeps that answer.
[
  ["after the end", { droppedAt: windowEnd.getTime() + 1 }, /outside the event/],
  ["before the start", { droppedAt: windowStart.getTime() - 1 }, /outside the event/],
  ["in the future", { droppedAt: Date.now() + HOUR }, /outside the event/],
  ["no drop time", { droppedAt: undefined }, /no event id or drop time/],
  ["a text drop time", { droppedAt: String(inTime) }, /no event id or drop time/],
  ["no event id", { eventId: undefined }, /no event id or drop time/],
  ["past the grace period", {}, /more than 0.25 hours/, 0.25],
  ["late claims off", {}, /more than 0 hours/, 0]
].forEach(([label, overrides, reason, hours]) => {
  const world = endedWorld(t => {
    if (hours !== undefined) t.Config.push(["late_claim_hours", hours]);
  });
  assert.strictEqual(claimTo(world, lateClaim(overrides)).status, "event_closed", label);
  assert.strictEqual(world.rows("Claims").length, 3, label);
  assert(reason.test(world.rows("Audit")[2][4]), label + ": " + world.rows("Audit")[2][4]);
  // A drop that could be decided by hand leaves everything needed for that.
  if (typeof lateClaim(overrides).droppedAt === "number" && lateClaim(overrides).eventId) {
    assert(/^NOT COUNTED, drop reported at .* EST: /.test(world.rows("Audit")[2][4]), label);
    assert(world.rows("Audit")[2][5].includes("droppedAt"), label);
    assert.strictEqual(world.rows("Attempts")[2][1], "alex", label);
  }
  if (hours !== undefined) world.tabs.get("Config").cells[6][1] = 24;
  const again = claimTo(world, lateClaim(overrides));
  assert.deepStrictEqual([again.status, again.replay], ["event_closed", true], label);
});
assert.strictEqual(claimTo(endedWorld(), lateClaim({ eventId: "event-two-0123" })).error,
  "event_changed");

// Before the start nothing is late, and while the event is open the reported time is ignored.
const early = worldWith(t => { t.Config[3][1] = new Date(Date.now() + HOUR); });
assert.strictEqual(claimTo(early, lateClaim()).status, "event_closed");
const live = claimTo(worldWith(), lateClaim({ droppedAt: Date.now() + 9 * HOUR }));
assert.deepStrictEqual([live.status, live.late], ["claimed", false]);

// A sheet that cannot mark the row answers with an error the client retries, not a rejection.
const unmarked = endedWorld(t => t.Claims[0].pop());
const viaPost = request => output(unmarked.context.doPost({ postData: { contents: JSON.stringify(
  Object.assign({ token: PLAYER_TOKEN, rsn: "Alex", itemId: 4151 }, request)) } }));
assert(/run setupSheet/.test(viaPost(lateClaim()).error));
assert.strictEqual(unmarked.rows("Attempts").length, 2);
unmarked.context.ensureLateColumn(unmarked.tabs.get("Claims"));
assert.strictEqual(viaPost(lateClaim()).status, "claimed");

// The mark lands under its header even when the organizer added a column first.
const widened = endedWorld(t => {
  t.Claims[0].pop();
  t.Claims[0].push("my notes", "late_drop_at");
});
assert.strictEqual(claimTo(widened, lateClaim()).status, "claimed");
assert.deepStrictEqual(widened.rows("Claims")[3].slice(11).map(String),
  ["", String(new Date(inTime))]);

// Neither tool is reachable from the public web app.
const publicSource = code.slice(code.indexOf("function doGet"), code.indexOf("function handleBoard"));
["validateEvent", "startNewEvent", "resetEventLocked", "onOpen", "importBoard",
  "previewBoardImport", "applyBoardImport", "correctClaims", "listClaimedTiles", "listTileAudit",
  "removeClaimedItem", "reopenTile", "correctClaim"].forEach(name => {
  assert(!publicSource.includes(name), name + " must not be dispatched by doGet or doPost");
  const world = worldWith();
  const before = world.snapshot();
  world.context.doGet({ parameter: { action: name } });
  const answer = output(world.context.doPost({ postData: { contents: JSON.stringify({
    action: name, token: "wrong", admin_token: ADMIN_TOKEN
  }) } }));
  assert.strictEqual(answer.error, "bad_token");
  assert.strictEqual(world.snapshot(), before);
  assert.strictEqual(world.prompts, 0);
  assert.deepStrictEqual(world.pages, []);
});

// ---------------------------------------------------------------------------
// Organizer tools: board import (#48).
// ---------------------------------------------------------------------------

const CSV_HEADER = "tile_id,tile_name,item_id,item_name,points,required_count,notes\n";
const DYES_CSV = "dye,Any two dyes,26807,Green dye,5,2,\n" +
  "dye,Any two dyes,26809,Blue dye,5,2,\ndye,Any two dyes,26811,Red dye,5,2,\n";
const SAME_CSV = CSV_HEADER + "whip,Whip,4151,Abyssal whip,3,1,\n" + DYES_CSV;
const plain = value => JSON.parse(JSON.stringify(value));
const preview = (world, text) => plain(world.context.previewBoardImport(text));
const importErrors = text => {
  const world = worldWith();
  const before = world.snapshot();
  const errors = preview(world, text).errors;
  assert.throws(() => world.context.applyBoardImport(text, "any", true), /Nothing was changed/);
  assert.strictEqual(world.snapshot(), before, "an invalid import changes nothing");
  assert.strictEqual(world.held, false);
  return errors;
};

// Invalid input is located by line or path.
[
  ["empty", "", /^There is nothing to import/],
  ["blank lines", " \n\n", /^There is nothing to import/],
  ["header only", CSV_HEADER, /^The board has no tiles/],
  ["missing column", "tile_id,tile_name,item_id,item_name,points\n", /^line 1: .*required_count is missing/],
  ["unknown column", CSV_HEADER.replace("notes", "note"), /^line 1: Unknown column "note"/],
  ["repeated column", CSV_HEADER.replace("notes", "points"), /^line 1: .*points appears twice/],
  ["unquoted comma", CSV_HEADER + "a,Whip, or not,4151,Whip,1,1,\n", /^line 2: Expected 7 values and found 8/],
  ["open quote", CSV_HEADER + 'a,"Whip,4151,Whip,1,1,\n', /^line 2: A quoted value is never closed/],
  ["stray quote", CSV_HEADER + 'a,Wh"ip,4151,Whip,1,1,\n', /^line 2: A quote is in the wrong place/],
  ["duplicate item after a multi-line cell", CSV_HEADER +
    'a,A,1,One,1,1,"two\nlines"\n\nb,B,1,One,1,1,\n', /^line 5, item_id: .*already listed on line 2/],
  ["K larger than N", CSV_HEADER + "a,A,1,One,1,2,\n", /^line 2, required_count: .*requires 2 items but lists 1/],
  ["inconsistent tile", CSV_HEADER + "a,A,1,One,1,1,\na,A,2,Two,4,1,\n", /^line 3, points: points differs from line 2/],
  ["fractional id", CSV_HEADER + "a,A,1.5,One,1,1,\n", /^line 2, item_id/],
  ["formula", CSV_HEADER + "a,=IMPORTXML(1),1,One,1,1,\n", /^line 2, tile_name: Text cannot start/],
  ["lost apostrophe", CSV_HEADER + "'7,A,1,One,1,1,\n", /^line 2, tile_id: Text cannot start/],
  ["bad JSON", "{", /^The JSON cannot be read/],
  ["no tiles list", "[]", /^The JSON must be an object with a "tiles" list/],
  ["numeric JSON tile id", '{"tiles":[{"tile_id":7,"tile_name":"A","items":[{"item_id":1,"item_name":"One"}]}]}',
    /^tiles\[0\]\.tile_id: Put the value in quotes/],
  ["misspelled JSON name", '{"tiles":[{"tile_id":"a","tile_name":"A","required":2,"items":[{"item_id":1,"item_name":"One"}]}]}',
    /^tiles\[0\]: Unknown name "required"/],
  ["JSON tile without items", '{"tiles":[{"tile_id":"a","tile_name":"A"}]}', /^tiles\[0\]\.items/],
  ["JSON duplicate item", '{"tiles":[{"tile_id":"a","tile_name":"A","items":[{"item_id":1,"item_name":"One"},{"item_id":1,"item_name":"One"}]}]}',
    /^tiles\[0\]\.items\[1\], item_id: .*listed on tiles\[0\]\.items\[0\]/]
].forEach(([label, text, pattern]) => {
  const errors = importErrors(text);
  assert.strictEqual(errors.length, 1, label + ": " + errors.join(" | "));
  assert(pattern.test(errors[0]), label + ": " + errors[0]);
});
assert.strictEqual(importErrors(CSV_HEADER + "a,,x,One,1,1,\nb,B,2,,1,0,\n").length, 4,
  "every problem is reported at once");

// Quoting, and CSV and JSON describing the same board, parse to the same rows.
const quotedCsv = "\uFEFF" + CSV_HEADER.replace("\n", "\r\n") +
  '007,"Whip, ""tentacle"" or not",4151,Abyssal whip,,,"two\r\nlines"\r\n' +
  "1-2,Any two dyes,26807,Green dye,5,2,Any two\r\n1-2,Any two dyes,26809,Blue dye,5,2,Blue\r\n,,,,,,";
const sameJson = JSON.stringify({ tiles: [
  { tile_id: "007", tile_name: 'Whip, "tentacle" or not',
    items: [{ item_id: 4151, item_name: "Abyssal whip", notes: "two\nlines" }] },
  { tile_id: "1-2", tile_name: "Any two dyes", points: 5, required_count: 2, notes: "Any two",
    items: [{ item_id: 26807, item_name: "Green dye" },
      { item_id: 26809, item_name: "Blue dye", notes: "Blue" }] }
] });
const importedRows = [
  ["007", 'Whip, "tentacle" or not', 4151, "Abyssal whip", 1, 1, "two\nlines"],
  ["1-2", "Any two dyes", 26807, "Green dye", 5, 2, "Any two"],
  ["1-2", "Any two dyes", 26809, "Blue dye", 5, 2, "Blue"]
];
[quotedCsv, sameJson].forEach(text => {
  const world = worldWith(t => { t.Claims.splice(1); });
  const before = world.snapshot();
  const itemsBefore = world.rows("Items");
  const plan = preview(world, text);
  assert.deepStrictEqual(plan.errors, []);
  assert.strictEqual(world.snapshot(), before, "a preview changes nothing");
  assert.strictEqual(plan.changes.length, 4);
  assert(plan.changes[1].startsWith('Add "1-2" (Any two dyes), 2 of 2, points 5: Green dye (26807)'));
  assert(plan.changes[3].startsWith('Remove "dye"'));

  world.onSleep = () => {
    assert.strictEqual(world.rows("Items")[1][0], "007", "the lock outlasts the write");
  };
  world.context.applyBoardImport(text, plan.stamp, false);
  assert.deepStrictEqual(world.rows("Items").slice(1, 4), importedRows);
  assert.strictEqual(world.tabs.get("Items").getLastRow(), 4, "rows of the longer old board are gone");
  assert.deepStrictEqual(world.rows("Items backup 2026-01-20 12.00.00"), itemsBefore);
  assert.strictEqual(world.sleep.held, true);
  assert(world.sleep.ms > world.context.LOCK_TIMEOUT_MS,
    "a claim that read the old board must give up before the lock is released");
  assert.strictEqual(world.held, false);
  assert.deepStrictEqual(world.events, ["copy Items", "write Items", "sleep"],
    "one write replaces the board, so no claim can read an empty one");
  assert.strictEqual(output(world.context.handleBoard({ token: PLAYER_TOKEN, rsn: "Jake" })).total, 2);
});

// The preview says what changes, and what it does to claims that keep counting.
const adjusted = preview(worldWith(),
  CSV_HEADER + "whip,A whip,4151,Whip,4,1,new\n" +
  "dye,Any two dyes,26807,Green dye,5,1,\ndye,Any two dyes,26809,Blue dye,5,1,\n");
assert.deepStrictEqual(adjusted.conflicts, []);
assert.deepStrictEqual(adjusted.changes, [
  'Change "whip" (A whip): tile_name Whip → A whip; points 3 → 4; ' +
    "rename Abyssal whip (4151) to Whip; new notes on Whip (4151)",
  'Change "dye" (Any two dyes): required_count 2 → 1; remove Red dye (26811)'
]);
assert.deepStrictEqual(adjusted.effects, [
  'Team One, "whip" (A whip): is worth 4 points instead of 3.',
  'Team One, "dye" (Any two dyes): becomes complete at 1/1 and earns 5 points.'
]);
assert.deepStrictEqual(preview(worldWith(), SAME_CSV).changes, []);
assert.deepStrictEqual(
  preview(worldWith(), CSV_HEADER + DYES_CSV + "whip,Whip,4151,Abyssal whip,3,1,\n").changes,
  ["Only the order or layout of the rows changes."]);
// An Items tab that is broken now can still be replaced.
assert.strictEqual(
  preview(worldWith(t => { t.Items[1][4] = "three"; }), SAME_CSV).changes.length, 1);

// Claims the new board has no place for are named first and need their own confirmation.
const conflicted = worldWith();
const conflictPlan = preview(conflicted, CSV_HEADER + DYES_CSV);
assert.strictEqual(conflictPlan.conflicts.length, 1);
assert(/^Claims row 2: tile_id "whip" is not in Items/.test(conflictPlan.conflicts[0]));
const conflictBefore = conflicted.snapshot();
assert.throws(() => conflicted.context.applyBoardImport(CSV_HEADER + DYES_CSV, conflictPlan.stamp),
  /Confirm the conflicts/);
assert.strictEqual(conflicted.snapshot(), conflictBefore);
conflicted.context.applyBoardImport(CSV_HEADER + DYES_CSV, conflictPlan.stamp, true);
assert.strictEqual(conflicted.rows("Claims").length, 3, "an import never removes claims");

// Anything that leaves the organizer confirming a stale or failed import changes nothing.
const NEW_CSV = CSV_HEADER + "whip,Whip,4151,Abyssal whip,9,1,\n" + DYES_CSV +
  "bcp,Chestplate,11832,Bandos chestplate,1,1,\n";
[
  ["no preview", w => { w.useStamp = ""; }, /preview the import again/],
  ["a hand edit after the preview", w => { w.tabs.get("Items").cells[1][6] = "edited"; },
    /preview the import again/],
  ["a claim after the preview that changes the effect",
    w => w.tabs.get("Claims").appendRow(["Team Two", "whip", "Whip", 4151, "Abyssal whip", "Alex",
      claimedOn, "claim-z", "", 1, true]), /preview the import again/],
  ["a busy lock", w => { w.lockBusy = true; }, /busy recording a claim/],
  ["an incomplete backup", w => { w.failOn.truncateCopy = "Items"; }, /backup failed.*does not match/],
  ["a failed backup rename", w => { w.failOn.setName = "Items"; }, /backup failed.*rename failed/]
].forEach(([label, prepare, pattern]) => {
  const world = worldWith();
  world.useStamp = preview(world, NEW_CSV).stamp;
  prepare(world);
  const before = world.snapshot();
  assert.throws(() => world.context.applyBoardImport(NEW_CSV, world.useStamp, true), pattern, label);
  assert.strictEqual(world.snapshot(), before, label + " leaves the sheet as it was");
  assert.strictEqual(world.held, false, label + " releases the lock");
});

// A write that fails partway, or is stored differently, is rolled back with its formulas.
[
  ["a failed write", w => { w.failOn.write = "Items"; }, /previous board was restored. write failed/],
  ["a changed value", w => {
    w.context.readTiles = () => { throw new Error("unreadable"); };
  }, /previous board was restored. unreadable/]
].forEach(([label, prepare, pattern]) => {
  const world = worldWith();
  world.tabs.get("Items").formulas["2,4"] = "=A2";
  const stamp = preview(world, NEW_CSV).stamp;
  const before = world.rows("Items");
  prepare(world);
  assert.throws(() => world.context.applyBoardImport(NEW_CSV, stamp, false), pattern, label);
  assert.deepStrictEqual(world.rows("Items").slice(0, before.length), before);
  assert.strictEqual(world.tabs.get("Items").getLastRow(), before.length);
  assert.strictEqual(world.tabs.get("Items").formulas["2,4"], "=A2");
  assert.strictEqual(world.sleep.held, true);
  assert.strictEqual(world.held, false);
});
const stuck = worldWith();
const stuckStamp = preview(stuck, NEW_CSV).stamp;
stuck.failOn.write = "Items";
stuck.failOn.restore = true;
assert.throws(() => stuck.context.applyBoardImport(NEW_CSV, stuckStamp, false),
  /could not be restored.*"Items backup 2026-01-20 12\.00\.00"/);
assert(stuck.tabs.has("Items backup 2026-01-20 12.00.00"));

// Whole rows are replaced, so data beside them must not be left on the wrong tile.
assert(/right of notes/.test(
  preview(worldWith(t => { t.Items[1][7] = "image"; }), NEW_CSV).errors[0]));
assert(/first columns must be/.test(
  preview(worldWith(t => t.Items.forEach(row => row.splice(0, 2, row[1], row[0]))), NEW_CSV).errors[0]));

// The documented examples import, and describe the same board.
const readme = fs.readFileSync("backend/README.md", "utf8");
const [csvExample, jsonExample] = ["csv", "json"].map(language => {
  const example = new RegExp("```" + language + "\\n([^`]*)```").exec(readme)[1];
  const plan = preview(worldWith(t => { t.Claims.splice(1); }), example);
  assert.deepStrictEqual(plan.errors.concat(plan.warnings), []);
  return plan.changes;
});
assert.deepStrictEqual(csvExample, jsonExample);

// A board longer than the tab still fits.
const longCsv = CSV_HEADER + Array.from({ length: 1200 },
  (_, i) => `t${i},Tile ${i},${i + 1},Item ${i},1,1,\n`).join("");
const long = worldWith(t => { t.Claims.splice(1); });
long.context.applyBoardImport(longCsv, preview(long, longCsv).stamp, false);
assert.strictEqual(long.rows("Items").length, 1201);

// The menu opens a page whose script only calls functions that exist.
function assertPage(world, handler, functions) {
  world.context[handler]();
  const page = world.pages.pop();
  const script = /<script>([\s\S]*)<\/script>/.exec(page)[1];
  new vm.Script(script);
  assert(!/innerHTML|insertAdjacentHTML|document\.write/.test(script),
    "sheet values must be shown as text");
  functions.forEach(name => {
    assert(script.includes("." + name + "("), handler + " calls " + name);
    assert.strictEqual(typeof world.context[name], "function");
  });
}
const menuWorld = worldWith();
menuWorld.context.onOpen();
menuWorld.menu.forEach(([, , handler]) =>
  assert.strictEqual(typeof menuWorld.context[handler], "function"));
assertPage(menuWorld, "importBoard", ["previewBoardImport", "applyBoardImport"]);
assertPage(menuWorld, "correctClaims",
  ["listClaimedTiles", "listTileAudit", "removeClaimedItem", "reopenTile"]);

// ---------------------------------------------------------------------------
// Organizer tools: claim corrections (#49).
// ---------------------------------------------------------------------------

// Two of three dyes makes the tile complete for Team One; Team Two holds one of them.
const DYE_CLAIMS = [
  ["Team One", "dye", "Any two dyes", 26809, "Blue dye", "Jake", claimedOn, "claim-d", "'=x", 2, true],
  ["Team Two", "dye", "Any two dyes", 26807, "Green dye", "Alex", claimedOn, "claim-e", "", 1, false]
];
const dyeWorld = change => worldWith(t => {
  t.Claims.push(...DYE_CLAIMS.map(row => row.slice()));
  if (change) change(t);
});
const claimIds = world => world.rows("Claims").slice(1).map(row => row[7]);
const exceptClaimsAndAudit = world => JSON.stringify(world.names()
  .filter(name => name !== "Claims" && name !== "Audit").map(name => [name, world.rows(name)]));

// What the sidebar lists.
const listing = plain(dyeWorld().context.listClaimedTiles());
assert.deepStrictEqual(listing.map(t => [t.team, t.tileId, t.progress, t.required, t.items.length]),
  [["Team One", "dye", 2, 2, 2], ["Team One", "whip", 1, 1, 1], ["Team Two", "dye", 1, 2, 1]]);
assert.deepStrictEqual(listing[0].items[1], {
  id: 26809, name: "Blue dye", rsn: "Jake", claimedAt: "2026-01-20 12.00.00", source: "=x"
});
assert.deepStrictEqual(plain(dyeWorld().context.listTileAudit("whip")), [
  { at: "2026-01-20 12.00.00", rsn: "jake", itemId: "4151", result: "claimed", notes: "" }
]);
assert.strictEqual(dyeWorld(t => {
  for (let i = 0; i < 80; i++) t.Audit.push([claimedOn, "jake", i, "duplicate", "", "{}", "dye"]);
}).context.listTileAudit("dye")[0].itemId, "79", "the newest rows come first");

// A column added to the schema later does not break the sidebar on a sheet without it, and a
// failed removal puts back whatever columns the sheet has.
const wider = dyeWorld(t => {
  t.Claims[0].push("added_later");
  t.Claims.slice(1).forEach(row => row.push(claimedOn));
});
const older = dyeWorld();
older.context.SHEET_HEADERS.Claims.push("added_later");
older.context.SHEET_HEADERS.Audit.push("added_later");
assert.deepStrictEqual(plain(older.context.listClaimedTiles()), listing);
assert.strictEqual(older.context.listTileAudit("whip").length, 1);
assert.deepStrictEqual(plain(wider.context.listClaimedTiles()), listing);
const widerBefore = wider.snapshot();
wider.failOn.deleteRow = 3;
assert.throws(() => wider.context.reopenTile("Team One", "dye"), /left as it was/);
assert.strictEqual(wider.snapshot(), widerBefore);

// Removing one item from a completed tile reopens it, and touches nothing else.
const partial = dyeWorld();
const otherTabs = exceptClaimsAndAudit(partial);
assert.strictEqual(partial.context.removeClaimedItem("Team One", "dye", 26809),
  'Removed 1 claim. Team One is now at 1/2 on "dye".');
assert.strictEqual(partial.alerts[0], "Team: Team One\nTile: Any two dyes (dye)\n" +
  "Remove: Blue dye (26809), from Jake\nProgress: 2/2 → 1/2\n\n" +
  "The tile reopens and the team loses its 5 points. What you remove can be claimed again.");
assert.deepStrictEqual(claimIds(partial), ["claim-a", "claim-b", "claim-e"]);
assert.strictEqual(exceptClaimsAndAudit(partial), otherTabs, "only Claims and Audit change");
const editorAudit = partial.rows("Audit").pop();
assert.deepStrictEqual([editorAudit[1], editorAudit[2], editorAudit[3], editorAudit[4], editorAudit[6]],
  ["EDITOR", 26809, "unclaimed", "team Team One, tile dye, removed 1, progress 1/2", "dye"]);
assert.deepStrictEqual(JSON.parse(editorAudit[5]),
  { action: "editor_unclaim", team: "Team One", tile_id: "dye", item_id: 26809 });
[PLAYER_TOKEN, ADMIN_TOKEN].forEach(token => {
  assert(!JSON.stringify([partial.alerts, partial.logs, partial.pages, partial.rows("Audit"),
    plain(partial.context.listClaimedTiles()), plain(partial.context.listTileAudit("dye"))])
    .includes(token));
});
// The next drop counts against the corrected state.
assert.strictEqual(output(partial.context.handleClaim({ token: PLAYER_TOKEN, rsn: "Sam",
  itemId: 26811, itemName: "Red dye", claimId: "after-correction" })).status, "claimed");

// Reopening removes the team's whole tile and leaves the other team's.
const reopened = dyeWorld();
assert.strictEqual(reopened.context.reopenTile("Team One", "dye"),
  'Removed 2 claims. Team One is now at 0/2 on "dye".');
assert(/Green dye \(26807\), from Sam\nRemove: Blue dye/.test(reopened.alerts[0]));
assert.deepStrictEqual(claimIds(reopened), ["claim-a", "claim-e"]);

// The endpoint and the sidebar make the same change.
const byToken = dyeWorld();
output(byToken.context.handleUnclaim({ admin_token: ADMIN_TOKEN, team: "Team One", tile_id: "dye" }));
assert.deepStrictEqual(byToken.rows("Claims"), reopened.rows("Claims"));
assert.strictEqual(byToken.rows("Audit").pop()[1], "ADMIN");

// Rows that stop the event can be listed and removed while they do.
const orphaned = dyeWorld(t => {
  t.Claims.push(["Team Two", "gone", "Old tile", 5, "Relic", "Alex", claimedOn, "claim-f", "", 1, true]);
  t.Claims.push(DYE_CLAIMS[1].slice(0, 7).concat("claim-g", "", 1, false));
});
assert.deepStrictEqual(plain(orphaned.context.listClaimedTiles())
  .filter(t => t.team === "Team Two").map(t => [t.tileId, t.progress, t.required]),
[["dye", 1, 2], ["gone", 1, 0]]);
orphaned.context.reopenTile("Team Two", "gone");
assert(orphaned.alerts[0].includes("could not be read from Items"));
assert.strictEqual(orphaned.context.removeClaimedItem("Team Two", "dye", 26807),
  'Removed 2 claims. Team Two is now at 0/2 on "dye".');
orphaned.context.readClaims(orphaned.context.readTiles());
const brokenItems = dyeWorld(t => { t.Items[1][4] = "three"; });
brokenItems.context.reopenTile("Team One", "whip");
assert.deepStrictEqual(claimIds(brokenItems), ["claim-b", "claim-d", "claim-e"]);

// Nothing changes unless what was confirmed is still exactly what would happen.
const addClaim = (team, itemId, id) => w => w.tabs.get("Claims").appendRow(
  [team, "dye", "Any two dyes", itemId, "Dye", "Sam", claimedOn, id, "", 2, true]);
[
  ["declining", w => { w.choice = "NO"; }, null],
  ["closing the dialog", w => { w.choice = "CLOSE"; }, null],
  ["a busy lock", w => { w.lockBusy = true; }, /busy recording a claim/],
  ["a failed removal", w => { w.failOn.deleteRow = 3; }, /Claims was left as it was. delete failed/]
].forEach(([label, prepare, pattern]) => {
  const world = dyeWorld();
  prepare(world);
  const before = world.snapshot();
  const attempt = () => world.context.reopenTile("Team One", "dye");
  if (pattern) assert.throws(attempt, pattern, label);
  else assert.strictEqual(attempt(), "Nothing was changed.");
  assert.strictEqual(world.snapshot(), before, label + " changes nothing");
  assert.strictEqual(world.held, false);
});
// The restored rows are still text, so the claim id and source read back as they were.
const restored = dyeWorld();
restored.failOn.deleteRow = 3;
assert.throws(() => restored.context.reopenTile("Team One", "dye"));
assert.deepStrictEqual(restored.tabs.get("Claims").cells[3].slice(7, 9), ["'claim-d", "'=x"]);

// A drop recorded while the dialog is open changes the result on the same tile only.
const raced = dyeWorld(t => t.Claims.splice(3, 1));
raced.onAlert = () => {
  raced.onAlert = () => {};
  assert.strictEqual(output(raced.context.handleClaim({ token: PLAYER_TOKEN, rsn: "Jake",
    itemId: 26811, itemName: "Red dye", claimId: "during-dialog" })).status, "claimed");
};
assert.throws(() => raced.context.removeClaimedItem("Team One", "dye", 26807),
  /changed while you were confirming/);
assert.deepStrictEqual(claimIds(raced), ["claim-a", "claim-b", "claim-e", "during-dialog"]);
const unrelated = dyeWorld(t => t.Claims.splice(4, 1));
unrelated.onAlert = () => addClaim("Team Two", 26811, "other-team")(unrelated);
unrelated.context.removeClaimedItem("Team One", "dye", 26807);
assert.deepStrictEqual(claimIds(unrelated), ["claim-a", "claim-d", "other-team"]);

// Repeating a correction, including one confirmed twice at once, removes nothing more.
assert.throws(() => partial.context.removeClaimedItem("Team One", "dye", 26809), /no longer recorded/);
const doubled = dyeWorld();
doubled.onAlert = () => {
  doubled.onAlert = () => {};
  doubled.context.removeClaimedItem("Team One", "dye", 26807);
};
assert.throws(() => doubled.context.removeClaimedItem("Team One", "dye", 26807), /no longer recorded/);
assert.strictEqual(doubled.rows("Claims").length, 4);

// A missing item id must not become a whole-tile removal.
[undefined, null, "", "26807", NaN].forEach(itemId => {
  const world = dyeWorld();
  assert.throws(() => world.context.removeClaimedItem("Team One", "dye", itemId), /Choose an item/);
  assert.strictEqual(world.alerts.length, 0);
});
assert.throws(() => dyeWorld().context.reopenTile("", "dye"), /Choose a tile/);

// ---------------------------------------------------------------------------
// Recent team activity in the board response (#44)
// ---------------------------------------------------------------------------

const boardFor = (world, rsn) => output(world.context.doPost({ postData: { contents:
  JSON.stringify({ action: "board", token: PLAYER_TOKEN, rsn, team: "Team Two" }) } }));

const activityWorld = worldWith(t => {
  t.Claims.push(
    ["Team Two", "whip", "Whip", 4151, "Abyssal whip", "Alex", claimedOn, "claim-d", "", 1, true],
    ["Team One", "dye", "Old tile name", 26809, "Old blue dye", "Jake", claimedOn, "claim-e",
      "Secret source", 2, true]);
});
const activityBefore = activityWorld.snapshot();
const teamOneActivity = boardFor(activityWorld, "Jake").activity;
// Also the exact field list: no claim id, source, or row number.
assert.deepStrictEqual(teamOneActivity, [
  { itemId: 26809, itemName: "Old blue dye", tileName: "Any two dyes", claimedBy: "Jake",
    claimedAt: claimedOn.toISOString(), progress: 2, required: 2, completed: true },
  { itemId: 26807, itemName: "Green dye", tileName: "Any two dyes", claimedBy: "Sam",
    claimedAt: claimedOn.toISOString(), progress: 1, required: 2, completed: false },
  { itemId: 4151, itemName: "Abyssal whip", tileName: "Whip", claimedBy: "Jake",
    claimedAt: claimedOn.toISOString(), progress: 1, required: 1, completed: true }
], "newest row first, and rows with equal timestamps stay in a fixed order");
assert.deepStrictEqual(boardFor(activityWorld, "Alex").activity.map(entry => entry.claimedBy),
  ["Alex"], "a team sees only its own contributions, whatever team the request names");
assert.deepStrictEqual(boardFor(activityWorld, "Nobody").activity, []);
assert.strictEqual(activityWorld.snapshot(), activityBefore, "a board request writes nothing");

const wholeResponse = JSON.stringify(boardFor(activityWorld, "Jake"));
["claim-", "Secret source", PLAYER_TOKEN, ADMIN_TOKEN, "raw_payload"].forEach(secret => {
  assert(!wholeResponse.includes(secret), secret + " must not be returned");
});

// An unclaim renumbers what is left, even though the stored progress_after still says 2.
output(activityWorld.context.handleUnclaim({
  admin_token: ADMIN_TOKEN, team: "Team One", tile_id: "dye", item_id: 26807
}));
const afterUnclaim = boardFor(activityWorld, "Jake");
assert.deepStrictEqual(
  afterUnclaim.activity.map(entry => [entry.itemId, entry.progress, entry.completed]),
  [[26809, 1, false], [4151, 1, true]]);
assert.strictEqual(afterUnclaim.tiles.find(tile => tile.id === "dye").claimed, false);

const busyWorld = worldWith(t => {
  t.Claims.splice(1);
  for (let i = 1; i <= 40; i++) {
    t.Items.push(["t" + i, "Tile " + i, i, "x".repeat(500), 1, 1, ""]);
    t.Claims.push(["Team One", "t" + i, "", i, i === 40 ? "" : "Item " + i, "Jake", "",
      "bulk-" + i, "", 1, true]);
  }
});
const busyActivity = boardFor(busyWorld, "Jake").activity;
assert.deepStrictEqual(busyActivity.map(entry => entry.itemId),
  Array.from({ length: 15 }, (_, i) => 40 - i), "only the newest 15 are returned");
assert.strictEqual(busyActivity[0].itemName, "x".repeat(100),
  "a blank recorded name falls back to Items, and long text is cut");
assert.strictEqual(busyActivity[0].claimedAt, null, "a missing time is reported as missing");

// ---------------------------------------------------------------------------
// Team standings in the board response (#45)
// ---------------------------------------------------------------------------

const claimed = (team, tileId, itemId, id) =>
  [team, tileId, "", itemId, "", "Jake", claimedOn, id, "Secret source", 1, true];
const standingsWorld = worldWith(t => {
  t.Teams = [["rsn", "team"], ["Pat", "Zed"], ["Jake", "Bravo"], ["Sam", "Bravo"],
    ["Alex", "Alpha"], ["Kim", "Idle"], ["Lee", "Partial"]];
  t.Claims.splice(1);
  t.Claims.push(
    // Zed: 5 points from one grouped tile. Alpha and Bravo: 3 points each. Partial: 1 of 2.
    claimed("Zed", "dye", 26807, "s-1"), claimed("Zed", "dye", 26809, "s-2"),
    claimed("Bravo", "whip", 4151, "s-3"), claimed("Alpha", "whip", 4151, "s-4"),
    claimed("Partial", "dye", 26811, "s-5"),
    // Nobody is on this team, so it has no row here or on the Leaderboard.
    claimed("Ghost", "whip", 4151, "s-6"));
});
const row = (rank, team, points, completed, yours) =>
  ({ rank, team, points, completed, remaining: 2 - completed, yours: !!yours });
assert.deepStrictEqual(boardFor(standingsWorld, "Jake").standings, {
  teamCount: 5,
  teams: [row(1, "Zed", 5, 1), row(2, "Alpha", 3, 1), row(2, "Bravo", 3, 1, true),
    row(4, "Idle", 0, 0), row(4, "Partial", 0, 0)]
});
assert.deepStrictEqual(
  boardFor(standingsWorld, "Alex").standings.teams.filter(team => team.yours).map(t => t.team),
  ["Alpha"], "each caller has their own team marked");
assert.strictEqual(boardFor(standingsWorld, "Nobody").standings, null);
assert(!/s-\d|Secret source|secret-0123/.test(JSON.stringify(boardFor(standingsWorld, "Jake"))));

// The caller's row agrees with the tiles in the same response.
const standingsBoard = boardFor(standingsWorld, "Pat");
const zed = standingsBoard.standings.teams.find(team => team.yours);
const zedTiles = standingsBoard.tiles.filter(tile => tile.claimed);
assert.strictEqual(zed.completed, zedTiles.length);
assert.strictEqual(zed.remaining, standingsBoard.remaining);
assert.strictEqual(zed.points, zedTiles.reduce((sum, tile) => sum + tile.points, 0));

// Dropping back under the threshold takes the points away again.
output(standingsWorld.context.handleUnclaim({
  admin_token: ADMIN_TOKEN, team: "Zed", tile_id: "dye", item_id: 26807
}));
assert.deepStrictEqual(boardFor(standingsWorld, "Pat").standings.teams, [
  row(1, "Alpha", 3, 1), row(1, "Bravo", 3, 1),
  row(3, "Idle", 0, 0), row(3, "Partial", 0, 0), row(3, "Zed", 0, 0, true)]);

// An invalid Claims row refuses the whole response instead of ranking teams on it.
[claimed("Alpha", "gone", 4151, "bad-1"), claimed("Alpha", "whip", 26811, "bad-2"),
  claimed("Alpha", "whip", 4151, "bad-3")].forEach(bad => {
  const answer = boardFor(worldWith(t => t.Claims.push(bad, claimed("Alpha", "whip", 4151, "x"))),
    "Jake");
  assert.strictEqual(answer.status, "error");
  assert.strictEqual(answer.standings, undefined);
  assert.strictEqual(answer.activity, undefined);
});

const manyTeams = boardFor(worldWith(t => {
  t.Teams.splice(1);
  for (let i = 100; i < 170; i++) t.Teams.push(["Player " + i, "Team " + i]);
  t.Claims.splice(1);
  t.Claims.push(claimed("Team 169", "whip", 4151, "c-1"));
}), "Player 168").standings;
assert.strictEqual(manyTeams.teamCount, 70);
assert.strictEqual(manyTeams.teams.length, 51, "the first 50 teams and the caller's own");
assert.strictEqual(manyTeams.teams[0].team, "Team 169");
assert.deepStrictEqual(manyTeams.teams[50], row(2, "Team 168", 0, 0, true));

// ---------------------------------------------------------------------------
// The organizer tools, late claims, and team views share one script.
// ---------------------------------------------------------------------------

// Apps Script keeps the last of two functions with one name and says nothing.
const topLevelNames = Array.from(code.matchAll(/^(?:function|var|const|let)\s+(\w+)/gm), m => m[1]);
assert.deepStrictEqual(topLevelNames.filter((name, i) => topLevelNames.indexOf(name) !== i), []);

// A late claim is listed and removed like any other, and leaves the team views with its row.
const lateRemoved = endedWorld();
assert.strictEqual(claimTo(lateRemoved, lateClaim()).late, true);
const lateTeam = lateRemoved.rows("Claims")[3][0];
assert.strictEqual(boardOf(lateRemoved, { rsn: "Alex" }).activity.length, 1);
lateRemoved.context.removeClaimedItem(lateTeam, "whip", 4151);
assert.strictEqual(lateRemoved.rows("Claims").length, 3);
assert.strictEqual(boardOf(lateRemoved, { rsn: "Alex" }).activity.length, 0);

console.log("Apps Script grouped-tile and security tests passed");
