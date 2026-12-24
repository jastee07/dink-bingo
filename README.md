# Bingo with Dink Notifications

[![CI](https://github.com/jastee07/dink-bingo/actions/workflows/ci.yml/badge.svg)](https://github.com/jastee07/dink-bingo/actions/workflows/ci.yml)

A RuneLite plugin for clan bingo events. When you get a drop that's on your team's board, it
atomically claims the tile on a shared Google Sheet—even if two teammates get it at the same
moment—and asks Dink to announce it to Discord with a screenshot.

It is a **companion** to [Dink](https://github.com/pajlads/DinkPlugin), not a fork. Install
both from the Plugin Hub; Dink keeps updating independently.

```
Bingo with Dink Notifications  ──(1) POST contribution ──▶  Apps Script ──▶  Google Sheet  (decides what counts)
            ◀─(2) progress / claimed / duplicate ─┘
            │
            └─(3) accepted progress or completion:
                   PluginMessage("dink","notify") ──▶ Dink ──▶ Discord
                                                       (embed + screenshot)
```

## Why the sheet decides and the client announces

The sheet is the only thing allowed to credit an item or complete a tile, so the same item
cannot count twice no matter how many clients are running. But the *announcement* is fired
from the client, because the backend can't take a screenshot of your game. You get central
deduplication and a screenshot to check each accepted contribution against.

The sheet decides what counts, but it does not verify that a drop happened. It records what
clients report. See [what a claim proves](#what-a-claim-proves).

## Setup

**[SETUP.md](SETUP.md) is the runbook** — organizer steps, player steps, exactly what is and
isn't detected, and a troubleshooting table. The summary below is the short version.

### 1. The board

Follow [`backend/README.md`](backend/README.md): create a Sheet, paste
[`backend/Code.gs`](backend/Code.gs), run `setupSheet`, fill in the `Items` and `Teams` tabs
(or [import the board](backend/README.md#importing-a-board) from CSV or JSON),
run `validateEvent` to check them, and deploy as a web app. Keep the `/exec` URL and the
`token`. The generated `Leaderboard` tab shows each team's completed count, earned points, remaining tiles, remaining points, and a
tile-by-team progress matrix; it is a derived view and never decides whether a contribution
succeeds.

If you configure `event_start` / `event_end`, first set **File → Settings → Time zone** on the
spreadsheet. Use real Sheet date/time cells (recommended), or `yyyy-MM-dd HH:mm` text. That
spreadsheet timezone is authoritative for all players; their local timezones do not affect
claim eligibility. Both boundaries are inclusive, and the backend rejects out-of-window claims
before writing to `Claims`.

Keep the editable Sheet organizer-only. Players receive the `/exec` URL and event token, not
Sheet access. The admin token stays in the organizer-owned `Config` tab.
[Webhook storage](SECURITY.md#credential-boundaries).

To allow public read-only access to the board, use **File → Share → Publish to web** and
select only the `Leaderboard` tab. Share the published URL, not the spreadsheet URL. Google
supports publishing individual tabs, and changes update automatically after a short delay.
Depending on your Google account settings, that page may be public to the web, so only use
this if showing RSNs and team results publicly is acceptable.

Verify it with the `curl` smoke tests in that README **before** configuring the plugin — most
setup problems are deployment permissions, and they're far easier to spot from a terminal.
Existing sheets must follow the
[schema and security upgrade steps](backend/README.md#upgrading-an-existing-sheet) before reuse.
To run another event on the same Sheet, use [`startNewEvent`](backend/README.md#starting-a-new-event).

### 2. Each player

1. Install **Dink** and **Bingo with Dink Notifications** from the Plugin Hub.
2. In Dink: **External Plugin Requests → Enable External Plugin Notifications** must be on,
   and a Discord webhook must be set (either Dink's *Primary Webhook URLs*, its *External
   Webhook Override*, or this plugin's own *Bingo Webhook Override*).
3. In Bingo with Dink Notifications: paste the **Backend URL** and **Event Token**.
4. Press **System check** at the bottom of the sidebar. It reports every link in the chain —
   backend, token, your name on the `Teams` tab, whether the event is open, whether Dink
   and Loot Tracker are running, and whether a **Bingo Webhook Override** will actually be
   used — and names a fix for anything that is wrong. It reads your setup only: no tile is
   claimed and nothing is written to the sheet.
5. Press **Test Dink** at the bottom of the sidebar and confirm the prompt. It posts a
   notification clearly marked as a test, claims nothing, and changes no tile. Nothing
   acknowledges a Dink message, so the plugin only reports that it handed the message over —
   **seeing it in Discord is the verification**. If the override is not a valid HTTPS URL,
   the line under the button says it was not used and Dink's own webhook is what gets the
   message. If it never appears, step 2 is wrong.

The sidebar shows when the board last loaded, so a board that has quietly stopped refreshing
does not look identical to a current one. `Updated 14:32` means it is live, `Refreshing…` that
a fetch is running, and `Last updated 14:32 — refresh failed` that the rows are the last good
board. An explicit refusal from the backend also stops claim detection and says so. A busy
backend (`lock_timeout`) is temporary, so it keeps the board and keeps claiming.

That's it — the player's RSN is matched against the `Teams` tab, so nobody has to pick their
own team in config. The sidebar keeps the team summary and Refresh button visible while long
tile lists scroll underneath them, with the **System check** and **Test Dink** buttons below
them.

### System check

Most event-day failures are configuration spread across RuneLite, this plugin, Dink, the Apps
Script deployment, and the organizer's sheet. Until a drop lands, the only thing the sidebar
could prove was that a board loaded — one link in that chain.

**System check** replaces the board with a readiness report covering all of it. Every row is
derived from state the plugin already holds, and the only network call it makes is the ordinary
board fetch, so running it cannot claim a tile, change the board, or write to the sheet.

| Row | What it answers |
| --- | --- |
| Backend URL | Whether one is set, parses, and uses HTTPS. The URL itself is never shown |
| Backend | Whether the round trip works at all — a refusal still counts as reachable |
| Event token | Whether the backend accepted it |
| Backend version | Whether the deployment and this plugin understand each other, and which one to update if not |
| RuneScape name | The name the backend is asked about |
| Team | The team the `Teams` tab resolved, or that your name is not on it |
| Event | Open or closed |
| Board | How much of it is left, and whether it is still live |
| Claim detection | Whether drops are being submitted |
| Dink | Installed and switched on, with a pointer to its *External Plugin Notifications* setting |
| Loot Tracker | Installed and switched on — without it, chest and casket drops are not seen |

Each row is `ready`, `warning`, `problem`, or not checked, and every warning and problem says
what to do about it. A check that could not run reads as *not checked* and never as one that
passed. Nothing in the report is proof that Discord received anything — only a message
arriving in the channel is, which is what **Test Dink** below it is for.

The headline rides on the button itself, so `System check — 1 problem` is visible from the
board without opening anything.

### When the backend cannot be reached

A drop is saved on your computer before it is sent, so an outage or a closed client does not lose it.
If the first tries fail, the sidebar shows a line such as `1 claim awaiting sync`. Open it
to see each drop, when it happened, and why it is waiting. The plugin retries after a board loads: as
soon as a lost connection returns, otherwise after 1 minute and then at growing intervals up to 15.
**Retry now** and **Refresh** do not wait. **Discard** asks first, then gives up on that drop.

A retry is always the same claim, so a drop the sheet already recorded is never counted twice.

- A claim is only sent for the character that got the drop, and only to the event it belongs to.
- A drop from before the event ended still counts if it arrives within the organizer's
  [late claim period](backend/README.md#late-claims), one hour by default.
- A claim accepted after a delay is announced with its original drop time and labelled. **Its
  screenshot is taken when the claim is accepted, so it may not show the drop.** Dink takes a picture
  when it is told to announce something and cannot be given an earlier one. The plugin therefore also
  takes one at the drop and, if the claim has to wait, saves it on your computer in RuneLite's
  screenshots folder under `Bingo drops`. It is not sent anywhere; show it to the organizer if they
  ask. Turning off **Send Screenshot** turns this off too, and logging out within a few seconds of the
  drop can lose the picture, though not the claim.
- Up to 25 claims are kept. RuneLite writes its settings to disk periodically and when it closes, so
  a crash right after a drop can still lose it.
- With a backend too old to identify its events, claims are kept only until RuneLite closes.

### Finding a tile on a long board

Under the team summary is a **Filters** strip, folded away until you open it. It searches,
filters, and sorts only the rows on screen; it never changes what a drop can claim, so a tile
you have filtered out is still claimed normally when it drops.

| Control | Default | What it does |
| --- | --- | --- |
| Search | *(blank)* | Case-insensitive match against tile names **and** item names, so a boss drop finds the tile it completes. Matching a tile name keeps all of its items |
| Show | All | All, Open, In progress, or Completed tiles |
| Sort | Board order | Board order, Name, Points (highest first), Progress (closest to done first), or Completion (unfinished work first) |
| Only what can still be claimed | off | Hides completed tiles and items your team has already been credited for |
| Clear filters | — | Puts all four back to their defaults |

Board order is the default, and every other order is a stable sort over it, so tiles worth the
same points stay in the order the organizer arranged them. The filters apply the same way in
both board views, and they survive a refresh, so narrowing the list to one boss does not get
thrown away every few minutes. Changing the **Backend URL** or **Event Token** is a different
event, and clears them. So does the organizer starting a new event on the same URL.

When filters hide everything, the sidebar says so rather than showing an empty list, and the
strip reads `Filters — on` even while it is folded away.

### Recent activity

The **Activity** tab above the team summary lists your team's 15 newest contributions, newest
first. It comes with the ordinary board refresh, so it is exactly as current as the tiles.

Each row shows:

- the item, with its icon
- the tile it counted toward, as `Toward` for progress or `Completed` for the item that finished it
- the player credited
- when the sheet recorded it, in your own time zone
- the tile's progress at that point, such as `1/2`

An item the organizer has unclaimed disappears, and the remaining rows are renumbered to match the
tile. The list never includes claim ids, loot sources, rejected claims, or anything from the
`Audit` or `Config` tabs.

The backend picks the team from the `Teams` tab, and a client cannot ask for another one. That is
not a privacy boundary: the event token is shared, and a player name is not proof of identity, so
treat this list as visible to everyone who has the token.

If the tab says recent activity is unavailable, the event's backend is older than this feature and
the organizer needs to [deploy the current `Code.gs`](backend/README.md#setup). Everything else
keeps working.

### Standings

The **Standings** tab ranks every team on the `Teams` tab by points, with completed and remaining
tiles, and marks yours. It also comes with the board refresh.

- A tile's points count only once your team has contributed enough items to complete it. Partial
  progress is worth nothing.
- Teams with equal points share a rank, whatever their tile counts, and the next rank is skipped:
  1, 2, 2, 4. Tied teams are listed by name.
- The totals come from the same `Items` and `Claims` data that decides claims, and match the
  sheet's `Leaderboard` tab, which stays available for spectators.

Everyone with the event token can see every team's name and totals. No player names, tiles, or items
of other teams are included. If the tab says standings are unavailable, the backend needs updating,
as for recent activity.

### Testing the Dink handoff

The plugin can load the board and claim tiles perfectly while Dink delivery is still broken —
Dink not installed, *Enable External Plugin Notifications* off, no webhook set, or a **Bingo
Webhook Override** that isn't a valid HTTPS url. None of that shows up until the first real
drop.

**Test Dink** takes the same path a real announcement does: the same `dink`/`notify` external
message, the same webhook selection, and the same **Send Screenshot** setting, so a successful
test also proves the capture path. It carries no item, tile or team, never calls the backend,
and creates no `Claims` or `Audit` row, so it cannot be mistaken for — or used as — proof of a
drop. It is rate limited to one test every 30 seconds.

## Configuration

| Setting | Default | Notes |
| --- | --- | --- |
| Backend URL | *(blank)* | The HTTPS Apps Script `/exec` URL. **No requests are made until this is set.** Setting it asks for confirmation, because your IP address, RSN, event token, and received items are sent to that server. |
| Event Token | *(blank)* | The `token` from the sheet's `Config` tab |
| Refresh Interval | 5 min | How often the board is re-fetched so teammates' claims appear |
| Board View | Named Tiles | Swap between logical tile names and every possible item still eligible for unfinished tiles |
| Hide Completed Tiles | off | Hide completed tiles, and items your team has already credited, from either view |
| Include Collection Log | on | Also claim from `New item added to your collection log` |
| Include PK Loot | off | Whether items taken from other players can claim a tile |
| Send Screenshot | on | Asks Dink to attach proof; Dink's own *Send Image* policy can still override |
| Show Verification Overlay | off | Keeps the current local date, time, time zone, and bingo code visible in the game view |
| Verification Code (old backends) | *(blank)* | Only used when the event's backend is too old to supply the code; ignored otherwise |
| Bingo Webhook Override | *(blank)* | Send claims to a specific Discord webhook instead of Dink's default. A value that is not HTTPS is ignored, and **System check** says so. Setting it asks for confirmation, because screenshots and your RSN are sent to that Discord URL via Dink. |
| Progress Message | see config | Used for every distinct item accepted before completion |
| Completion Message | see config | Used when a contribution reaches the tile threshold |
| Message tokens | — | `%USERNAME%`, `%ITEM%`, `%TILE%`, `%TEAM%`, `%PROGRESS%`, `%REQUIRED%`, `%REMAINING%`, `%SOURCE%` |
| Game Chat Confirmation | on | Prints the claim result in game so you know it registered |

The sidebar's **System check** and **Test Dink** buttons are not settings: they read the setup
and post a test notification on demand,
using **Send Screenshot** and **Bingo Webhook Override** exactly as a real claim would.

### Screenshot verification overlay

Enable **Show Verification Overlay** before the event. The overlay remains visible in the game view
and shows the player's current local date, time, time zone, and event code, so Dink includes them in
screenshots. The code comes from `verification_code` on the organizer's `Config` tab, so every player
sees the same one and nobody types it. A blank code is shown as `Not configured`, and a code whose
board could not be refreshed is marked as not current.

The overlay is a coordination aid and is not tamper-proof: a screenshot can be edited, and the time
comes from the player's own computer.

## How detection works

Loot is read from RuneLite's own events (`ServerNpcLoot`, `NpcLootReceived`,
`PlayerLootReceived`, `LootReceived`) rather than from Dink's notifications. Dink's broadcasts
are filtered by its minimum-value and rarity settings, so a cheap bingo item would silently
never fire — reading the raw events avoids that trap entirely. **There is no value or rarity
filter anywhere in this plugin.**

`LootReceived` is accepted for every record type except `PLAYER` (which is gated behind
*Include PK Loot* and arrives via `PlayerLootReceived`). That overlaps with the NPC events,
but upstream has moved individual bosses between these events over time, and the per-item
dedupe below makes the overlap free. See [SETUP.md](SETUP.md) for the full coverage table,
including the dependency on the Loot Tracker plugin for non-NPC loot.

Item ids are canonicalized (`ItemManager#canonicalize`) before matching, so noted, placeholder
and equipped variants all resolve to the id on your board.

Three safeguards keep the audit log clean: an in-flight set (RuneLite fires two events for some
NPC kills), the queue of claims without an answer, and resolved item/tile sets. A partial K-of-N response resolves only the contributed
item, so a different accepted option can still advance the tile; completion resolves the whole
tile. Each board refresh reconciles that local state with the authoritative Sheet, including
organizer unclaims.

## Building

```bash
./gradlew test
```

```bash
./gradlew run
```

`run` launches RuneLite with the plugin side-loaded. Install Dink in that client too, and
point the webhook at a throwaway Discord channel while testing.

### Develop with a Jagex Account

Jagex Accounts do not use the legacy login form. Follow RuneLite's development flow. On
macOS, run the configuration command from the ordinary **Terminal** app, not a sandboxed
Codex task terminal. The helper selects Jagex Launcher's bundled RuneLite copy when present;
configuring `/Applications/RuneLite.app` does not affect newer Jagex Launcher installations
that launch their own copy.

1. Run `./jagex-dev.sh --configure`.
2. Add `--insecure-write-credentials` under **Client arguments** and save.
3. Launch RuneLite once through the Jagex Launcher, then close that client.
4. Run `./jagex-dev.sh`.

RuneLite writes a temporary `~/.runelite/credentials.properties` which the side-loaded client
uses automatically. Treat it like a password: do not print, copy, or commit it. Remove the
client argument and delete that file when development is finished. If it may have leaked,
use **End sessions** in RuneScape account settings.

### End-to-end checklist

1. On a 2-of-3 tile, the first distinct option returns `progress` at 1/2, creates one `Claims`
   row, and sends a progress screenshot post.
2. Repeating that same item returns `duplicate` and sends no post.
3. A second distinct option returns `claimed` at 2/2, creates the second contribution row,
   awards the tile's points, and sends a completion screenshot post.
4. A later unused option returns `duplicate` because the tile is complete.
5. Interrupt a response after the Sheet commits → the same `claimId` replay returns the
   original result and the running client sends one Dink request.
6. Block the backend, get a drop, and restart the client → the sidebar shows the waiting claim.
   Unblock it → one `Claims` row, and one post labelled with the original drop time.
7. Set `event_end` between that drop and its delivery → the row has `late_drop_at` and the post says
   *late claim*.
8. Admin unclaim one item → progress decreases; unclaim without `item_id` → all contributions
   are removed and the tile fully reopens after refresh.

### A note on `mavenLocal()`

This build deliberately omits `mavenLocal()`. If a stale copy of a module is cached in
`~/.m2`, Gradle treats it as authoritative and will not fall back to Maven Central for
artifacts that module has since gained — which surfaces as
`Could not find lwjgl-3.3.2-natives-linux-arm64.jar` during `test`. Adding `mavenLocal()`
back will reintroduce that failure on any machine with an old cache.

## Privacy and trust model

The event token is a shared participant credential. Every player needs it; the `/exec` URL
alone does not authorize board access or claims. It stops drive-by posts but not a determined
participant. The mitigations are visibility and reversibility:

- Board lookup sends the player's RSN and event token to the organizer's Apps Script. It returns
  the team's board, its [recent activity](#recent-activity), and every team's
  [standing](#standings).
- Contributions additionally send item id/name, loot source, a random claim id, the time of the
  drop, and the event id the backend gave the board. Both requests carry the message version.
- Until the backend answers, a claim is saved in the RuneLite profile: RSN, item, loot source, drop
  time, claim id, event id, and how often it was tried. Never the event token or backend URL. If you
  sync that profile, RuneLite syncs these with it.
- No RuneLite account hash is collected.
- `Audit` stores only allowlisted operational fields; tokens and webhook URLs are redacted.
- Request strings are stored as text. A loot source, claim id, item name, or RSN starting
  with `=`, `+`, `-`, or `@` cannot run as a formula in the organizer's spreadsheet.
- `admin_token` is organizer-only and enables item-level or whole-tile unclaim. Organizers can make
  the same [corrections](backend/README.md#correcting-claims) from the spreadsheet without it.
- The backend makes no outbound requests.
  [Webhook storage](SECURITY.md#credential-boundaries).

### What a claim proves

**A `Claims` row without a matching Dink screenshot is not proof of a drop.** Anyone with the
event token can send a claim for any rostered RSN and any item on the board, without the plugin
and without a drop. The backend checks the token, roster, board, and event window. It has no way
to check that the loot happened.

The Dink screenshot is the evidence. If prizes or rankings matter, match each `Claims` row to its
Discord post, and ask the player about any row that has none. A missing post is not proof of
cheating either: Dink may be misconfigured, or the client may have closed before the post went out.
The verification code in a screenshot helps you match it to the event, but every player can see it
and a screenshot can be edited.

For a friendly clan event this is the right trade-off. If you need more, move the backend off
Apps Script and issue per-player tokens.

See [SECURITY.md](SECURITY.md) for private vulnerability reporting and credential handling.

## Plugin Hub review

- **Game events.** [BingoPlugin](src/main/java/dinkbingo/BingoPlugin.java) handles RuneLite
  loot and collection-log events that have already occurred. [BingoDetector](src/main/java/dinkbingo/BingoDetector.java)
  canonicalizes item IDs, matches them against the board, and deduplicates claims.
- **Board and claim requests.** **Backend URL** starts blank and carries a data-sharing
  warning. **Event Token** is a secret setting. The usual destination is the organizer's
  Apps Script `/exec` URL. The client accepts any configured HTTPS URL and allows plain HTTP
  on `localhost`, `127.0.0.1`, and `::1` for local development. A board POST sends the
  `board` action, RSN, event token, and message version. A claim POST sends RSN, event token,
  message version, event ID, canonical item ID, item name, loot source, drop time, and a random
  claim ID that stays the same on retries. A claim without an answer is kept in RuneLite's
  configuration, without the token or URL, and retried after a board loads.
  [Settings and warning](src/main/java/dinkbingo/BingoConfig.java) ·
  [HTTP client](src/main/java/dinkbingo/BingoClient.java) ·
  [Request fields](src/main/java/dinkbingo/BingoResponses.java)
- **Dink and Discord.** Accepted `progress` and `claimed` responses produce a RuneLite
  `PluginMessage("dink", "notify", ...)` with item, tile, team, and progress details. The
  **Send Screenshot** setting requests an image. Dink applies its own image policy and
  sends the webhook. Bingo passes any valid HTTPS entries from its secret webhook
  override. With no valid override, Dink uses its own webhook selection. **Test Dink**
  requests a test notification through the same handoff without a board request or claim.
  [Dink payload](src/main/java/dinkbingo/BingoAnnouncer.java) ·
  [Payload tests](src/test/java/dinkbingo/BingoAnnouncerTest.java)

### Preparing a Hub update

1. Read the published commit from the [Hub manifest](https://github.com/runelite/plugin-hub/blob/master/plugins/bingo-with-dink-notifications).
   In the Hub PR, link a source comparison from that commit to the exact proposed release
   SHA. Summarize the user-visible change and any changes to game events, outbound data,
   the Dink handoff, or build dependencies. Identify dev and test dependency changes by scope.
   The plugin uses [standard Hub packaging](runelite-plugin.properties).
2. Keep the candidate focused. If an HTTP fix can ship with its prerequisites and the
   deployed Apps Script, leave unrelated UI changes for a later update. If the candidate
   also changes Apps Script, list the tested plugin SHA and Apps Script version, plus the
   deployment order. Check the installed plugin against the new script and the candidate
   plugin against the current script if either mixed pairing can occur during rollout.
3. Link CI for the candidate SHA and record manual results separately. For a Dink handoff
   change, use a reversible tile and a test webhook to check the Sheet claim and its
   Discord screenshot. Report any outstanding live checks. [RuneLite review guidance](https://github.com/runelite/runelite/wiki/Plugin-Hub-Review) ·
   [Plugin Hub update instructions](https://github.com/runelite/plugin-hub#updating-a-plugin)

## License

[BSD-2-Clause](LICENSE)
