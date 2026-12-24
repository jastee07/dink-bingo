# Bingo with Dink Notifications backend (Google Sheet + Apps Script)

The spreadsheet is the single authority on board state. It records what clients report and does
not verify that a drop happened. The plugin never decides
whether a tile is complete — it asks, and announces each accepted `progress` contribution
and the final `claimed` contribution.

## Setup

1. Create a new Google Sheet.
2. **Extensions → Apps Script**, delete the placeholder, paste [`Code.gs`](Code.gs), save.
3. Run `setupSheet` once from the editor (approve the permission prompt). This creates the
   `Items`, `Teams`, `Claims`, `Attempts`, `Audit`, `Config`, and `Leaderboard` tabs and generates a
   `token` and `admin_token`. Every `tile_id` column is formatted as plain text, so a tile id
   like `007` stays `007` instead of becoming `7` and no longer matching its `Items` row.
   Re-running `setupSheet` later is safe: it never rewrites a header row and never changes a
   value that is already there. It only adds what is missing: `Config` rows such as `event_id`, and
   the `late_drop_at` column at the end of `Claims`.
4. Fill in `Items` using
   `tile_id`, `tile_name`, `item_id`, `item_name`, `points`, `required_count`, `notes`.
   Each accepted item is a row. Alternatives share a tile id/name, points, and required count.
   Here is a 2-of-3 tile:

   | tile_id | tile_name | item_id | item_name | points | required_count | notes |
   | --- | --- | ---: | --- | ---: | ---: | --- |
   | 26807 | Abyssal dye | 26807 | Abyssal green dye | 3 | 2 | Any two colors |
   | 26807 | Abyssal dye | 26809 | Abyssal blue dye | 3 | 2 | Any two colors |
   | 26807 | Abyssal dye | 26811 | Abyssal red dye | 3 | 2 | Any two colors |

   For 3-of-5, create five option rows under one tile id and repeat `3` in
   `required_count` on all five.

   To load a whole board from a file instead, see [Importing a board](#importing-a-board).

   `item_id` must be the canonical OSRS id from the wiki or
   `https://prices.runescape.wiki/api/v1/osrs/mapping`. An item id may appear only once;
   ambiguous rows or inconsistent names/points/required counts make board and claim requests
   fail visibly. `required_count` is a whole number between 1 and the number of distinct tile
   options. Use `1` for 1-of-N and `3` for 3-of-5. Counts are based on distinct item ids, not
   stack quantity. Fill in `Teams` as `rsn` → `team`; team names are exact identifiers.
   `Teams` is validated too: two rows for the same player (case and `_`/space are normalized,
   and runs of separators collapse) are rejected naming both rows, as is a row with only one
   of `rsn`/`team` filled in. Fully blank rows are ignored. The `rsn` spelling you enter is
   what appears in `Claims`, the sidebar, and the `Leaderboard`.
5. In **File → Settings**, set the spreadsheet **Time zone** to the organizer's intended event
   timezone. Optionally set `event_start` and `event_end` in `Config`. Enter them as real
   Google Sheets date/time values (recommended), or as text in `yyyy-MM-dd HH:mm` format. Text
   values use the spreadsheet timezone; ISO 8601 text must include `Z` or an explicit UTC
   offset. Start and end are inclusive, and invalid or reversed boundaries reject requests
   instead of opening the event.

   Optionally set `event_name`, which players see in their **System check**, and
   `verification_code`, up to 24 characters, which appears in the screenshot overlay. Leave the generated
   `event_id` alone; see [Event identity and versions](#event-identity-and-versions).

   The backend does not post to Discord. Announcements come from each player's client through
   Dink, because only the client can screenshot the drop.
6. Run `validateEvent` and fix anything it reports. See [Checking an event](#checking-an-event).
7. **Deploy → New deployment → Web app**, *Execute as* **Me**, *Who has access* **Anyone**.
   Copy the `/exec` URL.

Keep the spreadsheet organizer-only. Give participants the `/exec` URL and player `token`,
not access to the editable Sheet. The `admin_token` remains in the organizer-owned `Config`
tab and is never returned by the API. Hiding that tab is cosmetic, not access control.

`Leaderboard` is a formula-driven, read-only view of the authoritative tabs. Its team summary
shows completed tiles, earned points, remaining tiles, and remaining points; the matrix below
shows each team's progress such as `1/2` or `✓ 2/2 player — item`. Points count only after the
threshold is reached. A tile completed by one team remains open or partial for other teams.
Correct source data in `Items`, `Teams`, or `Claims` rather than typing over the formulas.

After replacing `Code.gs` on a sheet using the original schema, run `upgradeGroupedTiles`
once. It adds tile and threshold columns, backfills existing Items with `required_count=1`,
and marks existing Claims as completed 1-of-1 contributions. Perform this between events or in
a maintenance window and update all players as part of the same coordinated cutover. For later
formula-only changes, run `refreshLeaderboard`.

Re-deploy (**Deploy → Manage deployments → Edit → Version: New**) after any script edit;
the `/exec` URL stays the same.

## Checking an event

Run `validateEvent` from the Apps Script editor before the smoke tests, before you deploy, and
after any large edit. Requests stop at the first problem they meet; this checks everything in one
run and lists each problem with its sheet, row, field, and fix on a `Validation` tab. The dialog
and the top of the tab say `READY` or `NOT READY`.

| Tab | Checked |
| --- | --- |
| All | Tabs and columns are present and in order |
| `Items` | Blank or malformed cells, repeated item ids, rows of one tile that disagree, more required items than options |
| `Teams` | Repeated players, half-filled rows, team names that differ only in case or spacing |
| `Claims` | Tiles, items, and teams that no longer exist, repeated contributions and claim ids, late claims to review |
| `Config` | Missing, malformed, short, or shared tokens, a missing or unusable `event_id`, a token pasted into a row players can see, unreadable or reversed event dates, an unusable `late_claim_hours`, retired settings |
| `Leaderboard` | Missing or broken formulas |

An **error** makes requests fail or gives wrong results. A **warning** does not stop the event but
deserves a look. The function writes only to the `Validation` tab and never puts a token or webhook
URL there. It cannot check the deployment itself, which is what the smoke tests are for.

## Importing a board

Instead of typing `Items` by hand, load the whole board from CSV or JSON. Reload the spreadsheet
after pasting `Code.gs`, then choose **Bingo → Import board…**. You can also run `importBoard` from
the Apps Script editor. Paste the text or choose a file, press **Preview**, check the result, and
press **Replace Items**.

The first run may ask you to approve a new permission, to show a dialog in the spreadsheet. When you
update an existing sheet, approve it **before** you deploy the new version, or the web app can stop
answering until you do.

An import replaces every row in `Items`. It is not a merge: a tile that is not in the file is removed.

**CSV** uses the `Items` columns, in any order. `notes` may be left out. Put quotes around a value
that contains a comma, and double any quote inside it.

```csv
tile_id,tile_name,item_id,item_name,points,required_count,notes
007,Abyssal whip,4151,Abyssal whip,1,1,
26807,Abyssal dye,26807,Abyssal green dye,3,2,"Any two colors, no repeats"
26807,Abyssal dye,26809,Abyssal blue dye,3,2,"Any two colors, no repeats"
26807,Abyssal dye,26811,Abyssal red dye,3,2,"Any two colors, no repeats"
```

**JSON** lists each tile once with its items. `tile_id` must be in quotes. `notes` on a tile applies
to every item that has none of its own.

```json
{
  "tiles": [
    {
      "tile_id": "007",
      "tile_name": "Abyssal whip",
      "items": [{ "item_id": 4151, "item_name": "Abyssal whip" }]
    },
    {
      "tile_id": "26807",
      "tile_name": "Abyssal dye",
      "points": 3,
      "required_count": 2,
      "notes": "Any two colors, no repeats",
      "items": [
        { "item_id": 26807, "item_name": "Abyssal green dye" },
        { "item_id": 26809, "item_name": "Abyssal blue dye" },
        { "item_id": 26811, "item_name": "Abyssal red dye" }
      ]
    }
  ]
}
```

In both formats, `points` and `required_count` are 1 when blank or left out. The rules are the same
as for typing into `Items`, and every problem is listed with its line or path, such as `line 5` or
`tiles[1].items[0]`. Text cannot start with `=`, `+`, `-`, `@`, or `'`, because Sheets would run it as
a formula or drop the character. Item ids and names are not looked up online, so check them yourself.

The preview shows:

- Tiles and options that are added, removed, or changed.
- Teams whose tile becomes complete, reopens, or changes in points.
- **Conflicts:** `Claims` rows whose tile or item is not on the new board. The board and all claims
  stop working while such rows exist, so you have to tick a box to continue. An import never changes
  `Claims`; see [Repairing invalid Claims rows](#repairing-invalid-claims-rows).

**Replace Items** first copies the tab to one named like `Items backup 2026-01-20 12.00.00` and
checks the copy. If writing the new rows fails, the old board is put back. If `Items` or the affected
claims changed after the preview, nothing is written and you are asked to preview again. The import
takes about ten seconds because it waits for claims that read the old board; the plugin retries drops
that land meanwhile. To undo an import, copy the rows back from the backup tab. Delete backup tabs you
no longer need.

Cell formats are kept, and the text columns are set to plain text. `Items` must have the standard
columns in order, with nothing to the right of `notes`.

## Correcting claims

Choose **Bingo → Correct claims…** in the spreadsheet, or run `correctClaims` from the Apps Script
editor. A sidebar lists every tile a team has contributed to. Search by team, tile, item, or player.

- **Remove item** takes away one contributed item.
- **Reopen tile** removes every contribution that team made to the tile.
- **Audit history** shows the newest 50 `Audit` rows for the tile, for all teams.

Both removals first show the team, tile, items, and the progress before and after, and do nothing
unless you answer **Yes**. If the tile changed while you were deciding, such as a new drop landing,
nothing is removed and you are asked to look again. Players see the correction on their next refresh.

A correction changes only that team's rows for that tile in `Claims`, and adds an `Audit` row with
`EDITOR` as the player and `unclaimed` as the result. It works while other `Claims` rows are invalid.
The sidebar uses your access to the spreadsheet and does not need `admin_token`. Anyone who can edit
the spreadsheet can use it.

It cannot add a claim or send a missed announcement again. The backend never posts to Discord; only a
player's client does, because only it can take the screenshot.

The first run may ask you to approve the same permission as [an import](#importing-a-board). To
correct claims without the spreadsheet open, use the admin undo requests under
[Smoke tests](#smoke-tests), which follow the same rules but do not ask for confirmation.

## Starting a new event

To reuse a sheet, run `startNewEvent` from the Apps Script editor once the old event is over. A
confirmation opens in the spreadsheet; type `NEW EVENT` to continue.

**Before you run it:** the `Leaderboard` is calculated from the live tabs, so it empties too. If you
want to keep the final standings or the old board, use **File → Make a copy** first. Do not run it
during an event: it disconnects every player. Wait until `late_claim_hours` have passed since
`event_end`, because drops still on their way from the old event cannot be claimed afterwards.

It then:

1. Checks that the tabs and columns are intact, and stops if they are not.
2. Copies `Claims`, `Attempts`, and `Audit` to tabs named like `Claims 2026-01-20 12.00.00`, and
   compares each copy with the original. A tab with no rows is skipped.
3. Replaces `token`, `admin_token`, and `event_id`, and blanks `event_name` and
   `verification_code`.
4. Waits about ten seconds, so a claim already in progress with the old token cannot reach the new
   event.
5. Clears the rows of the three live tabs, keeping headers and formats.
6. Blanks `event_start` and `event_end`, and refreshes the `Leaderboard`.

`Items` and `Teams` are not changed. If a step up to and including the copies fails, nothing has
changed and the old tokens still work. If a later step fails, the message names the archive tabs;
run `startNewEvent` again before giving anyone a token. Running it twice is safe, but it replaces
the tokens each time.

**Afterwards:**

1. Update `Items` and `Teams`.
2. Set `event_name`, a new `verification_code`, `event_start`, and `event_end`. While the dates are blank, the event is open to anyone who has
   the new token.
3. Run `validateEvent`.
4. Send players the new `token` from `Config`. The `/exec` URL is the same and you do not need to
   deploy again.

These functions work only from the Apps Script editor or the spreadsheet's **Bingo** menu. The web app
cannot reach them.

## Event identity and versions

`event_id` in `Config` names the event. It is generated for you, sent to every player with the
board, and is not a credential. Each claim carries the id of the board it was matched against, and
a claim for a different event is refused with `event_changed` and writes no `Claims` row. This is
what keeps a delayed claim from one event out of the next one on the same Sheet.

Use `startNewEvent` to change it. If you reuse a sheet by hand, or start a new event in a copy made
with **File → Make a copy**, clear the `event_id` cell and run `setupSheet` to generate a new one.
Do not change it during an event: claims from players who have not refreshed are then refused.

Board responses also carry `apiVersion` and `minClientApiVersion`, so an outdated plugin or script
is named as such instead of looking like a connection problem.

| Plugin | Script | What happens |
| --- | --- | --- |
| Current | Current | Claims are tied to the event id |
| Older (no version) | Current | Works. Claims are tied to the event token only |
| Current | Older (no version) | Works. **System check** warns that the script is older |
| Below `MIN_CLIENT_API_VERSION` | Any | Refused with `client_outdated`; the player is told to update |

Both older pairings work, so you can deploy the script first and let players update when they can.
There is no end date for this. If a later change makes old plugins unsafe, raising
`MIN_CLIENT_API_VERSION` in `Code.gs` ends it.

## Late claims

A claim that arrives after `event_end` still counts if the drop happened before it. This covers a
player whose connection was down, or who closed the client before the claim went through. All of these
must hold:

- The claim names this event's `event_id`. A drop from another event is never accepted.
- It arrives within `late_claim_hours` of `event_end`. The default is 24, and the maximum 168. `0`
  turns late claims off.
- The drop time the client reports is not before `event_start` or after `event_end`.

Anything else gets `event_closed` and no progress or points, but the drop is still recorded for
review: its `Audit` row has the player, the item, and a note such as `NOT COUNTED, drop reported at
2026-01-10 11:58 EST: received more than 24 hours after event_end`. To count it after all, add a
`Claims` row by hand.

The client sends the drop time as an absolute instant, so the player's time zone does not matter. The
sheet and the Discord post show it in the spreadsheet's time zone.

**The drop time comes from the player's computer and proves nothing.** Anyone with the event token can
send a false one, so a late claim needs a person to look at it. Every accepted one has the reported
time in the `late_drop_at` column of `Claims`, `LATE CLAIM` in its `Audit` row, and a line in the
`validateEvent` report. The Discord post is labelled too, but its screenshot was taken when the claim
arrived. The plugin saves a picture at the drop on the player's computer; ask for that, and use [**Bingo → Correct claims…**](#correcting-claims) for a row that should not count.

While the event is open the reported time is ignored, so a wrong clock cannot cost anyone a drop. A
`Claims` tab without the `late_drop_at` column refuses late claims with an error the client retries;
run `setupSheet` to add it, and they arrive on the next try.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `?action=ping` | Liveness check, no auth |
| `POST` | body `{action:"board", token, rsn, apiVersion?}` | The event id, name, verification code, and version, the caller's team, remaining count, every tile with its claim state, and the [team views](#team-views) |
| `POST` | body `{token, rsn, itemId, itemName, source, claimId, eventId?, droppedAt?, apiVersion?}` | Attempt a claim. `droppedAt` is in epoch milliseconds |
| `POST` | body `{action:"unclaim", admin_token, team, tile_id, item_id?}` | Admin undo for one contributed item, or the whole tile when `item_id` is omitted |

Claim responses: `progress`, `claimed`, `duplicate`, `not_on_board`, `not_on_team`,
`event_closed`, or `error`. `progress` and `claimed` trigger announcements; duplicates and
failures do not.

The client uses `eventOpen` from each board refresh to avoid submitting drops outside the
window. The backend checks the same window again while holding the claim lock immediately
before any new `Claims` row is written, so a stale client cannot count an out-of-window drop. The
one exception is a [late claim](#late-claims).
Retries of a claim already committed inside the window may still return that original result
after the end; they never create another claim.

### Team views

The board response also carries what the sidebar's other tabs show. Both the fields and their
text are bounded, nothing extra is read from the sheet, and older clients ignore them. A client
that does not receive a field says that view is unavailable.

`activity` is the 15 newest `Claims` rows of the caller's team, newest first. Each entry has
`itemId`, `itemName`, `tileName`, `claimedBy`, `claimedAt`, `progress`, `required`, and
`completed`.

- The team comes from `Teams`. A `team` in the request is ignored, and a name that is not listed
  gets an empty list.
- Order is `Claims` row order, the same order that decides which item completes a tile. If you add
  a missed drop by hand at the bottom, it is listed as the newest whatever time you give it.
- `progress` is counted from the rows that remain, so it stays right after an `unclaim` even though
  the stored `progress_after` does not change.
- After a rename, `tileName` is the current name from `Items` and `itemName` is the one recorded
  with the claim, as on the board itself.

`standings` is `{teamCount, teams}`. Each team has `rank`, `team`, `points`, `completed`,
`remaining`, and `yours`, which marks the caller's team. A caller who is not on `Teams` gets
`null`.

- Totals are counted from the validated `Items` and `Claims` rows, not read from the `Leaderboard`
  cells, and match them. If a `Claims` row is invalid, the whole request fails as it does for the
  board, so teams are never ranked on bad data.
- Teams are ordered by points. Equal points share a rank and the next rank is skipped. Tied teams
  are listed by name, in character-code order.
- The first 50 teams are returned, plus the caller's own if it is lower. `teamCount` is the number
  of teams in the event.
- Team names are exact, as everywhere in the backend. The `Leaderboard` formulas ignore
  capitalization, so two names that differ only by case can disagree between the two.
  `validateEvent` warns about them.

To change the limits, edit `ACTIVITY_LIMIT` and `STANDINGS_LIMIT` in `Code.gs` and redeploy.

### Concurrency and retries

Every mutating path holds `LockService.getScriptLock()`. A team/tile/item combination can
produce only one contribution row. Different accepted item ids can each advance a threshold
tile until it completes; later contributions are duplicates.

Only mutable state — `Claims` and `Attempts` — is read while the lock is held. A claim reads
`Items` and `Teams` before acquiring it, because a full sheet read is the slow part of the
request and holding the lock across all of them lengthens the queue for every other claim in
a burst. The checks that consume those reads still run inside the lock, in the same order as
before.

The script lock only serializes runs of this script. It has never prevented an organizer from
editing a tab in the browser mid-claim, so reading `Items` and `Teams` a moment earlier does
not change what an edit during a claim can do.

The plugin generates a `claimId` (UUID) per detected drop and reuses it across retries.
The backend checks `claimId` against existing claims *before* anything else, so a retried
POST returns the original result with `"replay": true` rather than double-claiming or
falsely reporting a duplicate. This ordering matters when a player is subbed out: a retry of
a claim the Sheet already committed replays, rather than becoming `not_on_team` and losing
the announcement for a drop that was genuinely recorded. New claims from a subbed-out player
are rejected as normal.

Terminal *rejections* replay too, from the `Attempts` tab. Previously they were written only
to `Audit`, which is never consulted, so a retry after a lost response was re-evaluated
against whatever the state had become. A drop rejected just before `event_start` could be
accepted by its own retry a moment after the event opened; a `Teams` or `Items` edit between
attempts could flip `not_on_team` or `not_on_board` either way. `Attempts` records
`event_closed`, `not_on_team`, `not_on_board`, and `duplicate` against the claim id so the
answer is stable, and stores operational fields only — never a token.

`Claims` still wins: an accepted contribution replays from its own row, because a row there
means the contribution really happened. Only when nothing was accepted does the ledger apply.
Reusing one claim id for a different RSN or item id returns `claim_id_conflict` rather than
replaying somebody else's outcome. A replayed rejection writes no `Claims` row, adds no
`Audit` row, and is never announced.

A claim id is 1 to 64 letters, digits, and hyphens. It starts with a letter or digit and
contains at least one hyphen, as every UUID does. Anything else returns `bad_claim_id` and
records no claim. Sheets rewrites some text when it stores it, for example by dropping a leading
apostrophe, and an id that reads back differently could not be matched to its own retry.

A new drop of the same item gets a new claim id, so it is evaluated against current state as
normal. The ledger only ever pins a retry of the *same* operation.

When the original HTTP response is lost after the Sheet committed the claim, that replay is
the first successful response the client sees, so the client sends one Dink request.
If RuneLite exits during that ambiguity window, the client still has the claim saved, sends it again
after the next login, and announces the replay. If the client crashed between announcing the claim and
saving that it had, that is a second post for one `Claims` row; the Sheet remains the authoritative
record.

## Smoke tests

Do these before touching the plugin — they confirm the deployment, the token, and the
redirect behavior (Apps Script answers a POST with a 302 to `script.googleusercontent.com`,
so `-L` is required).

```bash
URL="https://script.google.com/macros/s/PASTE_ID/exec"
TOKEN="paste-token-from-Config"
```

Liveness:

```bash
curl -sL "$URL?action=ping"
```

Board (expect your team and every tile):

```bash
curl -sL -X POST "$URL" -H 'Content-Type: application/json' \
  -d '{"action":"board","token":"'"$TOKEN"'","rsn":"Jake"}'
```

For the 2-of-3 Abyssal dye example above, first contribution (expect
`"status":"progress","progress":1,"required":2`):

```bash
curl -sL -X POST "$URL" -H 'Content-Type: application/json' -d '{"token":"'"$TOKEN"'","rsn":"Jake","itemId":26809,"itemName":"Abyssal blue dye","source":"Guardians of the Rift","claimId":"test-claim-001"}'
```

Idempotent replay — same `claimId`, expect `"status":"progress","replay":true` and **no new
`Claims` row**:

```bash
curl -sL -X POST "$URL" -H 'Content-Type: application/json' -d '{"token":"'"$TOKEN"'","rsn":"Jake","itemId":26809,"itemName":"Abyssal blue dye","source":"Guardians of the Rift","claimId":"test-claim-001"}'
```

Same-item duplicate — new `claimId`, expect `"status":"duplicate"` and progress still 1/2:

```bash
curl -sL -X POST "$URL" -H 'Content-Type: application/json' -d '{"token":"'"$TOKEN"'","rsn":"Jake","itemId":26809,"itemName":"Abyssal blue dye","source":"Guardians of the Rift","claimId":"test-claim-002"}'
```

Second distinct contribution (expect `"status":"claimed","progress":2,"required":2` and points
now awarded):

```bash
curl -sL -X POST "$URL" -H 'Content-Type: application/json' -d '{"token":"'"$TOKEN"'","rsn":"Jake","itemId":26811,"itemName":"Abyssal red dye","source":"Guardians of the Rift","claimId":"test-claim-003"}'
```

After completion, green dye is a tile-complete duplicate. The `Claims` tab should contain
exactly two rows for this team/tile.

The next two requests are the advanced alternative to
[correcting claims](#correcting-claims) in the spreadsheet.

Admin undo just blue dye (expect progress 1/2), then re-check the board:

```bash
curl -sL -X POST "$URL" -H 'Content-Type: application/json' \
  -d '{"action":"unclaim","admin_token":"PASTE_ADMIN_TOKEN","team":"Team One","tile_id":"26807","item_id":26809}'
```

Admin undo every remaining contribution for the tile:

```bash
curl -sL -X POST "$URL" -H 'Content-Type: application/json' \
  -d '{"action":"unclaim","admin_token":"PASTE_ADMIN_TOKEN","team":"Team One","tile_id":"26807"}'
```

## Upgrading an existing sheet

For every existing sheet using the original one-item schema:

1. Paste the new `Code.gs` and save.
2. Run `upgradeGroupedTiles` once and approve any permission prompt. It adds and backfills tile/threshold columns without
   deleting rows. Existing items use `required_count=1`; existing claims are marked complete.
3. Confirm the `Attempts` tab now exists; `upgradeGroupedTiles` creates it. Until it does,
   the backend still decides claims correctly but terminal rejections are not replayed, so a
   retry after a lost response can return a different answer.
4. Run `setupSheet` once as well if the sheet's `Attempts` tab was created by an earlier
   `setupSheet` rather than by `upgradeGroupedTiles`. Only that combination left the tab's
   `tile_id` column unformatted, where a tile id with a leading zero is stored as a number.
   Re-running is safe and changes nothing else.
5. Confirm `Config` has an `event_id` and `Claims` has a `late_drop_at` column. Both functions above
   add them when they are missing and never replace a value. Without them everything still works, but
   claims are not tied to an event and none are accepted after `event_end`.
6. Run `scrubLegacySensitiveData` if the sheet received pre-security-hardening claims.
7. Replace both `token` and `admin_token` if that security scrub was needed.
8. Give participants only the current player token.
9. Delete the retired `account_hash` column from `Claims` if it is there. New rows are written by
   position, so leaving it puts `progress_after` and `completed_tile` under the wrong headers.
10. Delete the `announce_from_backend` and `discord_webhook` rows from `Config` if they are
   present. The backend no longer reads either one, and leaving a live webhook URL sitting in
   the sheet is a credential you are not using. Rotate that webhook in Discord if it was ever
   populated. Players who relied on backend announcements need Dink configured instead; see
   [`SETUP.md`](../SETUP.md).
11. Deploy a new web-app version and update players to the threshold-capable plugin build
   together.
   The `/exec` URL stays the same.

`Attempts` grows by at most one row per rejected drop, so it stays far smaller than `Claims`
for a normal event. [`startNewEvent`](#starting-a-new-event) archives and clears it with `Claims`
when you reuse the sheet for another event.

Before raising `required_count` on a previously used tile, verify the existing contribution
rows represent distinct item ids and reconcile any legacy conflicts. Always keep the same
required count on every option row.

### Repairing invalid Claims rows

`Claims` is the correction surface, so it is also where a mistyped edit does damage. Tile
completion is decided by counting contributions, which means a row crediting an unrelated item
would otherwise complete a tile and award points that nobody earned.

Every board and claim request now validates `Claims` against `Items` and fails with the
offending row number rather than counting it:

- `Claims row 7 credits tile_id "..." , which is not in Items` — the tile was renamed or
  deleted in `Items` while its contributions remained.
- `Claims row 7 credits item_id 4151 to tile_id "...", which does not list that item as an
  option` — the item belongs to a different tile, or was removed from this tile's options.
- `multiple Claims rows for team ... (Claims row 7)` — the same item is credited twice to one
  team and tile.
- `claim_id appears more than once: ... (Claims row 7)` — a copied row kept its claim id.

Only ids are checked. `tile_name` and `item_name` are historical display text and are expected
to differ once you rename something; old claims keep the name recorded when they were made.

While any row is invalid the event is effectively frozen: board loads and new claims both
fail. Repair it one of two ways:

- Restore the missing tile or option in `Items`, if the row is legitimate and `Items` is what
  changed. This is usually right when you renamed or reorganized tiles mid-event.
- Remove the contribution with [**Bingo → Correct claims…**](#correcting-claims) or an admin
  `unclaim` (see the smoke tests above). Both work even while other rows fail validation and are the
  supported way to delete an orphan.

The `Leaderboard` tab shows the same check in **Claims integrity** next to the team table, so
you can spot the problem without reading an error response. Players see the reason in the
sidebar, and the plugin keeps the claim and retries it, so a drop during the repair still lands.

## Trust model

The player `token` is a shared event credential. Every participant needs it, so it stops
drive-by posts but not a determined participant. The `/exec` URL alone does not authorize a
board lookup or claim.

A `Claims` row without a matching Dink screenshot is not proof of a drop: any token holder can
send a claim for any rostered RSN, and the backend cannot check that the loot happened. See
[what a claim proves](../README.md#what-a-claim-proves). `verification_code` helps match a
screenshot to the event. It is shown to every player, so it is not a credential and proves nothing
on its own.

The mitigations are visibility and reversibility:

- `Audit` records operational claim/unclaim fields but allowlists out tokens and webhook URLs.
- `Attempts` records terminal rejections against their claim id so retries are stable. It
  holds the same class of operational fields and never a credential.
- `Claims` records each distinct contribution's logical tile, actual item, normalized RSN,
  source, claim id, progress-after value, completion flag, and timestamp; it does not receive
  a RuneLite account hash.
- Request strings are stored as text. A `source`, `itemName`, or `rsn` that starts with `=`,
  `+`, `-`, or `@` cannot run as a formula in this spreadsheet. A `claimId` is always stored as
  text, and one that is not letters, digits, and hyphens is refused.
- `admin_token` is organizer-only and enables item-level or whole-tile unclaim.
- The backend makes no outbound requests.
  [Webhook storage](../SECURITY.md#credential-boundaries).

### Unauthenticated traffic

The deployment must be published as *Who has access: **Anyone***, because players authenticate
with the event token in the request body rather than with a Google account. Anyone who learns
the `/exec` URL can therefore send requests without knowing any token.

Requests that fail authentication — a wrong `token` on a board or claim request, or a wrong
`admin_token` on an unclaim — are rejected **without writing to the spreadsheet**. They append
no `Audit` row, take no script lock, and leave `Claims` untouched. Otherwise a stranger with
only the URL could grow the sheet, exhaust the daily write quota, and contend for the lock
with real claims during a drop burst.

Those attempts are still counted out-of-band, in a script cache keyed by a coarse time bucket
that expires on its own, and one generic line per bucket is written to the Apps Script
execution log. The attempted credential, the caller, and the request body are never recorded.
Check **Executions** in the Apps Script editor if players report `bad_token`; a burst there
usually means the distributed event token no longer matches `Config`.

Authenticated rejections — `bad_request`, `event_changed`, `event_closed`, `not_on_team`, `not_on_board`, and
`duplicate` — are still audited, up to the claim cap below, because they come from someone who already holds the
event token and are the rejections an organizer actually needs to investigate.

Counting these attempts does not limit them. Apps Script offers no way to throttle a public
web app, so the remaining exposure is request volume against Google's own quotas for the
deployment. Rotating `token` does not help, since these requests never present a valid one.
If a URL is being abused, create a new deployment (which issues a new `/exec` URL) and
redistribute it.

### Claim cap

Someone who does hold the event token can append rows, so claims are capped at **30 new claims
per player every 10 minutes**. The windows are fixed, not rolling. A claim over the cap returns
`{"status":"error","error":"rate_limited","retryable":false}`, takes no script lock, and writes
nothing to the sheet, including `Audit`. The first refusal in each window writes one generic line
to the Apps Script execution log.

- Names that are not on the `Teams` tab share one allowance, so inventing names does not get
  around the cap.
- Retries of a claim that was let through are not counted again, up to 8 attempts, so a retry
  after a lost response still replays the original outcome.
- The plugin keeps a refused claim and tries again in a later window. It saves at most 25 claims, so a
  full queue fits in one window after an outage.
- Malformed claims count, because each one is audited.
- The counters live in the script cache and are approximate: simultaneous requests can slightly
  exceed the cap. If the cache is unavailable, claims go through.

The cap limits damage; it does not prove who is calling. Anyone with the event token can send
claims under another player's name and use up that player's allowance. If that happens, rotate
`token` and redistribute it. A drop refused by the cap is not recorded until a retry gets through.

To change the limit, edit `CLAIM_CAP` and `CLAIM_CAP_WINDOW_MS` at the top of `Code.gs` and
redeploy.
