package dinkbingo;

import com.google.inject.Provides;
import dinkbingo.BingoResponses.ClaimResponse;
import lombok.extern.slf4j.Slf4j;
import net.runelite.api.ChatMessageType;
import net.runelite.api.Client;
import net.runelite.api.GameState;
import net.runelite.api.NPC;
import net.runelite.api.events.ChatMessage;
import net.runelite.api.events.GameStateChanged;
import net.runelite.client.callback.ClientThread;
import net.runelite.client.chat.ChatMessageManager;
import net.runelite.client.chat.QueuedMessage;
import net.runelite.client.config.ConfigManager;
import net.runelite.client.eventbus.Subscribe;
import net.runelite.client.events.ConfigChanged;
import net.runelite.client.events.NpcLootReceived;
import net.runelite.client.events.PlayerLootReceived;
import net.runelite.client.events.ServerNpcLoot;
import net.runelite.client.plugins.Plugin;
import net.runelite.client.plugins.PluginDescriptor;
import net.runelite.client.plugins.loottracker.LootReceived;
import net.runelite.client.ui.ClientToolbar;
import net.runelite.client.ui.NavigationButton;
import net.runelite.client.ui.overlay.OverlayManager;
import net.runelite.client.util.ColorUtil;
import net.runelite.client.util.ImageUtil;
import net.runelite.http.api.loottracker.LootRecordType;

import javax.inject.Inject;
import java.awt.Color;
import java.awt.image.BufferedImage;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

@Slf4j
@PluginDescriptor(
    name = "Bingo with Dink Notifications",
    description = "Claims bingo tiles on a shared board when you get the drop, and announces via Dink",
    tags = {"bingo", "dink", "loot", "clan", "event", "collection", "discord"}
)
public class BingoPlugin extends Plugin {

    @Inject
    private Client client;

    @Inject
    private ClientThread clientThread;

    @Inject
    private ClientToolbar clientToolbar;

    @Inject
    private ChatMessageManager chatMessageManager;

    @Inject
    private ScheduledExecutorService executor;

    @Inject
    private BingoConfig config;

    @Inject
    private BingoClient bingoClient;

    @Inject
    private BingoDetector detector;

    @Inject
    private BingoAnnouncer announcer;

    @Inject
    private BingoPanel panel;

    @Inject
    private OverlayManager overlayManager;

    @Inject
    private BingoVerificationOverlay verificationOverlay;

    private NavigationButton navButton;
    private ScheduledFuture<?> refreshTask;
    private final AtomicLong lifecycleGeneration = new AtomicLong();
    private final AtomicLong refreshGeneration = new AtomicLong();
    private final Object refreshStateLock = new Object();
    private volatile boolean active;
    private boolean refreshInFlight;
    private boolean refreshPending;
    private long inFlightLifecycle;
    private long inFlightRefresh;
    private volatile BingoBoard currentBoard = BingoBoard.EMPTY;
    private volatile boolean boardLoaded;

    @Provides
    BingoConfig provideConfig(ConfigManager configManager) {
        return configManager.getConfig(BingoConfig.class);
    }

    @Override
    protected void startUp() {
        active = true;
        lifecycleGeneration.incrementAndGet();
        refreshGeneration.incrementAndGet();
        synchronized (refreshStateLock) {
            refreshInFlight = false;
            refreshPending = false;
            inFlightLifecycle = 0;
            inFlightRefresh = 0;
        }
        currentBoard = BingoBoard.EMPTY;
        boardLoaded = false;
        detector.setClaimListener(this::onClaimResolved);
        detector.setClaimUnresolvedListener(this::onClaimUnresolved);
        overlayManager.add(verificationOverlay);

        BufferedImage icon = ImageUtil.loadImageResource(getClass(), "/bingo_icon.png");
        navButton = NavigationButton.builder()
            .tooltip("Bingo with Dink Notifications")
            .icon(icon)
            .priority(7)
            .panel(panel)
            .build();
        clientToolbar.addNavigation(navButton);

        panel.setRefreshHandler(this::refreshBoard);
        panel.setTestHandler(this::sendDinkTest);
        // The panel outlives a plugin restart, so filters from the previous run would
        // silently narrow the first board of this one.
        panel.clearFilters();
        if (bingoClient.isConfigured()) {
            panel.renderLoading();
        } else {
            renderBoard(BingoBoard.EMPTY, false);
        }

        scheduleRefresh();
        refreshBoard();
    }

    @Override
    protected void shutDown() {
        active = false;
        lifecycleGeneration.incrementAndGet();
        refreshGeneration.incrementAndGet();
        synchronized (refreshStateLock) {
            refreshPending = false;
        }
        if (refreshTask != null) {
            refreshTask.cancel(false);
            refreshTask = null;
        }
        if (navButton != null) {
            clientToolbar.removeNavigation(navButton);
        }
        navButton = null;
        overlayManager.remove(verificationOverlay);
        panel.setRefreshHandler(() -> {
        });
        panel.setTestHandler(() -> {
        });
        detector.setClaimListener((response, source) -> {
        });
        detector.setClaimUnresolvedListener(itemName -> {
        });
        detector.reset();
        // The panel outlives a plugin restart, so a timestamp left behind would describe a
        // board from the previous run.
        panel.resetFreshness();
    }

    // ------------------------------------------------------------------
    // board lifecycle
    // ------------------------------------------------------------------

    private void scheduleRefresh() {
        if (refreshTask != null) {
            refreshTask.cancel(false);
        }
        if (!active) {
            return;
        }
        long minutes = Math.max(1, config.refreshMinutes());
        refreshTask = executor.scheduleWithFixedDelay(
            this::refreshBoard, minutes, minutes, TimeUnit.MINUTES);
    }

    void refreshBoard() {
        if (!active) {
            return;
        }
        long lifecycle = lifecycleGeneration.get();
        long refresh = refreshGeneration.incrementAndGet();
        clientThread.invokeLater(() -> beginRefresh(lifecycle, refresh));
    }

    private void beginRefresh(long lifecycle, long requestedRefresh) {
        if (!isCurrent(lifecycle) || requestedRefresh != refreshGeneration.get()) {
            return;
        }
        if (!bingoClient.isConfigured()) {
            currentBoard = BingoBoard.EMPTY;
            boardLoaded = false;
            detector.reset();
            panel.resetFreshness();
            renderBoard(BingoBoard.EMPTY, false);
            return;
        }
        if (client.getGameState() != GameState.LOGGED_IN || client.getLocalPlayer() == null) {
            return;
        }

        String rsn = client.getLocalPlayer().getName();
        long fetchRefresh;
        synchronized (refreshStateLock) {
            if (refreshInFlight) {
                refreshPending = true;
                return;
            }
            refreshInFlight = true;
            fetchRefresh = refreshGeneration.get();
            inFlightLifecycle = lifecycle;
            inFlightRefresh = fetchRefresh;
        }

        panel.markRefreshing();
        bingoClient.fetchBoard(rsn).whenComplete((result, error) ->
            finishRefresh(lifecycle, fetchRefresh, result, error));
    }

    private void finishRefresh(long lifecycle, long fetchRefresh, BoardResult result, Throwable error) {
        boolean rerun;
        synchronized (refreshStateLock) {
            if (!refreshInFlight
                || inFlightLifecycle != lifecycle
                || inFlightRefresh != fetchRefresh) {
                return;
            }
            refreshInFlight = false;
            rerun = refreshPending;
            refreshPending = false;
        }

        if (isCurrent(lifecycle) && fetchRefresh == refreshGeneration.get()) {
            if (error == null && result != null && result.isSuccess()) {
                BingoBoard board = result.getBoard();
                currentBoard = board;
                boardLoaded = true;
                // Re-enables detection if an earlier refusal suspended it.
                detector.setBoard(board);
                // Only reached for a lifecycle-current refresh, so a stale completion from an
                // older request can never move the timestamp forward.
                panel.markRefreshSucceeded();
                renderBoard(board, true);
            } else {
                // A reason only exists when the backend answered and refused. Everything
                // else really is a failed round trip, which is what the generic message says.
                String backendError = result == null ? null : result.getBackendError();
                if (backendError != null) {
                    // An explicit refusal -- a rotated token, a redeployed script, a broken
                    // sheet -- means the backend will not honour this client as it stands.
                    // Keeping the old board on screen and still submitting drops against it
                    // hides the reason behind a board that looks current and produces claims
                    // that cannot succeed. Stop detecting and say so; the rows stay as
                    // reference, labelled.
                    detector.setDetectionEnabled(false);
                    if (boardLoaded) {
                        panel.renderStale(currentBoard, true, config.boardView(),
                            config.hideCompletedTiles(), backendError);
                    } else {
                        panel.renderLoadError(backendError);
                    }
                } else if (boardLoaded) {
                    // The rows stay exactly as they are -- the board is probably still correct
                    // and the next drop may well get through -- but they are no longer
                    // confirmed current, and saying so is the whole point.
                    panel.markRefreshFailed();
                } else {
                    panel.renderLoadError();
                }
            }
        }
        if (rerun && active) {
            refreshBoard();
        }
    }

    private boolean isCurrent(long lifecycle) {
        return active && lifecycle == lifecycleGeneration.get();
    }

    @Subscribe
    public void onGameStateChanged(GameStateChanged event) {
        if (event.getGameState() == GameState.LOGGED_IN) {
            // The local player is not populated the instant the state flips.
            refreshBoard();
        } else if (event.getGameState() == GameState.LOGIN_SCREEN) {
            refreshGeneration.incrementAndGet();
            currentBoard = BingoBoard.EMPTY;
            boardLoaded = false;
            detector.reset();
            panel.resetFreshness();
            if (bingoClient.isConfigured()) {
                panel.renderLoading();
            }
        }
    }

    @Subscribe
    public void onConfigChanged(ConfigChanged event) {
        if (!BingoConfig.GROUP.equals(event.getGroup())) {
            return;
        }
        if ("refreshMinutes".equals(event.getKey())) {
            scheduleRefresh();
        }
        if ("backendUrl".equals(event.getKey()) || "eventToken".equals(event.getKey())) {
            currentBoard = BingoBoard.EMPTY;
            boardLoaded = false;
            detector.reset();
            panel.resetFreshness();
            // A different backend or token is a different event. A search left over from the
            // old board would present the new one as empty.
            panel.clearFilters();
            if (bingoClient.isConfigured()) {
                panel.renderLoading();
            }
            refreshBoard();
        } else if (("boardView".equals(event.getKey())
            || "hideCompletedTiles".equals(event.getKey())) && boardLoaded) {
            renderBoard(currentBoard, true);
        }
    }

    private void renderBoard(BingoBoard board, boolean configured) {
        panel.render(board, configured, config.boardView(), config.hideCompletedTiles());
    }

    // ------------------------------------------------------------------
    // Dink test
    // ------------------------------------------------------------------

    /**
     * Posts a test notification so a player can find a broken Dink setup before the event
     * instead of on their first real drop.
     * <p>
     * Deliberately independent of the board: it never calls the backend, so it works with no
     * team, a closed event, an unreachable backend, or no backend configured at all, and it
     * cannot create a Claims or Audit row.
     * <p>
     * The chat line stops at "handed to Dink" on purpose. Nothing acknowledges the message,
     * so claiming delivery here would rebuild the false confidence this feature exists to
     * remove.
     */
    private void sendDinkTest() {
        if (!active) {
            return;
        }
        long lifecycle = lifecycleGeneration.get();
        clientThread.invokeLater(() -> {
            if (!isCurrent(lifecycle)) {
                return;
            }
            announcer.announceTest();
            sendChatMessage("Bingo: test notification handed to Dink. Dink does not confirm "
                + "delivery \u2014 check Discord to be sure it arrived.");
        });
    }

    // ------------------------------------------------------------------
    // detection
    // ------------------------------------------------------------------

    @Subscribe
    public void onServerNpcLoot(ServerNpcLoot event) {
        detector.onLoot(event.getItems(), event.getComposition().getName());
    }

    @Subscribe
    public void onNpcLootReceived(NpcLootReceived event) {
        NPC npc = event.getNpc();
        detector.onLoot(event.getItems(), npc.getName());
    }

    @Subscribe
    public void onPlayerLootReceived(PlayerLootReceived event) {
        if (!config.includePlayerLoot()) {
            return;
        }
        detector.onLoot(event.getItems(), event.getPlayer().getName());
    }

    @Subscribe
    public void onLootReceived(LootReceived event) {
        // PK loot is gated behind its own config setting and arrives via PlayerLootReceived.
        if (event.getType() == LootRecordType.PLAYER) {
            return;
        }
        // Everything else is accepted, including LootRecordType.NPC. That overlaps with
        // ServerNpcLoot/NpcLootReceived above, but the detector dedupes per item id, and
        // upstream has historically moved individual bosses (Gauntlet, Whisperer, Araxxor)
        // between these events — a missed tile is far worse than a redundant event.
        detector.onLoot(event.getItems(), event.getName());
    }

    @Subscribe
    public void onChatMessage(ChatMessage event) {
        if (event.getType() != ChatMessageType.GAMEMESSAGE) {
            return;
        }
        detector.onGameMessage(event.getMessage());
    }

    // ------------------------------------------------------------------
    // claim results
    // ------------------------------------------------------------------

    private void onClaimResolved(ClaimResponse response, String source) {
        if (response == null) {
            return;
        }
        long lifecycle = lifecycleGeneration.get();
        clientThread.invokeLater(() -> handleClaimResolved(lifecycle, response, source));
    }

    private void handleClaimResolved(long lifecycle, ClaimResponse response, String source) {
        if (!isCurrent(lifecycle)) {
            return;
        }
        announcer.announce(response, source);

        if (config.chatMessageOnClaim()) {
            sendChatMessage(describe(response));
        }

        // Re-fetch so the panel and the remaining set reflect the new state, including any
        // tiles teammates claimed while we were busy.
        refreshBoard();
    }

    private String describe(ClaimResponse response) {
        String item = response.getItemName() != null ? response.getItemName() : "That item";
        String tile = response.getTileName();
        String claimLabel = tile != null && !tile.equalsIgnoreCase(item) ?
            item + " for the " + tile + " tile" : item;
        switch (response.getStatus()) {
            case BingoResponses.CLAIMED:
                return "Bingo: completed " + claimLabel + " for " + response.getTeam()
                    + " (" + response.getRemaining() + " tiles left).";
            case BingoResponses.PROGRESS:
                return "Bingo: added " + item + " to the " + (tile != null ? tile : item)
                    + " tile for " + response.getTeam() + " (" + response.getProgress()
                    + "/" + response.getRequired() + ").";
            case BingoResponses.DUPLICATE:
                return response.isComplete()
                    ? "Bingo: the " + (tile != null ? tile : item) + " tile is already complete."
                    : "Bingo: " + item + " is already credited to the "
                        + (tile != null ? tile : item) + " tile.";
            case BingoResponses.NOT_ON_TEAM:
                return "Bingo: your RSN is not on the Teams tab, so nothing was claimed.";
            case BingoResponses.EVENT_CLOSED:
                return "Bingo: the event is not currently open, so nothing was claimed.";
            case BingoResponses.NOT_ON_BOARD:
                return "Bingo: " + item + " is not on the board.";
            default:
                // Every backend failure arrives with status "error", so switching on status
                // alone told the player nothing. The reason is in the error field, and its
                // wording is shared with the sidebar so the two cannot drift apart.
                return BingoErrors.describeClaimError(response.getError());
        }
    }

    /**
     * No usable response ever arrived for a submitted claim.
     * <p>
     * The drop stays unresolved, so a later drop of the same item will try again, but the
     * player was previously told nothing at all. Deliberately not announced: the sheet never
     * recorded anything, so there is nothing to put in Discord.
     */
    private void onClaimUnresolved(String itemName) {
        long lifecycle = lifecycleGeneration.get();
        clientThread.invokeLater(() -> {
            if (!isCurrent(lifecycle)) {
                return;
            }
            if (config.chatMessageOnClaim()) {
                sendChatMessage(BingoErrors.describeUnresolvedClaim(itemName));
            }
        });
    }

    private void sendChatMessage(String message) {
        chatMessageManager.queue(QueuedMessage.builder()
            .type(ChatMessageType.CONSOLE)
            .runeLiteFormattedMessage(ColorUtil.wrapWithColorTag(message, new Color(0x00, 0xB0, 0x50)))
            .build());
    }
}
