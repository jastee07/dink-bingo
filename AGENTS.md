# AGENTS.md

## Project purpose

Bingo with Dink Notifications is a Java 11 RuneLite Plugin Hub plugin. It detects bingo-board loot from
RuneLite events, asks a deployed Google Apps Script to atomically claim the tile, and posts
a `PluginMessage("dink", "notify", ...)` only when the backend accepts the claim, meaning it
returns `claimed` for a completed tile or `progress` for a credited contribution. Dink owns
the Discord webhook POST and screenshot capture.

Do not turn this into a Dink fork or post directly to Discord from the plugin. Keeping the
sheet authoritative prevents duplicate claims; keeping screenshot delivery in Dink preserves
the normal Dink configuration and capture behavior.

## Start here

| Symptom | Start with | First regression check |
| --- | --- | --- |
| Slow backend stalls other work | [BingoClient](src/main/java/dinkbingo/BingoClient.java) | `./gradlew test --tests 'dinkbingo.BingoClientTest.doesNotHoldTheSharedSchedulerThreadWhileARequestIsInFlight'` |
| Stale board or response after logout | [BingoPlugin](src/main/java/dinkbingo/BingoPlugin.java) | `./gradlew test --tests 'dinkbingo.BingoPluginLifecycleTest'` |
| Queued claim is lost, sent twice, or never retried | [PendingClaims](src/main/java/dinkbingo/PendingClaims.java) | `./gradlew test --tests 'dinkbingo.PendingClaimsTest'` |
| Eligible drop never claims or is deduplicated incorrectly | [BingoDetector](src/main/java/dinkbingo/BingoDetector.java) | `./gradlew test --tests 'dinkbingo.BingoDetectorTest'` |
| Missing or incorrect Dink announcement | [BingoAnnouncer](src/main/java/dinkbingo/BingoAnnouncer.java) | `./gradlew test --tests 'dinkbingo.BingoAnnouncerTest'` |
| Wrong contribution, replay, or unclaim result in the Sheet | [Apps Script](backend/Code.gs) | `node backend/Code.test.js` |

Use the focused check first, then run the commands under [Safe workflow](#safe-workflow)
for changes that cross the Java, Apps Script, or Dink boundary. Record a logged-in test
with a reversible test tile separately when the change affects the Dink handoff.

## Repository map

- `src/main/java/dinkbingo/BingoPlugin.java`: RuneLite subscriptions and lifecycle wiring.
- `BingoDetector.java`: canonicalization, board matching, and in-flight/resolved dedupe.
- `BingoClient.java`: Apps Script board/claim HTTP client and retry behavior.
- `PendingClaims.java`, `PendingClaim.java`, `ClaimOutcome.java`: the saved queue every claim goes
  through until the backend decides it. `PendingClaimsView.java` lists it in the sidebar.
- `DropPictures.java`: a picture of each drop, saved on the player's computer only if its claim has to
  wait. Dink's external message has no field for an image, so it cannot be part of the post.
- `BingoAnnouncer.java`: Dink external-plugin payload; this is the screenshot/Discord boundary.
- `BingoPanel.java`: sidebar board, refresh control, the local search/filter/sort strip, and
  the readiness report view.
- `SystemCheck.java`, `SystemStatus.java`, `BackendUrlState.java`: the pre-event readiness
  report. `SystemStatus` is an immutable snapshot of what the plugin already knows and
  `SystemCheck` turns it into rows; both are pure and free of Swing. Read-only by
  construction: `SystemStatus` carries no URL or token, so no row can put either on screen.
- `PanelSection.java`, `TeamActivity.java`, `TeamStandings.java`: the sidebar's tabs and the data behind them. Every tab
  is drawn by the same render from the same board snapshot; none of them fetches anything.
- `EventInfo.java`: which event a board belongs to and the protocol version. `API_VERSION` here and
  in `Code.gs` name the same messages; change them together.
- `BoardFilter.java`, `BoardProgressFilter.java`, `BoardSort.java`: how the sidebar narrows and
  orders the rows. A view over the immutable board only; nothing here may affect claim
  eligibility or backend state.
- `BingoConfig.java`: user-facing connection, detection, and announcement settings.
- `BingoErrors.java`: the one mapping from a backend `error` value to player-facing wording,
  shared by the sidebar and the claim chat line so the two cannot drift.
- `BingoResponses.java`, `BingoBoard.java`, `BingoItem.java`, `BoardResult.java`: wire and view models.
- `src/test/java/dinkbingo/`: focused JUnit/Mockito tests plus the side-loaded client main.
- `backend/Code.gs`: Apps Script backend and spreadsheet schema, plus the organizer's editor-only
  functions: `setupSheet`, `validateEvent`, `startNewEvent`, `importBoard`, `correctClaims`, and the upgrade
  helpers.
- `backend/README.md`: organizer deployment and destructive claim smoke tests.
- `SETUP.md`: event/player runbook and coverage limits.
- `run-dev.sh`: builds and launches a side-loaded RuneLite client.
- `jagex-dev.sh`: launches the dev client after RuneLite's official saved-credential setup.

`/Users/jake/src/DinkPlugin` is a useful adjacent checkout for verifying the current external
message contract, but it is a separate project. Do not edit it unless the task explicitly
requires a Dink change.

## Branches

`develop` is the integration branch. Open pull requests against it, not against `main`.

`main` is reserved as the release branch and takes merges from `develop`, never directly from a
feature branch. Do not retarget a pull request at `main` without being asked to.

CI runs on every pull request whatever its base, and on pushes to both `main` and `develop`, so
work that lands on the integration branch is still covered.

## Safe workflow

Run the same commands as [CI](.github/workflows/ci.yml) from the repository root.
CI uses Java 11 for the Gradle build.

```bash
node backend/Code.test.js
./gradlew clean test jar --no-daemon
```

The backend suite needs no network and no deployment: it loads `backend/Code.gs` into a Node
`vm` context with the Apps Script services stubbed out. Nothing in it touches a real
spreadsheet. A change to `Code.gs` is not verified by `./gradlew test`, which does not read
that file at all.

The Gradle wrapper stays on 8.x. Gradle 9 requires a JVM of 17 or later to run, and the
Plugin Hub builds this plugin on Java 11, so a 9.x wrapper cannot build here no matter what
the local JDK is. Dependabot is configured to skip major wrapper bumps for this reason; do
not raise the wrapper to 9.x, and do not "fix" the resulting failure by bumping CI's JDK,
which leaves the Plugin Hub build broken while turning CI green.

The build intentionally excludes `mavenLocal()`; do not add it. A stale local RuneLite module
can shadow Maven Central and break native dependency resolution.

For manual client testing:

```bash
./run-dev.sh
```

For a Jagex Account, follow the credential setup printed by:

```bash
./jagex-dev.sh
```

Never ask for a legacy RuneScape username/password. Never print, inspect, copy, or commit
`~/.runelite/credentials.properties`; remove it when development is finished.

## Test and debug boundaries

Unit tests must use mocks or `MockWebServer`; they must not call a deployed Apps Script or a
real Discord webhook. Add regression coverage for changes to claim status handling, replay
suppression, retry identity, URL types, and the Dink payload.

The sidebar's **Test Dink** button posts a non-claiming `PluginMessage("dink", "notify", ...)`
over the same url selection and screenshot flag as a real announcement. It is the
non-destructive way to verify the Dink handoff: it must never call the backend, never carry an
item, tile or team, and never report delivery, because Dink acknowledges nothing.

The sidebar's **System check** button reports the setup and changes nothing. It must stay a
read: the only request it may make is the ordinary board fetch, it must never claim a tile or
write a `Claims` or `Audit` row, and it must never display the backend URL or the event token.
A check that could not run reports `NOT_CHECKED`; reporting it as `READY` recreates the false
confidence the view exists to remove.

Use a reversible test tile and team when manually verifying screenshot/webhook integration.
Before making the test claim:

1. Use a throwaway Discord channel/webhook when possible.
2. Enable Dink's **External Plugin Requests > Enable External Plugin Notifications**.
3. Leave Dink's **External Plugin Requests > Send Image** at `Requested` or `Always`.
4. Configure either this plugin's override, Dink's external override, or Dink's primary URL.
5. Be logged in if screenshot capture is being verified.

The curl examples in `backend/README.md` are not read-only except `ping` and `board`.
Claim, replay, concurrency, and unclaim requests mutate the deployed sheet and may trigger a
live event's Claims and Audit rows. Do not run them against a live event without explicit
authorization and a reversible test tile/team.

## Invariants to preserve

- Announce only an accepted outcome, meaning `claimed` or `progress`; never announce
  `duplicate`, `not_on_team`, `not_on_board`, `event_closed`, or errors. A replay returned
  to the original in-flight client operation is announced because the earlier HTTP response was
  lost and therefore never reached Dink.
- Reuse the same `claimId` across retries. One `claimId` names one logical operation, and its
  outcome must not change between attempts: accepted contributions replay from `Claims`,
  terminal rejections from `Attempts`.
- A claim carries the `event_id` of the board it matched, and the backend refuses any other one.
  `event_id` is public: never use a credential as one, and never return a Config value to players
  without the credential check in `eventIdOf` or `publicConfigText`.
- An older client must keep working with a newer backend, and the reverse. New fields are optional
  on both sides; ending support for a version is `MIN_CLIENT_API_VERSION`, not a missing field.
- Every claim is saved before its first request and leaves the queue only when the plugin has
  announced or reported a decision, or the player discards it. A saved claim never holds a token,
  the backend URL, or text the backend chose.
- A queued claim is sent only for the player who got the drop, only after a board for the same
  `event_id` has loaded. A claim with no event id is never saved.
- After `event_end`, a claim is accepted only for this event, within `late_claim_hours`, with a
  reported drop time inside the window. The time comes from the player's computer, so the row must
  stay marked in `late_drop_at`. While the event is open the reported time is not used.
- Keep Apps Script mutations under `LockService.getScriptLock()`.
- Everything in the board response is readable by anyone with the event token. List returned fields
  one by one, bound every list, and never return a claim id, source, or `Audit` or `Config` value.
- Never store event tokens, admin tokens, webhook URLs, or account hashes in Claims, Attempts,
  or Audit.
- Never call `UrlFetchApp` from the backend. Announcements belong to the client, which is the
  only side that can screenshot the drop.
- Never make an organizer function reachable from `doGet` or `doPost`. `validateEvent` writes only
  to its own `Validation` tab and never reports a Config value.
- `startNewEvent` clears nothing until every archive copy has been compared with its original, and
  holds the script lock for longer than `LOCK_TIMEOUT_MS` after replacing the tokens. Claims check
  the token before they wait for the lock, so a shorter hold lets an old drop into the new event.
- `applyBoardImport` backs up `Items`, writes old and new rows in one call, and keeps the script lock
  for longer than `LOCK_TIMEOUT_MS` afterwards. Claims read `Items` before they wait for the lock, so
  a clear-then-write or a shorter hold lets a claim be decided against an empty or old board.
- The admin endpoint and the corrections sidebar both remove claims through `planUnclaim` and
  `unclaimLocked`. The sidebar confirms before taking the lock, because a dialog releases it, then
  plans again and refuses if the result is no longer what was confirmed.
- Show sheet values in the organizer pages with `textContent` only. Claim fields come from players.
- When a request-path validation rule changes, update the matching `inspect*` function in `Code.gs`.
- Canonicalize item IDs before matching.
- Preserve the raw RuneLite loot-event paths and per-item dedupe; Dink's own loot thresholds
  must not control bingo detection.
- Keep secrets out of logs, tests, documentation examples, and commits.
- Update `README.md`, `SETUP.md`, backend docs, and tests when behavior or operator steps change.

## Verification expectations

For ordinary Java changes, run `./gradlew test`. For anything in `backend/`, run
`node backend/Code.test.js`; the two suites share no code and neither covers the other. For
integration changes, also side-load the client and claim a reversible test tile with a test
webhook. A successful unit test proves the payload is posted to RuneLite's event bus; only
the manual claim proves Dink accepted it, captured an image, and Discord received the
multipart webhook.

The backend's leaderboard assertions run `setupLeaderboard` against a recording sheet and
read the formulas back, so they hold however a formula is assembled. Assert on what an
organizer would get, not on the source text of `Code.gs`.
