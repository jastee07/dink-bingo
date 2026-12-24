package dinkbingo;

import com.google.gson.Gson;
import dinkbingo.BingoResponses.ClaimResponse;
import net.runelite.api.Client;
import net.runelite.api.GameState;
import net.runelite.api.events.GameStateChanged;
import net.runelite.api.Player;
import net.runelite.client.callback.ClientThread;
import net.runelite.client.chat.ChatMessageManager;
import net.runelite.client.chat.QueuedMessage;
import net.runelite.client.events.ConfigChanged;
import net.runelite.client.events.ProfileChanged;
import net.runelite.client.plugins.Plugin;
import net.runelite.client.plugins.PluginManager;
import net.runelite.client.ui.ClientToolbar;
import net.runelite.client.ui.overlay.OverlayManager;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.mockito.InOrder;
import org.mockito.Mock;
import org.mockito.MockitoAnnotations;

import java.lang.reflect.Field;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotSame;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.atLeastOnce;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class BingoPluginLifecycleTest {

    @Mock
    private Client client;
    @Mock
    private Player player;
    @Mock
    private ClientThread clientThread;
    @Mock
    private ClientToolbar clientToolbar;
    @Mock
    private ChatMessageManager chatMessageManager;
    @Mock
    private ScheduledExecutorService executor;
    @Mock
    private ScheduledFuture<?> refreshTask;
    @Mock
    private BingoConfig config;
    @Mock
    private BingoClient bingoClient;
    @Mock
    private BingoDetector detector;
    @Mock
    private BingoAnnouncer announcer;
    @Mock
    private BingoPanel panel;
    @Mock
    private PluginManager pluginManager;
    @Mock
    private OverlayManager overlayManager;
    @Mock
    private BingoVerificationOverlay verificationOverlay;

    private final FakeConfig savedConfig = new FakeConfig();
    private PendingClaims pendingClaims;
    private BingoPlugin plugin;

    @BeforeEach
    void setUp() throws Exception {
        MockitoAnnotations.openMocks(this);
        plugin = new BingoPlugin();
        inject("client", client);
        inject("clientThread", clientThread);
        inject("clientToolbar", clientToolbar);
        inject("chatMessageManager", chatMessageManager);
        inject("executor", executor);
        inject("config", config);
        inject("bingoClient", bingoClient);
        inject("detector", detector);
        pendingClaims = new PendingClaims(bingoClient, savedConfig.manager, new Gson(),
            mock(DropPictures.class));
        inject("pendingClaims", pendingClaims);
        inject("announcer", announcer);
        inject("panel", panel);
        inject("pluginManager", pluginManager);
        inject("overlayManager", overlayManager);
        inject("verificationOverlay", verificationOverlay);

        when(pluginManager.getPlugins()).thenReturn(Collections.emptyList());
        when(config.refreshMinutes()).thenReturn(5);
        when(config.boardView()).thenReturn(BoardView.NAMED_TILES);
        when(bingoClient.isConfigured()).thenReturn(true);
        when(client.getGameState()).thenReturn(GameState.LOGGED_IN);
        when(client.getLocalPlayer()).thenReturn(player);
        when(player.getName()).thenReturn("Jake");
        doReturn(refreshTask).when(executor)
            .scheduleWithFixedDelay(any(Runnable.class), anyLong(), anyLong(), any());
        doAnswer(invocation -> {
            invocation.<Runnable>getArgument(0).run();
            return null;
        }).when(clientThread).invokeLater(any(Runnable.class));
    }

    /**
     * A board fetch that fails by throwing rather than by completing its future must still
     * release the in-flight marker.
     * <p>
     * The marker is what coalesces concurrent refreshes, so a throw that left it set would
     * make every later refresh -- the timer, the Refresh button, a login, a config change --
     * decide a fetch was already outstanding and do nothing. The board would stop updating
     * for the rest of the session with nothing on screen to say so.
     */
    @Test
    void aFetchThatThrowsDoesNotWedgeEveryLaterRefresh() throws Exception {
        when(bingoClient.fetchBoard("Jake"))
            .thenThrow(new IllegalStateException("client blew up"))
            .thenReturn(CompletableFuture.completedFuture(BoardResult.of(board("Team One"))));

        plugin.startUp();

        // The throw was reported as a failed round trip rather than swallowed.
        verify(panel, atLeastOnce()).renderLoadError();

        // The next refresh must actually reach the client instead of coalescing into a
        // pending flag behind a marker nothing will clear.
        plugin.refreshBoard();
        verify(bingoClient, times(2)).fetchBoard("Jake");
        verify(panel, atLeastOnce()).markRefreshSucceeded();
    }

    /**
     * A new backend or token is a different event with a different board. A search or filter
     * left over from the old one would quietly present the new board as half empty.
     */
    @Test
    void pointingAtANewEventClearsTheSidebarFilters() throws Exception {
        when(bingoClient.fetchBoard("Jake"))
            .thenReturn(CompletableFuture.completedFuture(BoardResult.of(board("Team One"))));

        plugin.startUp();
        // The panel outlives a restart, so the run starts from an unfiltered board.
        verify(panel).clearFilters();

        plugin.onConfigChanged(configChanged("eventToken"));

        verify(panel, times(2)).clearFilters();
    }

    /** The organizer reused the Sheet, so the URL is the same and only the event id is new. */
    @Test
    void aBoardForADifferentEventStartsTheClientStateOver() throws Exception {
        BingoBoard first = board("Team One", "event-one-0123");
        BingoBoard next = board("Team One", "event-two-0123");
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(first)),
            CompletableFuture.completedFuture(BoardResult.of(first)),
            CompletableFuture.completedFuture(BoardResult.of(board("Team One"))),
            CompletableFuture.completedFuture(BoardResult.of(next)));

        plugin.startUp();
        plugin.refreshBoard();
        // A board that names no event proves nothing about which one it is.
        plugin.refreshBoard();
        verify(detector, never()).reset();
        verify(panel, times(1)).clearFilters();

        plugin.refreshBoard();

        InOrder order = inOrder(detector, panel);
        order.verify(detector).reset();
        order.verify(panel).clearFilters();
        order.verify(panel).resetFreshness();
        order.verify(detector).setBoard(next);
        order.verify(panel).markRefreshSucceeded();
    }

    /** The overlay shows whatever the board says, marked once that can no longer be confirmed. */
    @Test
    void theOverlayFollowsTheBoardAndItsFreshness() throws Exception {
        BingoBoard board = board("Team One", "event-one-0123");
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board)),
            CompletableFuture.completedFuture(BoardResult.unreachable()),
            CompletableFuture.completedFuture(BoardResult.rejected("bad_token")),
            CompletableFuture.completedFuture(BoardResult.of(board)));
        GameStateChanged loggedOut = new GameStateChanged();
        loggedOut.setGameState(GameState.LOGIN_SCREEN);

        plugin.startUp();
        plugin.refreshBoard();
        plugin.refreshBoard();
        plugin.refreshBoard();
        plugin.onGameStateChanged(loggedOut);

        InOrder order = inOrder(verificationOverlay);
        order.verify(verificationOverlay).clearEvent();
        order.verify(verificationOverlay).showEvent(board.getEvent(), false);
        order.verify(verificationOverlay, times(2)).showEvent(board.getEvent(), true);
        order.verify(verificationOverlay).showEvent(board.getEvent(), false);
        order.verify(verificationOverlay).clearEvent();
    }

    /** Logging out clears the board, but not the memory of which event it was. */
    @Test
    void anEventThatChangedWhileLoggedOutIsStillNoticed() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board("Team One", "event-one-0123"))),
            CompletableFuture.completedFuture(BoardResult.of(board("Team One", "event-two-0123"))));
        GameStateChanged loggedOut = new GameStateChanged();
        loggedOut.setGameState(GameState.LOGIN_SCREEN);

        plugin.startUp();
        plugin.onGameStateChanged(loggedOut);
        verify(panel, times(1)).clearFilters();
        plugin.refreshBoard();

        verify(panel, times(2)).clearFilters();
    }

    /** Switching view or hiding completed tiles is not a new event, and keeps the filters. */
    @Test
    void aBoardPanelSettingChangeLeavesTheFiltersAlone() throws Exception {
        when(bingoClient.fetchBoard("Jake"))
            .thenReturn(CompletableFuture.completedFuture(BoardResult.of(board("Team One"))));

        plugin.startUp();

        plugin.onConfigChanged(configChanged("boardView"));

        verify(panel, times(1)).clearFilters();
    }

    @Test
    void boardCompletionAfterShutdownIsIgnored() throws Exception {
        CompletableFuture<BoardResult> pending = new CompletableFuture<>();
        when(bingoClient.fetchBoard("Jake")).thenReturn(pending);
        BingoBoard board = board("Current Team");

        plugin.startUp();
        plugin.shutDown();
        pending.complete(BoardResult.of(board));

        verify(detector, never()).setBoard(any());
        verify(panel, never()).render(board, true, BoardView.NAMED_TILES, false);
    }

    @Test
    void overlappingRefreshesAreCoalescedAndOnlyTheNewestBoardApplies() throws Exception {
        CompletableFuture<BoardResult> first = new CompletableFuture<>();
        CompletableFuture<BoardResult> second = new CompletableFuture<>();
        when(bingoClient.fetchBoard("Jake")).thenReturn(first, second);
        BingoBoard stale = board("Stale Team");
        BingoBoard current = board("Current Team");

        plugin.startUp();
        plugin.refreshBoard();
        verify(bingoClient, times(1)).fetchBoard("Jake");

        first.complete(BoardResult.of(stale));
        verify(bingoClient, times(2)).fetchBoard("Jake");
        second.complete(BoardResult.of(current));

        verify(detector, never()).setBoard(stale);
        verify(detector).setBoard(current);
        verify(panel, never()).render(stale, true, BoardView.NAMED_TILES, false);
        verify(panel).render(current, true, BoardView.NAMED_TILES, false);
    }

    /**
     * The race the coalescing test above cannot reach: the older completion has already been
     * accepted and is writing its outcome when a newer refresh is requested on another thread.
     * The newer outcome must be the last one written, whichever thread gets there first.
     */
    @Test
    void aRefreshRequestedWhileAnOlderOneIsApplyingIsTheOneThatStays() throws Exception {
        BingoBoard older = board("Older Team");
        BingoBoard newer = board("Newer Team");
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(older)),
            CompletableFuture.completedFuture(BoardResult.of(newer)));
        Thread racer = raceWhileApplying(older, () -> plugin.refreshBoard());

        plugin.startUp();
        join(racer);

        InOrder order = inOrder(detector, panel);
        order.verify(detector).setBoard(older);
        order.verify(panel).render(older, true, BoardView.NAMED_TILES, false);
        order.verify(detector).setBoard(newer);
        order.verify(panel).markRefreshSucceeded();
        order.verify(panel).render(newer, true, BoardView.NAMED_TILES, false);
        order.verify(panel, never()).markRefreshSucceeded();
    }

    /** A board from before a logout must not come back over the reset the logout performed. */
    @Test
    void aLogoutWhileABoardIsApplyingLeavesNoBoardBehind() throws Exception {
        BingoBoard older = board("Older Team");
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(older)));
        GameStateChanged loggedOut = new GameStateChanged();
        loggedOut.setGameState(GameState.LOGIN_SCREEN);
        Thread racer = raceWhileApplying(older, () -> plugin.onGameStateChanged(loggedOut));

        plugin.startUp();
        join(racer);

        InOrder order = inOrder(detector, panel);
        order.verify(detector).setBoard(older);
        order.verify(panel).markRefreshSucceeded();
        order.verify(panel).render(older, true, BoardView.NAMED_TILES, false);
        order.verify(detector).reset();
        order.verify(panel).resetFreshness();

        // With no board held, a view change has nothing to redraw.
        plugin.onConfigChanged(configChanged("boardView"));
        verify(panel, times(1)).render(older, true, BoardView.NAMED_TILES, false);
    }

    /**
     * Runs {@code work} on another thread from inside the write of {@code applying}, and lets
     * the write continue only once that thread has either finished or is waiting its turn.
     */
    private Thread raceWhileApplying(BingoBoard applying, Runnable work) {
        Thread racer = new Thread(work, "refresh-racer");
        racer.setDaemon(true);
        doAnswer(invocation -> {
            racer.start();
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
            while (racer.getState() != Thread.State.BLOCKED
                && racer.getState() != Thread.State.TERMINATED) {
                assertTrue(System.nanoTime() < deadline, "the racing thread never settled");
                Thread.sleep(1);
            }
            return null;
        }).when(detector).setBoard(applying);
        return racer;
    }

    private static void join(Thread racer) throws InterruptedException {
        racer.join(TimeUnit.SECONDS.toMillis(10));
        assertEquals(Thread.State.TERMINATED, racer.getState());
    }

    @Test
    void configuredStartupShowsLoadingUntilTheInitialBoardArrives() throws Exception {
        CompletableFuture<BoardResult> pending = new CompletableFuture<>();
        when(bingoClient.fetchBoard("Jake")).thenReturn(pending);
        BingoBoard board = board("Current Team");

        plugin.startUp();

        verify(panel).renderLoading();
        verify(panel, never()).render(BingoBoard.EMPTY, true, BoardView.NAMED_TILES, false);

        pending.complete(BoardResult.of(board));

        verify(panel).render(board, true, BoardView.NAMED_TILES, false);
    }

    @Test
    void initialBoardFailureReplacesLoadingWithAnError() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(null));

        plugin.startUp();

        verify(panel).renderLoading();
        verify(panel).renderLoadError();
    }

    /** An unreachable backend is the only failure the connection message actually explains. */
    @Test
    void anUnreachableBackendKeepsTheConnectionMessage() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.unreachable()));

        plugin.startUp();

        verify(panel).renderLoadError();
        verify(panel, never()).renderLoadError(anyString());
    }

    @Test
    void aBackendRejectionReachesThePanelWithItsReason() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.rejected("bad_token")));

        plugin.startUp();

        verify(panel).renderLoading();
        verify(panel).renderLoadError("bad_token");
        verify(panel, never()).renderLoadError();
    }

    /**
     * A later failure must not replace a board the player can still read, but an explicit
     * refusal must not let that board keep looking current either. An organizer rotating the
     * event token mid-event is the common way to reach this: the old board stays on screen,
     * every drop is submitted against it, and every claim is rejected with the reason hidden
     * because an earlier refresh had succeeded.
     */
    @Test
    void aBackendRejectionAfterASuccessfulLoadStopsClaimingAndLabelsTheBoard() throws Exception {
        BingoBoard board = board("Current Team");
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board)),
            CompletableFuture.completedFuture(BoardResult.rejected("bad_token")));

        plugin.startUp();
        plugin.refreshBoard();

        verify(panel).render(board, true, BoardView.NAMED_TILES, false);
        verify(detector).setDetectionEnabled(false);
        verify(panel).renderStale(board, true, BoardView.NAMED_TILES, false, "bad_token");
        // The board is not replaced by an error screen; the rows stay as reference.
        verify(panel, never()).renderLoadError(anyString());
        verify(panel, never()).renderLoadError();
    }

    /**
     * A failed round trip is not evidence the backend has refused this client, so the board
     * stays usable and drops keep being submitted. This is the case a brief outage produces,
     * and suspending detection for it would lose real claims.
     */
    @Test
    void aTransportFailureAfterASuccessfulLoadKeepsClaiming() throws Exception {
        BingoBoard board = board("Current Team");
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board)),
            CompletableFuture.completedFuture(BoardResult.unreachable()));

        plugin.startUp();
        plugin.refreshBoard();

        verify(detector, never()).setDetectionEnabled(false);
        verify(panel, never()).renderStale(any(), anyBoolean(), any(), anyBoolean(), anyString());
        verify(panel, never()).renderLoadError();
    }

    /**
     * A busy backend is temporary, not a refusal of this client. Suspending detection for it
     * would silently skip drops until the next successful refresh.
     */
    @Test
    void aBusyBackendAfterASuccessfulLoadKeepsClaiming() throws Exception {
        BingoBoard board = board("Current Team");
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board)),
            CompletableFuture.completedFuture(BoardResult.rejected("lock_timeout")));

        plugin.startUp();
        plugin.refreshBoard();

        verify(detector, never()).setDetectionEnabled(false);
        verify(panel, never()).renderStale(any(), anyBoolean(), any(), anyBoolean(), anyString());
        verify(panel).markRefreshFailed();
    }

    /** Recovery is ordinary: the next good board replaces the warning and resumes claiming. */
    @Test
    void aSuccessfulRefreshAfterARejectionRestoresTheBoard() throws Exception {
        BingoBoard first = board("Current Team");
        BingoBoard recovered = board("Recovered Team");
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(first)),
            CompletableFuture.completedFuture(BoardResult.rejected("bad_token")),
            CompletableFuture.completedFuture(BoardResult.of(recovered)));

        plugin.startUp();
        plugin.refreshBoard();
        plugin.refreshBoard();

        // setBoard is what lifts the suspension, so the detector is handed the new board.
        verify(detector).setBoard(recovered);
        verify(panel).render(recovered, true, BoardView.NAMED_TILES, false);
    }

    /**
     * A rejection on the very first load has no board to keep, so it stays an error screen
     * rather than becoming a stale one.
     */
    @Test
    void aRejectionBeforeAnyBoardLoadsStillShowsTheErrorScreen() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.rejected("bad_token")));

        plugin.startUp();

        verify(detector).setDetectionEnabled(false);
        verify(panel).renderLoadError("bad_token");
        verify(panel, never()).renderStale(any(), anyBoolean(), any(), anyBoolean(), anyString());
    }

    // ------------------------------------------------------------------
    // last-refresh visibility (#41)
    // ------------------------------------------------------------------

    @Test
    void aSuccessfulRefreshRecordsItsCompletionTime() throws Exception {
        BingoBoard board = board("Current Team");
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board)));

        plugin.startUp();

        verify(panel).markRefreshing();
        verify(panel).markRefreshSucceeded();
        verify(panel, never()).markRefreshFailed();
    }

    /**
     * A refresh that fails after an earlier success leaves the rows alone but must stop
     * presenting them as confirmed current.
     */
    @Test
    void aFailedRefreshMarksTheBoardStaleWithoutReplacingIt() throws Exception {
        BingoBoard board = board("Current Team");
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board)),
            CompletableFuture.completedFuture(BoardResult.unreachable()));

        plugin.startUp();
        plugin.refreshBoard();

        verify(panel).markRefreshFailed();
        // The board is not replaced by an error screen, and claiming continues.
        verify(panel, never()).renderLoadError();
        verify(detector, never()).setDetectionEnabled(false);
    }

    @Test
    void recoveryAfterAFailedRefreshRecordsANewTime() throws Exception {
        BingoBoard board = board("Current Team");
        BingoBoard recovered = board("Recovered Team");
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board)),
            CompletableFuture.completedFuture(BoardResult.unreachable()),
            CompletableFuture.completedFuture(BoardResult.of(recovered)));

        plugin.startUp();
        plugin.refreshBoard();
        plugin.refreshBoard();

        verify(panel, times(2)).markRefreshSucceeded();
        verify(panel).markRefreshFailed();
    }

    /**
     * A response from a superseded request must not move the timestamp forward, or the panel
     * would report a board the player is not looking at as the current one.
     */
    @Test
    void aStaleCompletionDoesNotRecordARefreshTime() throws Exception {
        CompletableFuture<BoardResult> first = new CompletableFuture<>();
        CompletableFuture<BoardResult> second = new CompletableFuture<>();
        when(bingoClient.fetchBoard("Jake")).thenReturn(first, second);
        BingoBoard stale = board("Stale Team");
        BingoBoard current = board("Current Team");

        plugin.startUp();
        plugin.refreshBoard();

        first.complete(BoardResult.of(stale));
        second.complete(BoardResult.of(current));

        verify(panel, never()).render(stale, true, BoardView.NAMED_TILES, false);
        verify(panel).render(current, true, BoardView.NAMED_TILES, false);
        // Only the board that actually reached the panel records a time. The superseded
        // response records nothing, so the line cannot describe a board nobody is looking at.
        verify(panel, times(1)).markRefreshSucceeded();
    }

    /**
     * A hop does not apply the fetch already in flight: the generation moved on when the next
     * refresh found nobody logged in. Once that response is dropped, the report has to leave
     * CHECKING, because nothing is fetching anymore.
     */
    @Test
    void aDroppedRefreshWhileLoggedOutDoesNotStayChecking() throws Exception {
        CompletableFuture<BoardResult> pending = new CompletableFuture<>();
        when(bingoClient.fetchBoard("Jake")).thenReturn(pending);

        plugin.startUp();
        assertEquals(SystemStatus.Fetch.CHECKING, lastStatus().getFetch());

        when(client.getGameState()).thenReturn(GameState.HOPPING);
        plugin.refreshBoard();
        pending.complete(BoardResult.of(board("Stale Team")));

        assertEquals(SystemStatus.Fetch.NOT_CHECKED, lastStatus().getFetch());
        verify(panel, never()).render(any(), anyBoolean(), any(), anyBoolean());
        verify(detector, never()).setBoard(any());
        verify(bingoClient, times(1)).fetchBoard("Jake");
    }

    /**
     * The same drop after a board has loaded restores the verdict that board earned. The late
     * response is not a new refusal, and it must not keep the report on CHECKING either.
     */
    @Test
    void aDroppedRefreshKeepsTheVerdictTheBoardAlreadyEarned() throws Exception {
        CompletableFuture<BoardResult> pending = new CompletableFuture<>();
        BingoBoard loaded = board("Current Team");
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(loaded)),
            pending);

        plugin.startUp();
        assertEquals(SystemStatus.Fetch.LOADED, lastStatus().getFetch());

        plugin.refreshBoard();
        assertEquals(SystemStatus.Fetch.CHECKING, lastStatus().getFetch());
        // Still logged in, so this coalesces behind the fetch above and is run when it ends.
        plugin.refreshBoard();
        when(client.getGameState()).thenReturn(GameState.HOPPING);
        pending.complete(BoardResult.rejected("bad_token"));

        assertEquals(SystemStatus.Fetch.LOADED, lastStatus().getFetch());
        assertNull(lastStatus().getBackendError());
        verify(bingoClient, times(2)).fetchBoard("Jake");
        verify(panel, times(1)).markRefreshSucceeded();
        verify(detector, never()).setDetectionEnabled(false);
        verify(panel, never()).renderStale(any(), anyBoolean(), any(), anyBoolean(), anyString());
    }

    @Test
    void aCompletionAfterShutdownRecordsNothing() throws Exception {
        CompletableFuture<BoardResult> pending = new CompletableFuture<>();
        when(bingoClient.fetchBoard("Jake")).thenReturn(pending);

        plugin.startUp();
        plugin.shutDown();
        pending.complete(BoardResult.of(board("Current Team")));

        verify(panel, never()).markRefreshSucceeded();
        // The panel outlives the plugin, so a leftover timestamp would describe an old run.
        verify(panel).resetFreshness();
    }

    /** Pressing Refresh while one is in flight must not start a second request. */
    @Test
    void anOverlappingManualRefreshDoesNotStartASecondRequest() throws Exception {
        CompletableFuture<BoardResult> pending = new CompletableFuture<>();
        when(bingoClient.fetchBoard("Jake")).thenReturn(pending);

        plugin.startUp();
        plugin.refreshBoard();
        plugin.refreshBoard();

        verify(bingoClient, times(1)).fetchBoard("Jake");
        verify(panel, times(1)).markRefreshing();
    }

    @Test
    void logoutForgetsHowFreshTheBoardWas() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board("Current Team"))));

        plugin.startUp();

        GameStateChanged loggedOut = new GameStateChanged();
        loggedOut.setGameState(GameState.LOGIN_SCREEN);
        plugin.onGameStateChanged(loggedOut);

        verify(panel).resetFreshness();
    }

    // ------------------------------------------------------------------
    // Dink test action (#39)
    // ------------------------------------------------------------------

    /**
     * The test exists to prove the Dink handoff, so it must not touch the sheet: no claim
     * endpoint, no Claims row, no Audit row, and no board mutation.
     */
    @Test
    void theDinkTestAnnouncesWithoutClaimingAnything() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board("Current Team"))));
        when(config.chatMessageOnClaim()).thenReturn(true);

        plugin.startUp();
        runTestHandler();

        verify(announcer).announceTest();
        verify(announcer, never()).announce(any(), anyString());
        verify(bingoClient, never()).submitClaim(any());
        // One fetch from startup; the test must not trigger another round trip either.
        verify(bingoClient, times(1)).fetchBoard("Jake");
    }

    /** Nothing acknowledges a Dink message, so the chat line must not promise delivery. */
    @Test
    void theDinkTestChatLineDoesNotClaimDelivery() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board("Current Team"))));

        plugin.startUp();
        runTestHandler();

        ArgumentCaptor<QueuedMessage> captor = ArgumentCaptor.forClass(QueuedMessage.class);
        verify(chatMessageManager).queue(captor.capture());
        String message = captor.getValue().getRuneLiteFormattedMessage();
        assertTrue(message.contains("handed to Dink"), message);
        assertTrue(message.contains("does not confirm"), message);
        assertTrue(message.contains("check Discord"), message);
    }

    /**
     * A non-HTTPS or unparseable override is not sent. The test still posts, because Dink's
     * own webhook is what will be used, and the status line is what says the override was not.
     */
    @Test
    void anUnusableWebhookOverrideIsReportedAndNamedOnTheTestLine() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board("Current Team"))));
        when(config.bingoWebhook()).thenReturn("not a url");

        plugin.startUp();
        assertEquals(SystemStatus.WebhookOverride.IGNORED, lastStatus().getWebhookOverride());

        runTestHandler();

        verify(panel).noteTestOverrideUnused();
        verify(announcer).announceTest();
        verify(bingoClient, never()).submitClaim(any());
    }

    /** An empty field, and a valid HTTPS one, both leave the test line unchanged. */
    @Test
    void anEmptyOrHttpsOverrideDoesNotSayTheOverrideWasDropped() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board("Current Team"))));
        when(config.bingoWebhook()).thenReturn("  ");

        plugin.startUp();
        assertEquals(SystemStatus.WebhookOverride.UNSET, lastStatus().getWebhookOverride());
        runTestHandler();

        when(config.bingoWebhook()).thenReturn("https://discord.com/api/webhooks/a/b");
        plugin.onConfigChanged(configChanged("bingoWebhook"));
        assertEquals(SystemStatus.WebhookOverride.SET, lastStatus().getWebhookOverride());
        runTestHandler();

        verify(panel, never()).noteTestOverrideUnused();
        verify(announcer, times(2)).announceTest();
    }

    /** A test queued after the plugin stopped has nothing left to announce. */
    @Test
    void theDinkTestIsIgnoredAfterShutdown() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board("Current Team"))));

        plugin.startUp();
        Runnable testHandler = captureTestHandler();
        plugin.shutDown();
        testHandler.run();

        verify(announcer, never()).announceTest();
        verify(chatMessageManager, never()).queue(any());
    }

    /**
     * Dink reads the client on the thread that delivered the external message. The button
     * runs on the event dispatch thread, so the post has to be the runnable handed to the
     * client thread, not work done by the handler that queued it.
     */
    @Test
    void theDinkTestIsPostedOnTheClientThread() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board("Current Team"))));

        plugin.startUp();

        List<Runnable> queued = new ArrayList<>();
        doAnswer(invocation -> {
            queued.add(invocation.getArgument(0));
            return null;
        }).when(clientThread).invokeLater(any(Runnable.class));

        AtomicReference<Thread> postedOn = new AtomicReference<>();
        doAnswer(invocation -> {
            postedOn.set(Thread.currentThread());
            return null;
        }).when(announcer).announceTest();

        Thread caller = Thread.currentThread();
        runTestHandler();

        verify(announcer, never()).announceTest();
        verify(chatMessageManager, never()).queue(any());
        assertEquals(1, queued.size(), "the test hops to the client thread exactly once");

        Thread client = new Thread(queued.get(0), "client-thread");
        client.start();
        client.join();

        verify(announcer).announceTest();
        assertNotSame(caller, postedOn.get());
        assertEquals("client-thread", postedOn.get().getName());

        ArgumentCaptor<QueuedMessage> captor = ArgumentCaptor.forClass(QueuedMessage.class);
        verify(chatMessageManager).queue(captor.capture());
        assertTrue(captor.getValue().getRuneLiteFormattedMessage().contains("handed to Dink"));
    }

    // ------------------------------------------------------------------
    // claims without an answer (#43)
    // ------------------------------------------------------------------

    /** The outage outlasted the client. The next run claims the drop and says how old it is. */
    @Test
    void aClaimLeftByAnEarlierRunIsAnnouncedOnceItIsAccepted() throws Exception {
        saveClaim(savedConfig, "event-one-0123", "Jake");
        when(bingoClient.fetchBoard("Jake")).thenReturn(CompletableFuture.completedFuture(
            BoardResult.of(board("Team One", "event-one-0123"))));
        ClaimResponse accepted = accepted(true);
        when(bingoClient.submitClaimOnce(any()))
            .thenReturn(CompletableFuture.completedFuture(accepted));

        plugin.startUp();

        verify(announcer).announce(accepted, "Abyssal demon",
            Instant.ofEpochMilli(1_700_000_000_000L));
        assertTrue(savedConfig.saved.isEmpty());
        // Every later board load finds nothing left to send.
        plugin.refreshBoard();
        verify(bingoClient, times(1)).submitClaimOnce(any());
    }

    @Test
    void aSavedClaimIsNotSentToANewEventOrForAnotherPlayer() throws Exception {
        saveClaim(savedConfig, "event-one-0123", "Jake");
        when(bingoClient.fetchBoard(anyString())).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board("Team One", "event-two-0123"))),
            CompletableFuture.completedFuture(BoardResult.of(board("Team One", "event-one-0123"))));

        plugin.startUp();
        when(player.getName()).thenReturn("Sam");
        plugin.refreshBoard();

        verify(bingoClient, never()).submitClaimOnce(any());
        assertEquals(1, savedConfig.saved.size());
    }

    /** Dink would picture the login screen, so the answer is asked for again after login. */
    @Test
    void anAnswerThatArrivesWithNobodyLoggedInIsNotAnnouncedYet() throws Exception {
        saveClaim(savedConfig, "event-one-0123", "Jake");
        when(bingoClient.fetchBoard("Jake")).thenReturn(CompletableFuture.completedFuture(
            BoardResult.of(board("Team One", "event-one-0123"))));
        CompletableFuture<ClaimResponse> request = new CompletableFuture<>();
        ClaimResponse accepted = accepted(false);
        when(bingoClient.submitClaimOnce(any()))
            .thenReturn(request, CompletableFuture.completedFuture(accepted));
        GameStateChanged loggedOut = new GameStateChanged();
        loggedOut.setGameState(GameState.LOGIN_SCREEN);

        plugin.startUp();
        plugin.onGameStateChanged(loggedOut);
        request.complete(accepted);
        verify(announcer, never()).announce(any(), anyString(), any());
        assertEquals(1, savedConfig.saved.size());

        plugin.refreshBoard();
        verify(announcer, times(1)).announce(any(), anyString(), any());
        assertTrue(savedConfig.saved.isEmpty());
    }

    @Test
    void shutdownKeepsTheClaimForTheNextRun() throws Exception {
        saveClaim(savedConfig, "event-one-0123", "Jake");
        when(bingoClient.fetchBoard("Jake")).thenReturn(CompletableFuture.completedFuture(
            BoardResult.of(board("Team One", "event-one-0123"))));
        CompletableFuture<ClaimResponse> request = new CompletableFuture<>();
        when(bingoClient.submitClaimOnce(any())).thenReturn(request);

        plugin.startUp();
        plugin.shutDown();
        request.complete(accepted(false));

        verify(announcer, never()).announce(any(), anyString(), any());
        assertEquals(1, savedConfig.saved.size());
    }

    /** A failure is said once in chat, however long the claim then waits. */
    @Test
    void anUndecidedClaimIsReportedOnceAndKept() throws Exception {
        saveClaim(savedConfig, "event-one-0123", "Jake");
        when(config.chatMessageOnClaim()).thenReturn(true);
        when(bingoClient.fetchBoard("Jake")).thenReturn(CompletableFuture.completedFuture(
            BoardResult.of(board("Team One", "event-one-0123"))));
        when(bingoClient.submitClaimOnce(any()))
            .thenReturn(CompletableFuture.completedFuture(null));

        plugin.startUp();
        plugin.refreshBoard();
        plugin.refreshBoard();

        verify(bingoClient, times(3)).submitClaimOnce(any());
        ArgumentCaptor<QueuedMessage> said = ArgumentCaptor.forClass(QueuedMessage.class);
        verify(chatMessageManager, times(1)).queue(said.capture());
        assertTrue(said.getValue().getRuneLiteFormattedMessage().contains("saved and will be retried"));
        verify(announcer, never()).announce(any(), anyString(), any());
    }

    /** The other profile may point at another event, so nothing from this one carries over. */
    @Test
    void switchingProfileLoadsThatProfilesClaims() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(CompletableFuture.completedFuture(
            BoardResult.of(board("Team One", "event-one-0123"))));
        when(bingoClient.submitClaimOnce(any())).thenReturn(new CompletableFuture<>());
        plugin.startUp();
        verify(bingoClient, never()).submitClaimOnce(any());

        saveClaim(savedConfig, "event-one-0123", "Jake");
        plugin.onProfileChanged(new ProfileChanged());

        verify(detector).reset();
        verify(bingoClient, times(1)).submitClaimOnce(any());
    }

    private static void saveClaim(FakeConfig config, String eventId, String rsn) {
        config.saved.put("pendingClaim.a-1", new Gson().toJson(new PendingClaim(
            "a-1", eventId, rsn, 4151, "Abyssal whip", "Abyssal demon", 1_700_000_000_000L, 0, null)));
    }

    private static ClaimResponse accepted(boolean late) {
        ClaimResponse response = new ClaimResponse();
        response.setStatus(BingoResponses.CLAIMED);
        response.setLate(late);
        return response;
    }

    private void runTestHandler() {
        captureTestHandler().run();
    }

    private Runnable captureTestHandler() {
        ArgumentCaptor<Runnable> captor = ArgumentCaptor.forClass(Runnable.class);
        verify(panel, atLeastOnce()).setTestHandler(captor.capture());
        return captor.getAllValues().get(0);
    }

    private void inject(String name, Object value) throws Exception {
        Field field = BingoPlugin.class.getDeclaredField(name);
        field.setAccessible(true);
        field.set(plugin, value);
    }

    private static ConfigChanged configChanged(String key) {
        ConfigChanged event = new ConfigChanged();
        event.setGroup(BingoConfig.GROUP);
        event.setKey(key);
        return event;
    }

    // ------------------------------------------------------------------
    // readiness report
    // ------------------------------------------------------------------

    /**
     * The report is a read. It reuses the ordinary board fetch and nothing else, so pressing
     * it can no more change a tile than pressing Refresh can.
     */
    @Test
    void runningTheChecksOnlyReadsTheBoard() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board("Team One"))));
        when(config.eventToken()).thenReturn("token");
        when(bingoClient.backendUrlState()).thenReturn(BackendUrlState.OK);
        when(detector.isDetectionEnabled()).thenReturn(true);

        plugin.startUp();
        ArgumentCaptor<Runnable> handler = ArgumentCaptor.forClass(Runnable.class);
        verify(panel).setSystemCheckHandler(handler.capture());

        handler.getValue().run();

        verify(bingoClient, never()).submitClaim(any());
        verify(panel, atLeastOnce()).renderSystemCheck(any(SystemStatus.class));
    }

    /**
     * The whole point of the view: an organizer rotates the token mid-event, every drop stops
     * counting, and the report has to name the token rather than leave the player guessing at
     * their connection.
     */
    @Test
    void aRejectedRefreshIsReportedAsTheTokenAndNotAsAConnectionProblem() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.rejected("bad_token")));
        when(config.eventToken()).thenReturn("token");
        when(bingoClient.backendUrlState()).thenReturn(BackendUrlState.OK);

        plugin.startUp();

        SystemStatus status = lastStatus();
        assertEquals(SystemStatus.Fetch.REJECTED, status.getFetch());
        assertEquals("bad_token", status.getBackendError());

        SystemCheck check = SystemCheck.evaluate(status);
        assertEquals(SystemCheck.State.FAILED, rowState(check, "Event token"));
        // The round trip worked, so the connection is not what to go and look at.
        assertEquals(SystemCheck.State.READY, rowState(check, "Backend"));
    }

    /**
     * A new backend or token is a different event. Carrying the old verdict forward would
     * report the previous event's setup as this one's, which is worse than saying nothing.
     */
    @Test
    void pointingAtANewEventForgetsWhatTheOldOneProved() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.rejected("bad_token")),
            CompletableFuture.completedFuture(BoardResult.unreachable()));
        when(config.eventToken()).thenReturn("token");
        when(bingoClient.backendUrlState()).thenReturn(BackendUrlState.OK);

        plugin.startUp();
        assertEquals("bad_token", lastStatus().getBackendError());

        when(bingoClient.isConfigured()).thenReturn(false);
        plugin.onConfigChanged(configChanged("backendUrl"));

        SystemStatus status = lastStatus();
        assertEquals(SystemStatus.Fetch.NOT_CHECKED, status.getFetch());
        assertNull(status.getBackendError());
        assertNull(status.getBoard());
    }

    /**
     * The plugin is itself called "Bingo with Dink Notifications", so anything matching Dink
     * by substring finds this plugin and reports a Dink that is not installed as running.
     */
    @Test
    void theDinkCheckDoesNotMatchThisPluginsOwnName() throws Exception {
        Plugin self = mock(Plugin.class);
        when(self.getName()).thenReturn("Bingo with Dink Notifications");
        doReturn(Collections.singletonList(self)).when(pluginManager).getPlugins();
        when(pluginManager.isPluginEnabled(self)).thenReturn(true);
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board("Team One"))));

        plugin.startUp();

        assertEquals(SystemStatus.Presence.MISSING, lastStatus().getDink());
    }

    /** A plugin list that cannot be read is admitted to rather than guessed at. */
    @Test
    void anUnreadablePluginListIsReportedAsUnknown() throws Exception {
        doThrow(new IllegalStateException("not ready")).when(pluginManager).getPlugins();
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board("Team One"))));

        plugin.startUp();

        assertEquals(SystemStatus.Presence.UNKNOWN, lastStatus().getDink());
        assertEquals(SystemStatus.Presence.UNKNOWN, lastStatus().getLootTracker());
    }

    /** The panel outlives a restart, so the previous run's verdict must not survive it. */
    @Test
    void shuttingDownForgetsTheReport() throws Exception {
        when(bingoClient.fetchBoard("Jake")).thenReturn(
            CompletableFuture.completedFuture(BoardResult.of(board("Team One"))));

        plugin.startUp();
        plugin.shutDown();

        verify(panel).resetSystemCheck();
        // Wired on start-up and cleared on shutdown, so the button cannot reach a plugin that
        // is no longer running.
        verify(panel, times(2)).setSystemCheckHandler(any(Runnable.class));
    }

    private SystemStatus lastStatus() {
        ArgumentCaptor<SystemStatus> captor = ArgumentCaptor.forClass(SystemStatus.class);
        verify(panel, atLeastOnce()).renderSystemCheck(captor.capture());
        return captor.getValue();
    }

    private static SystemCheck.State rowState(SystemCheck check, String name) {
        for (SystemCheck.Row row : check.getRows()) {
            if (row.getName().equals(name)) {
                return row.getState();
            }
        }
        throw new AssertionError("No row named " + name);
    }

    private static BingoBoard board(String team, String eventId) {
        return new BingoBoard(team, board(team).getTiles(), true,
            EventInfo.of(eventId, "", EventInfo.API_VERSION));
    }

    private static BingoBoard board(String team) {
        return new BingoBoard(team, Collections.singletonList(
            new BingoTile("4151", "Abyssal whip", 1,
                1, 0,
                Collections.singletonList(new BingoItem(4151, "Abyssal whip")),
                Collections.emptyList(),
                false, null, null, null)), true);
    }
}
