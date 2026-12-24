package dinkbingo;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dinkbingo.BingoResponses.ClaimRequest;
import dinkbingo.BingoResponses.ClaimResponse;
import net.runelite.client.config.ConfigItem;
import okhttp3.OkHttpClient;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.Mock;
import org.mockito.MockitoAnnotations;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.util.Arrays;
import java.util.Collections;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class BingoClientTest {

    private MockWebServer server;
    private ScheduledExecutorService executor;

    @Mock
    private BingoConfig config;

    private BingoClient client;

    @BeforeEach
    void setUp() throws IOException {
        MockitoAnnotations.openMocks(this);

        server = new MockWebServer();
        server.start();
        executor = Executors.newScheduledThreadPool(2);

        when(config.backendUrl()).thenReturn(server.url("/exec").toString());
        when(config.eventToken()).thenReturn("secret-token");

        client = new BingoClient(new OkHttpClient(), new Gson(), executor, config);
    }

    @AfterEach
    void tearDown() throws IOException {
        server.shutdown();
        executor.shutdownNow();
    }

    @Test
    void isNotConfiguredWithoutABackendUrl() {
        when(config.backendUrl()).thenReturn("  ");
        assertFalse(client.isConfigured());
    }

    @Test
    void isNotConfiguredWithAnUnparseableUrl() {
        when(config.backendUrl()).thenReturn("not a url");
        assertFalse(client.isConfigured());
    }

    @Test
    void rejectsPlainHttpExceptForLoopbackDevelopmentServers() {
        when(config.backendUrl()).thenReturn("http://example.com/exec");
        assertFalse(client.isConfigured());
    }

    @Test
    void acceptsALoopbackDevelopmentServerOverPlainHttp() {
        when(config.backendUrl()).thenReturn("http://localhost:8080/exec");
        assertTrue(client.isConfigured());
    }

    /**
     * "Unset", "not a URL", and "not HTTPS" are three different mistakes with three different
     * fixes, and the parse is the only place that can tell them apart. Everything else here
     * only needs the boolean, so the distinction is easy to lose.
     */
    @Test
    void reportsWhyAnUnusableBackendUrlIsUnusable() {
        when(config.backendUrl()).thenReturn("  ");
        assertEquals(BackendUrlState.UNSET, client.backendUrlState());

        when(config.backendUrl()).thenReturn("not a url");
        assertEquals(BackendUrlState.INVALID, client.backendUrlState());

        when(config.backendUrl()).thenReturn("http://example.com/exec");
        assertEquals(BackendUrlState.INSECURE, client.backendUrlState());

        when(config.backendUrl()).thenReturn("https://example.com/exec");
        assertEquals(BackendUrlState.OK, client.backendUrlState());
        assertTrue(client.backendUrlState().isUsable());

        // A loopback development server is usable, and must not be reported as insecure.
        when(config.backendUrl()).thenReturn("http://localhost:8080/exec");
        assertEquals(BackendUrlState.OK, client.backendUrlState());
    }

    /**
     * Plugin Hub requires a warning on the setting that sends player data to a server the
     * player configures. The backend URL is that setting.
     */
    @Test
    void theBackendUrlWarnsBeforePlayerDataIsSent() throws Exception {
        ConfigItem item = BingoConfig.class.getMethod("backendUrl").getAnnotation(ConfigItem.class);
        assertNotNull(item);
        String warning = item.warning().toLowerCase(Locale.ROOT);
        assertFalse(warning.isBlank(), "the backend URL needs a third-party server warning");
        assertTrue(warning.contains("rsn"), warning);
    }

    /**
     * {@code BingoDetector} asks this for every game message, so a rejected URL must not warn
     * once per chat line: the flood buries the one message that would explain the problem.
     */
    @Test
    void warnsOnceForARejectedUrlRatherThanOncePerCall() {
        ListAppender<ILoggingEvent> logs = captureLogs();
        try {
            when(config.backendUrl()).thenReturn("http://example.com/exec");
            for (int i = 0; i < 25; i++) {
                assertFalse(client.isConfigured());
            }
            assertEquals(1, httpsWarnings(logs));

            // A different bad value is a different mistake, so it is worth its own warning.
            when(config.backendUrl()).thenReturn("http://other.example.com/exec");
            assertFalse(client.isConfigured());
            assertEquals(2, httpsWarnings(logs));
        } finally {
            releaseLogs(logs);
        }
    }

    @Test
    void picksUpAChangedBackendUrl() {
        when(config.backendUrl()).thenReturn("http://example.com/exec");
        assertFalse(client.isConfigured());

        when(config.backendUrl()).thenReturn("https://example.com/exec");
        assertTrue(client.isConfigured());

        when(config.backendUrl()).thenReturn("");
        assertFalse(client.isConfigured());
    }

    /** The cached parse is keyed by the raw setting, so surrounding whitespace still matches. */
    @Test
    void sendsRequestsToAUrlThatChangedAfterTheFirstParse() throws Exception {
        assertTrue(client.isConfigured());

        MockWebServer moved = new MockWebServer();
        moved.start();
        try {
            when(config.backendUrl()).thenReturn("  " + moved.url("/exec") + "  ");
            moved.enqueue(json("{\"status\":\"claimed\",\"itemId\":4151,\"remaining\":1}"));

            assertTrue(client.submitClaim(claim()).get(5, TimeUnit.SECONDS).isClaimed());
            assertEquals(0, server.getRequestCount());
            assertEquals(1, moved.getRequestCount());
        } finally {
            moved.shutdown();
        }
    }

    @Test
    void fetchesAndParsesTheBoard() throws Exception {
        server.enqueue(json("{\"status\":\"ok\",\"team\":\"Team One\",\"remaining\":1,\"total\":2," +
            "\"eventOpen\":true,\"tiles\":[" +
            "{\"id\":\"rare-drop\",\"name\":\"Any rare drop\",\"points\":1,\"required\":2,\"progress\":1,\"claimed\":false," +
            "\"claimedItems\":[{\"id\":4151,\"name\":\"Abyssal whip\",\"claimedBy\":\"Jake\"}]," +
            "\"options\":[{\"id\":4151,\"name\":\"Abyssal whip\"},{\"id\":11832,\"name\":\"Bandos chestplate\"}]}," +
            "{\"id\":\"21034\",\"name\":\"Dexterous prayer scroll\",\"points\":2,\"required\":1,\"progress\":1,\"claimed\":true," +
            "\"claimedBy\":\"Someone\",\"claimedItem\":{\"id\":21034,\"name\":\"Dexterous prayer scroll\"}," +
            "\"claimedItems\":[{\"id\":21034,\"name\":\"Dexterous prayer scroll\",\"claimedBy\":\"Someone\"}]," +
            "\"options\":[{\"id\":21034,\"name\":\"Dexterous prayer scroll\"}]}]}"));

        BoardResult result = client.fetchBoard("Jake").get(5, TimeUnit.SECONDS);

        assertTrue(result.isSuccess());
        assertNull(result.getBackendError());
        BingoBoard board = result.getBoard();
        assertEquals("Team One", board.getTeam());
        assertTrue(board.isEventOpen());
        assertEquals(2, board.getTiles().size());
        assertEquals(1, board.getRemainingCount());
        assertFalse(board.isClaimable(4151), "an already-credited option is not claimable");
        assertTrue(board.isClaimable(11832), "an uncredited option can advance a partial tile");
        assertFalse(board.isClaimable(21034), "an already-claimed tile is not claimable");
        assertEquals(2, board.getByItemId().get(4151).getRequired());
        assertEquals(1, board.getByItemId().get(4151).getProgress());
        assertEquals("Jake", board.getByItemId().get(4151).getClaimedItems().get(0).getClaimedBy());
        assertEquals("Someone", board.getByItemId().get(21034).getClaimedBy());
        assertEquals("rare-drop", board.getByItemId().get(4151).getId());

        RecordedRequest request = server.takeRequest();
        assertEquals("POST", request.getMethod());
        JsonObject body = new JsonParser().parse(request.getBody().readUtf8()).getAsJsonObject();
        assertEquals("board", body.get("action").getAsString());
        assertEquals("secret-token", body.get("token").getAsString());
        assertEquals("Jake", body.get("rsn").getAsString());
        assertEquals(EventInfo.API_VERSION, body.get("apiVersion").getAsInt());

        // This response names no version, as one from an older deployment does not.
        assertNull(board.getEvent().getId());
        assertFalse(board.getEvent().isVersioned());
        assertNull(board.getEvent().getVerificationCode());
    }

    @Test
    void readsTheEventTheBoardBelongsTo() throws Exception {
        server.enqueue(json("{\"status\":\"ok\",\"apiVersion\":3,\"minClientApiVersion\":2,"
            + "\"eventId\":\"event-one-0123\",\"eventName\":\"Winter\\nBingo\","
            + "\"verificationCode\":\"\",\"tiles\":[]}"));

        EventInfo event = client.fetchBoard("Jake").get(5, TimeUnit.SECONDS).getBoard().getEvent();

        assertEquals("event-one-0123", event.getId());
        assertEquals("Winter Bingo", event.getName());
        assertTrue(event.isVersioned());
        assertEquals("", event.getVerificationCode(), "blank is not the same as unsupported");
    }

    /** A newer backend may load a board this client would misread, so its minimum is honoured. */
    @Test
    void refusesABackendThatNeedsANewerClient() throws Exception {
        server.enqueue(json("{\"status\":\"ok\",\"apiVersion\":9,\"minClientApiVersion\":9,"
            + "\"tiles\":[]}"));

        BoardResult result = client.fetchBoard("Jake").get(5, TimeUnit.SECONDS);

        assertFalse(result.isSuccess());
        assertEquals("client_outdated", result.getBackendError());
        assertEquals("backend_outdated", EventInfo.incompatibility(1, 0));
        assertNull(EventInfo.incompatibility(0, 0), "an unversioned backend is still supported");
        assertNull(EventInfo.incompatibility(9, EventInfo.API_VERSION));
    }

    @Test
    void parsesRecentActivityInTheOrderItArrives() throws Exception {
        server.enqueue(json("{\"status\":\"ok\",\"team\":\"Team One\",\"eventOpen\":true,\"tiles\":[]," +
            "\"activity\":[" +
            "{\"itemId\":26809,\"itemName\":\"Blue dye\",\"tileName\":\"Any two dyes\",\"claimedBy\":\"Jake\"," +
            "\"claimedAt\":\"2026-01-10T15:00:00.000Z\",\"progress\":2,\"required\":2,\"completed\":true}," +
            "{\"itemId\":26807,\"itemName\":\"Green dye\",\"tileName\":\"Any two dyes\",\"claimedBy\":\"Sam\"," +
            "\"claimedAt\":null,\"progress\":1,\"required\":2,\"completed\":false}]}"));

        BingoBoard board = client.fetchBoard("Jake").get(5, TimeUnit.SECONDS).getBoard();

        assertEquals(Arrays.asList(
            new TeamActivity(26809, "Blue dye", "Any two dyes", "Jake",
                "2026-01-10T15:00:00.000Z", 2, 2, true),
            new TeamActivity(26807, "Green dye", "Any two dyes", "Sam", null, 1, 2, false)),
            board.getActivity());
    }

    @Test
    void parsesTheStandingsInTheOrderTheyAreRanked() throws Exception {
        server.enqueue(json("{\"status\":\"ok\",\"team\":\"Bravo\",\"eventOpen\":true,\"tiles\":[]," +
            "\"standings\":{\"teamCount\":7,\"teams\":[" +
            "{\"rank\":1,\"team\":\"Zed\",\"points\":5,\"completed\":2,\"remaining\":3,\"yours\":false}," +
            "{\"rank\":2,\"team\":\"Bravo\",\"points\":3,\"completed\":1,\"remaining\":4,\"yours\":true}]}}"));

        BingoBoard board = client.fetchBoard("Jake").get(5, TimeUnit.SECONDS).getBoard();

        assertEquals(new TeamStandings(7, Arrays.asList(
            new TeamStandings.Row(1, "Zed", 5, 2, 3, false),
            new TeamStandings.Row(2, "Bravo", 3, 1, 4, true))), board.getStandings());
    }

    /** The event and the team views arrive in one response, and neither may displace the other. */
    @Test
    void keepsTheEventAndTheTeamViewsOfOneResponse() throws Exception {
        server.enqueue(json("{\"status\":\"ok\",\"apiVersion\":3,\"minClientApiVersion\":2,"
            + "\"eventId\":\"event-one-0123\",\"team\":\"Bravo\",\"eventOpen\":true,\"tiles\":[],"
            + "\"activity\":[],\"standings\":{\"teamCount\":4,\"teams\":[]}}"));

        BingoBoard board = client.fetchBoard("Jake").get(5, TimeUnit.SECONDS).getBoard();

        assertEquals("event-one-0123", board.getEvent().getId());
        assertEquals(Collections.emptyList(), board.getActivity());
        assertEquals(4, board.getStandings().getTeamCount());
    }

    /** An older backend is not the same as a team that has done nothing. */
    @Test
    void aBackendThatSendsNoTeamViewsStillLoadsTheBoard() throws Exception {
        server.enqueue(json("{\"status\":\"ok\",\"team\":\"Team One\",\"eventOpen\":true,\"tiles\":[]}"));

        BoardResult result = client.fetchBoard("Jake").get(5, TimeUnit.SECONDS);

        assertTrue(result.isSuccess());
        assertNull(result.getBoard().getActivity());
        assertNull(result.getBoard().getStandings());
    }

    @Test
    void preservesTheCurrentBoardWhenTheBackendRejectsTheToken() throws Exception {
        server.enqueue(json("{\"status\":\"error\",\"error\":\"bad_token\",\"tiles\":[]}"));

        BoardResult result = client.fetchBoard("Jake").get(5, TimeUnit.SECONDS);

        assertFalse(result.isSuccess());
        assertNull(result.getBoard());
        assertEquals("bad_token", result.getBackendError());
    }

    /** A rejection carries no tiles at all, and its reason must still survive the fetch. */
    @Test
    void reportsTheBackendReasonWhenTheRejectionOmitsTiles() throws Exception {
        server.enqueue(json("{\"status\":\"error\",\"error\":\"Error: missing sheet tab: Items\"}"));

        BoardResult result = client.fetchBoard("Jake").get(5, TimeUnit.SECONDS);

        assertFalse(result.isSuccess());
        assertEquals("Error: missing sheet tab: Items", result.getBackendError());
    }

    /** A failed round trip has no backend reason, so the panel falls back to connection advice. */
    @Test
    void reportsNoReasonWhenTheBoardResponseNeverArrives() throws Exception {
        server.enqueue(new MockResponse().setResponseCode(404));

        BoardResult result = client.fetchBoard("Jake").get(5, TimeUnit.SECONDS);

        assertFalse(result.isSuccess());
        assertNull(result.getBackendError());
    }

    @Test
    void postsTheClaimWithTokenAndIdempotencyKey() throws Exception {
        server.enqueue(json("{\"status\":\"claimed\",\"team\":\"Team One\",\"tileId\":\"rare-drop\"," +
            "\"tileName\":\"Any rare drop\",\"itemId\":4151," +
            "\"itemName\":\"Abyssal whip\",\"progress\":2,\"required\":2,\"complete\":true," +
            "\"claimedItems\":[{\"id\":11832,\"name\":\"Bandos chestplate\"},{\"id\":4151,\"name\":\"Abyssal whip\"}]," +
            "\"remaining\":3,\"total\":4}"));

        ClaimResponse response = client.submitClaim(claim()).get(5, TimeUnit.SECONDS);

        assertTrue(response.isClaimed());
        assertEquals("Team One", response.getTeam());
        assertEquals("rare-drop", response.getTileId());
        assertEquals(2, response.getProgress());
        assertEquals(2, response.getRequired());
        assertTrue(response.isComplete());
        assertEquals(2, response.getClaimedItems().size());
        assertEquals(3, response.getRemaining());

        RecordedRequest request = server.takeRequest();
        assertEquals("POST", request.getMethod());
        JsonObject body = new JsonParser().parse(request.getBody().readUtf8()).getAsJsonObject();
        assertEquals("secret-token", body.get("token").getAsString(), "the client injects the configured token");
        assertEquals(4151, body.get("itemId").getAsInt());
        assertEquals("claim-abc", body.get("claimId").getAsString());
        assertEquals("Jake", body.get("rsn").getAsString());
        assertFalse(body.has("accountHash"), "account hashes must not leave the client");
        assertFalse(body.has("quantity"), "stack size is not part of the claim contract");
    }

    @Test
    void parsesAProgressResponseAsAnAnnounceableResolvedOutcome() throws Exception {
        server.enqueue(json("{\"status\":\"progress\",\"team\":\"Team One\",\"tileId\":\"rare-drop\"," +
            "\"tileName\":\"Any rare drop\",\"itemId\":4151,\"itemName\":\"Abyssal whip\"," +
            "\"progress\":1,\"required\":2,\"complete\":false,\"remaining\":4,\"total\":4}"));

        ClaimResponse response = client.submitClaim(claim()).get(5, TimeUnit.SECONDS);

        assertTrue(response.isProgress());
        assertTrue(response.isAnnounceable());
        assertTrue(response.isResolvedOutcome());
        assertFalse(response.isComplete());
        assertEquals(1, response.getProgress());
        assertEquals(2, response.getRequired());
    }

    @Test
    void parsesADuplicateResponseWithoutTreatingItAsClaimed() throws Exception {
        server.enqueue(json("{\"status\":\"duplicate\",\"team\":\"Team One\",\"itemId\":4151," +
            "\"itemName\":\"Abyssal whip\",\"claimedBy\":\"Teammate\",\"remaining\":4}"));

        ClaimResponse response = client.submitClaim(claim()).get(5, TimeUnit.SECONDS);

        assertFalse(response.isClaimed());
        assertEquals(BingoResponses.DUPLICATE, response.getStatus());
        assertEquals("Teammate", response.getClaimedBy());
    }

    /** A retried claim reuses the caller's claimId, so the backend can answer with a replay. */
    @Test
    void retriesServerErrorsAndSucceeds() throws Exception {
        server.enqueue(new MockResponse().setResponseCode(500));
        server.enqueue(json("{\"status\":\"claimed\",\"itemId\":4151,\"remaining\":1}"));

        ClaimResponse response = client.submitClaim(claim()).get(15, TimeUnit.SECONDS);

        assertNotNull(response);
        assertTrue(response.isClaimed());
        assertEquals(2, server.getRequestCount());

        String first = server.takeRequest().getBody().readUtf8();
        String second = server.takeRequest().getBody().readUtf8();
        assertEquals(
            new JsonParser().parse(first).getAsJsonObject().get("claimId").getAsString(),
            new JsonParser().parse(second).getAsJsonObject().get("claimId").getAsString(),
            "the retry must reuse the claimId or the backend cannot deduplicate it"
        );
    }

    @Test
    void retriesApplicationLevelRetryableErrorsWithTheSameClaimId() throws Exception {
        server.enqueue(json("{\"status\":\"error\",\"error\":\"lock_timeout\",\"retryable\":true}"));
        server.enqueue(json("{\"status\":\"claimed\",\"itemId\":4151,\"remaining\":1,\"total\":2}"));

        ClaimResponse response = client.submitClaim(claim()).get(15, TimeUnit.SECONDS);

        assertNotNull(response);
        assertTrue(response.isClaimed());
        assertEquals(2, server.getRequestCount());

        String first = server.takeRequest().getBody().readUtf8();
        String second = server.takeRequest().getBody().readUtf8();
        assertEquals(
            new JsonParser().parse(first).getAsJsonObject().get("claimId").getAsString(),
            new JsonParser().parse(second).getAsJsonObject().get("claimId").getAsString()
        );
    }

    /** The queue spaces its own retries out, and each request can count against the claim cap. */
    @Test
    void aSingleSubmissionIsNotRetried() throws Exception {
        server.enqueue(new MockResponse().setResponseCode(503));
        server.enqueue(json("{\"status\":\"error\",\"error\":\"lock_timeout\",\"retryable\":true}"));

        assertNull(client.submitClaimOnce(claim()).get(5, TimeUnit.SECONDS));
        assertEquals("lock_timeout",
            client.submitClaimOnce(claim()).get(5, TimeUnit.SECONDS).getError());
        assertEquals(2, server.getRequestCount());
    }

    @Test
    void doesNotRetryClientErrors() throws Exception {
        server.enqueue(new MockResponse().setResponseCode(404));

        ClaimResponse response = client.submitClaim(claim()).get(5, TimeUnit.SECONDS);

        assertNull(response);
        assertEquals(1, server.getRequestCount());
    }

    /** Apps Script serves an HTML error page when the deployment access level is wrong. */
    @Test
    void survivesANonJsonResponse() throws Exception {
        server.enqueue(new MockResponse()
            .setHeader("Content-Type", "text/html")
            .setBody("<!DOCTYPE html><html><body>Sorry, unable to open the file</body></html>"));

        assertNull(client.submitClaim(claim()).get(5, TimeUnit.SECONDS));
    }

    @Test
    void returnsEmptyBoardWhenNotConfigured() throws Exception {
        when(config.backendUrl()).thenReturn("");
        assertEquals(BingoBoard.EMPTY.getTiles(),
            client.fetchBoard("Jake").get(5, TimeUnit.SECONDS).getBoard().getTiles());
        assertEquals(0, server.getRequestCount());
    }

    /**
     * RuneLite hands every plugin the same single-threaded scheduler, so a request that waited
     * on it would stall every other plugin's scheduled work for the length of the round trip,
     * up to ten seconds per attempt on OkHttp's default timeouts.
     */
    @Test
    void doesNotHoldTheSharedSchedulerThreadWhileARequestIsInFlight() throws Exception {
        ScheduledExecutorService shared = Executors.newSingleThreadScheduledExecutor();
        BingoClient onSharedThread = new BingoClient(new OkHttpClient(), new Gson(), shared, config);
        server.enqueue(json("{\"status\":\"claimed\",\"itemId\":4151,\"remaining\":1}")
            .setHeadersDelay(3, TimeUnit.SECONDS));

        try {
            CompletableFuture<ClaimResponse> pending = onSharedThread.submitClaim(claim());

            CountDownLatch otherPluginWork = new CountDownLatch(1);
            shared.execute(otherPluginWork::countDown);

            assertTrue(otherPluginWork.await(2, TimeUnit.SECONDS),
                "work queued behind an in-flight bingo request must not wait for the response");
            assertTrue(pending.get(15, TimeUnit.SECONDS).isClaimed());
        } finally {
            shared.shutdownNow();
        }
    }

    /**
     * RuneLite shuts its shared executor down at client exit. A rejection must surface as a
     * completed future rather than escaping to the caller, or {@code BingoDetector} never
     * clears its in-flight marker for the item.
     */
    @Test
    void completesTheFutureWhenTheExecutorRejectsTheFirstAttempt() throws Exception {
        executor.shutdownNow();

        assertNull(client.submitClaim(claim()).get(5, TimeUnit.SECONDS));
        assertEquals(0, server.getRequestCount());
    }

    @Test
    void completesTheFutureWhenTheExecutorRejectsARetry() throws Exception {
        ScheduledExecutorService rejectsRetries = mock(ScheduledExecutorService.class);
        doAnswer(invocation -> {
            invocation.getArgument(0, Runnable.class).run();
            return null;
        }).when(rejectsRetries).execute(any(Runnable.class));
        when(rejectsRetries.schedule(any(Runnable.class), anyLong(), any(TimeUnit.class)))
            .thenThrow(new RejectedExecutionException("executor shutting down"));

        BingoClient shuttingDown = new BingoClient(new OkHttpClient(), new Gson(), rejectsRetries, config);
        server.enqueue(new MockResponse().setResponseCode(500));

        assertNull(shuttingDown.submitClaim(claim()).get(5, TimeUnit.SECONDS));
        assertEquals(1, server.getRequestCount());
    }

    // ------------------------------------------------------------------

    private static ListAppender<ILoggingEvent> captureLogs() {
        ListAppender<ILoggingEvent> appender = new ListAppender<>();
        appender.start();
        ((Logger) LoggerFactory.getLogger(BingoClient.class)).addAppender(appender);
        return appender;
    }

    private static void releaseLogs(ListAppender<ILoggingEvent> appender) {
        ((Logger) LoggerFactory.getLogger(BingoClient.class)).detachAppender(appender);
        appender.stop();
    }

    private static long httpsWarnings(ListAppender<ILoggingEvent> appender) {
        return appender.list.stream()
            .filter(event -> event.getLevel() == Level.WARN)
            .filter(event -> event.getFormattedMessage().contains("must use HTTPS"))
            .count();
    }

    private static ClaimRequest claim() {
        ClaimRequest claim = new ClaimRequest();
        claim.setRsn("Jake");
        claim.setItemId(4151);
        claim.setItemName("Abyssal whip");
        claim.setSource("Abyssal demon");
        claim.setClaimId("claim-abc");
        return claim;
    }

    private static MockResponse json(String body) {
        return new MockResponse().setHeader("Content-Type", "application/json").setBody(body);
    }
}
