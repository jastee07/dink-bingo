package dinkbingo;

import com.google.gson.Gson;
import dinkbingo.BingoResponses.ClaimRequest;
import dinkbingo.BingoResponses.ClaimResponse;
import dinkbingo.PendingClaims.Status;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.stream.Collectors;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.atLeast;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * A drop must survive anything short of the backend deciding it, and must be claimed exactly once
 * however many times it is sent.
 */
class PendingClaimsTest {

    private static final EventInfo EVENT = event("event-one-0123");
    private static final EventInfo NEXT_EVENT = event("event-two-0123");

    private final BingoClient client = mock(BingoClient.class);
    private final FakeConfig config = new FakeConfig();
    private final DropPictures pictures = mock(DropPictures.class);
    private final TestClock clock = new TestClock();
    private final List<ClaimOutcome> outcomes = new ArrayList<>();
    private PendingClaims pending;

    @BeforeEach
    void setUp() {
        pending = newRun();
        answerFirst(null);
        answerRetry(null);
    }

    // ------------------------------------------------------------------
    // surviving
    // ------------------------------------------------------------------

    /** The client can close at any moment, so the claim is on disk before the request is. */
    @Test
    void aClaimIsSavedBeforeItsFirstRequest() {
        when(client.submitClaim(any())).thenAnswer(call -> {
            assertEquals(1, config.saved.size());
            return new CompletableFuture<>();
        });

        pending.submit(claim("a-1", 4151));

        assertTrue(pending.snapshot().isEmpty(), "an ordinary first try is not shown as waiting");
        assertEquals(1, waiting(newRun()), "a client that closed mid-request finds it again");
    }

    @Test
    void everyRetryIncludingAfterARestartIsTheSameClaim() {
        pending.submit(claim("a-1", 4151));
        retry(pending, EVENT);
        retry(pending, EVENT);
        PendingClaims restarted = newRun();
        answerRetry(response(BingoResponses.CLAIMED));
        retry(restarted, EVENT);

        ArgumentCaptor<ClaimRequest> sent = ArgumentCaptor.forClass(ClaimRequest.class);
        verify(client, times(3)).submitClaimOnce(sent.capture());
        for (ClaimRequest request : sent.getAllValues()) {
            ClaimRequest original = claim("a-1", 4151);
            assertEquals(original, request);
        }
        ClaimOutcome last = outcomes.get(outcomes.size() - 1);
        assertTrue(last.isDecided());
        assertEquals(3, last.getClaim().getAttempts(), "the count survives too");
    }

    @Test
    void nothingSecretIsSaved() {
        when(client.submitClaim(any())).thenAnswer(call -> {
            call.<ClaimRequest>getArgument(0).setToken("secret-token");
            return CompletableFuture.completedFuture(
                error("Error: https://script.example/exec?token=secret-token"));
        });

        pending.submit(claim("a-1", 4151));

        String saved = config.saved.toString();
        assertFalse(saved.contains("secret-token"), saved);
        assertFalse(saved.contains("http"), saved);
        assertEquals(BingoErrors.OTHER, only(pending).getClaim().getLastError());
    }

    @Test
    void anUnreadableSavedClaimIsRemovedAndTheRestLoad() {
        pending.submit(claim("a-1", 4151));
        config.saved.put(PendingClaims.KEY_PREFIX + "b-2", "{not json");
        config.saved.put(PendingClaims.KEY_PREFIX + "c-3", "{\"claimId\":\"c-3\"}");
        config.saved.put(PendingClaims.KEY_PREFIX + "d-4",
            config.saved.get(PendingClaims.KEY_PREFIX + "a-1"));
        config.saved.put("eventToken", "untouched");

        assertEquals(1, waiting(newRun()));
        assertEquals(2, config.saved.size(), config.saved.toString());
    }

    /** Taken at the drop whatever happens next, but only kept if the claim has to wait. */
    @Test
    void theDropIsPicturedAndThePictureIsOnlySavedForAClaimThatWaits() {
        when(pictures.save("a-1")).thenReturn(true);

        assertTrue(pending.submit(claim("a-1", 1)).join().isPictureSaved());
        answerFirst(response(BingoResponses.CLAIMED));
        assertFalse(pending.submit(claim("a-2", 2)).join().isPictureSaved());

        verify(pictures).take("a-1", "Abyssal whip");
        verify(pictures).take("a-2", "Abyssal whip");
        verify(pictures).drop("a-2");
        verify(pictures, never()).save("a-2");

        pending.release();
        verify(pictures).saveAll();
    }

    // ------------------------------------------------------------------
    // leaving
    // ------------------------------------------------------------------

    /** Decided, but kept until the plugin has announced it. */
    @Test
    void everyDecisionLeavesTheQueueOnceSettled() {
        List<ClaimResponse> decisions = new ArrayList<>();
        for (String status : Arrays.asList(BingoResponses.CLAIMED, BingoResponses.PROGRESS,
            BingoResponses.DUPLICATE, BingoResponses.NOT_ON_BOARD, BingoResponses.NOT_ON_TEAM,
            BingoResponses.EVENT_CLOSED)) {
            decisions.add(response(status));
        }
        for (String code : Arrays.asList("event_changed", "claim_id_conflict", "bad_claim_id",
            "bad_request")) {
            decisions.add(error(code));
        }
        int n = 0;
        for (ClaimResponse decision : decisions) {
            String id = "a-" + n++;
            answerFirst(decision);
            ClaimOutcome outcome = pending.submit(claim(id, 4151)).join();
            assertTrue(outcome.isDecided(), decision.toString());
            assertEquals(1, config.saved.size(), "kept until it is dealt with");
            retry(pending, EVENT);
            pending.settle(id);
            assertTrue(config.saved.isEmpty(), decision.toString());
        }
        verify(client, never()).submitClaimOnce(any());
    }

    @Test
    void aFailureThatIsNotADecisionKeepsTheClaim() {
        int n = 0;
        for (String code : Arrays.asList("lock_timeout", "rate_limited", "bad_token",
            "unknown_action", "client_outdated", "Error: Claims row 7", null)) {
            answerFirst(code == null ? null : error(code));
            ClaimOutcome outcome = pending.submit(claim("a-" + n++, n)).join();
            assertFalse(outcome.isDecided(), code);
            assertTrue(outcome.isHeld(), code);
        }
        assertEquals(n, waiting(pending));
        assertEquals(n, config.saved.size());
    }

    @Test
    void aThrowingClientKeepsTheClaim() {
        when(client.submitClaim(any())).thenThrow(new IllegalStateException("boom"));

        assertTrue(pending.submit(claim("a-1", 4151)).join().isHeld());
        assertEquals(1, waiting(pending));
    }

    @Test
    void thePlayerCanDiscardAClaimThatIsNotBeingSent() {
        pending.submit(claim("a-1", 4151));
        CompletableFuture<ClaimResponse> request = new CompletableFuture<>();
        when(client.submitClaimOnce(any())).thenReturn(request);
        retry(pending, EVENT);
        assertEquals(Status.SENDING, only(pending).getStatus());
        assertFalse(pending.discard("a-1"));

        request.complete(null);
        assertTrue(pending.discard("a-1"));
        assertFalse(pending.discard("a-1"));
        assertTrue(pending.snapshot().isEmpty());
        assertTrue(config.saved.isEmpty());
    }

    // ------------------------------------------------------------------
    // limits
    // ------------------------------------------------------------------

    @Test
    void theQueueIsBoundedAndSaysWhenAClaimDidNotFit() {
        for (int i = 0; i < PendingClaims.MAX_CLAIMS; i++) {
            assertTrue(pending.submit(claim("a-" + i, i + 1)).join().isHeld());
        }
        ClaimOutcome extra = pending.submit(claim("extra-1", 4151)).join();

        assertFalse(extra.isHeld());
        assertEquals(PendingClaims.MAX_CLAIMS, config.saved.size());
        assertFalse(pending.isPending(4151, EVENT.getId(), "Jake"), "a later drop may try again");

        // It was still sent, and an answer still counts.
        answerFirst(response(BingoResponses.CLAIMED));
        assertTrue(pending.submit(claim("extra-2", 4151)).join().isDecided());
    }

    /** Clears the queue in one pass, oldest first, without going past the backend's claim cap. */
    @Test
    void aRecoveredBackendTakesTheWholeQueueInOrder() {
        for (int i = 0; i < 3; i++) {
            ClaimRequest request = claim("a-" + i, i + 1);
            request.setDroppedAt(1000 - i);
            pending.submit(request);
        }
        answerRetry(response(BingoResponses.CLAIMED));

        retry(pending, EVENT);

        assertEquals(Arrays.asList("a-2", "a-1", "a-0"), outcomes.stream()
            .map(o -> o.getClaim().getClaimId()).collect(Collectors.toList()));
        assertTrue(PendingClaims.MAX_CLAIMS < 30, "the backend admits 30 new claims per window");
    }

    @Test
    void aPassStopsAtTheFirstFailureAndBacksOff() {
        pending.submit(claim("a-1", 1));
        pending.submit(claim("a-2", 2));
        answerRetry(error("lock_timeout"));
        clock.advance(Duration.ofHours(1));

        pending.retry("Jake", EVENT, outcomes::add);
        verify(client, times(1)).submitClaimOnce(any());

        // The board keeps loading, so only time can say the backend may be ready again.
        pending.retry("Jake", EVENT, outcomes::add);
        assertFalse(pending.isRetryDue());
        verify(client, times(1)).submitClaimOnce(any());

        pending.retrySoon();
        assertTrue(pending.isRetryDue(), "the player may ask for it sooner");
    }

    @Test
    void theDelayGrowsToALimitAndARefusalByTheCapWaitsOutTheWindow() {
        answerFirst(error("lock_timeout"));
        pending.submit(claim("a-1", 1));
        answerRetry(error("lock_timeout"));
        for (int minutes : new int[] {1, 2, 4, 8, 15, 15}) {
            clock.advance(Duration.ofMinutes(minutes).minusMillis(1));
            assertFalse(pending.isRetryDue(), minutes + " minutes");
            clock.advance(Duration.ofMillis(1));
            assertTrue(pending.isRetryDue(), minutes + " minutes");
            pending.retry("Jake", EVENT, outcomes::add);
        }

        PendingClaims limited = newRun();
        answerRetry(error("rate_limited"));
        limited.retry("Jake", EVENT, outcomes::add);
        clock.advance(Duration.ofMinutes(9));
        assertFalse(limited.isRetryDue());
        clock.advance(Duration.ofMinutes(1));
        assertTrue(limited.isRetryDue());
    }

    /** A board that loads proves the connection is back, so there is nothing to wait for. */
    @Test
    void aLoadedBoardEndsTheWaitAfterALostConnection() {
        pending.submit(claim("a-1", 1));
        pending.boardFailed();
        assertFalse(pending.isRetryDue());
        answerRetry(response(BingoResponses.CLAIMED));

        pending.retry("Jake", EVENT, outcomes::add);

        assertTrue(outcomes.get(0).isDecided());
    }

    // ------------------------------------------------------------------
    // events, players, and overtaken answers
    // ------------------------------------------------------------------

    @Test
    void aClaimIsNeverSentToAnotherEvent() {
        pending.submit(claim("a-1", 4151));

        retry(pending, NEXT_EVENT);
        retry(pending, EventInfo.UNIDENTIFIED);
        verify(client, never()).submitClaimOnce(any());
        assertEquals(Status.OTHER_EVENT, only(pending).getStatus());
        assertFalse(pending.isRetryDue(), "nothing to fetch a board for");
        assertFalse(pending.isPending(4151, NEXT_EVENT.getId(), "Jake"),
            "the new event's drop is a claim of its own");

        // The player went back to the first event.
        pending.connectionChanged();
        retry(pending, EVENT);
        verify(client, times(1)).submitClaimOnce(any());
    }

    @Test
    void aClaimWaitsForThePlayerWhoGotTheDrop() {
        pending.submit(claim("a-1", 4151));

        clock.advance(Duration.ofHours(1));
        pending.retry("Sam", EVENT, outcomes::add);
        verify(client, never()).submitClaimOnce(any());
        assertEquals(Status.OTHER_PLAYER, only(pending).getStatus());

        pending.retry("JAKE", EVENT, outcomes::add);
        verify(client, times(1)).submitClaimOnce(any());
    }

    /** Nothing could stop such a claim from landing in the next event, so it is not saved. */
    @Test
    void aClaimForAnOldBackendLastsOnlyAsLongAsTheConnection() {
        ClaimRequest request = claim("a-1", 4151);
        request.setEventId(null);
        pending.submit(request);

        assertTrue(config.saved.isEmpty());
        assertEquals(1, waiting(pending));
        pending.release();
        // The organizer updated the script: same token, so still the same event.
        retry(pending, EVENT);
        verify(client, times(1)).submitClaimOnce(any());

        pending.connectionChanged();
        assertTrue(pending.snapshot().isEmpty());
    }

    /**
     * The backend recorded the claim, but the player logged out before the answer arrived. The
     * same claim is sent again later, and only that answer is acted on.
     */
    @Test
    void anAnswerOvertakenByALogoutIsAskedForAgain() {
        CompletableFuture<ClaimResponse> request = new CompletableFuture<>();
        when(client.submitClaim(any())).thenReturn(request);
        CompletableFuture<ClaimOutcome> outcome = pending.submit(claim("a-1", 4151));

        pending.release();
        request.complete(response(BingoResponses.CLAIMED));

        assertNull(outcome.join());
        assertEquals(1, waiting(pending));
        ClaimResponse replay = response(BingoResponses.CLAIMED);
        replay.setReplay(true);
        answerRetry(replay);
        retry(pending, EVENT);
        assertEquals(1, outcomes.size());
        assertTrue(outcomes.get(0).isDecided());

        // Not settled yet, so it is not sent a second time. Put back, it is.
        retry(pending, EVENT);
        verify(client, times(1)).submitClaimOnce(any());
        pending.putBack("a-1");
        retry(pending, EVENT);
        verify(client, times(2)).submitClaimOnce(any());
    }

    @Test
    void loadingAnotherProfileShowsOnlyItsClaims() {
        pending.submit(claim("a-1", 4151));
        config.saved.clear();

        pending.load();

        assertTrue(pending.snapshot().isEmpty());
        verify(config.manager, atLeast(1)).getConfigurationKeys("dinkbingo.pendingClaim.");
    }

    // ------------------------------------------------------------------

    private PendingClaims newRun() {
        PendingClaims run = new PendingClaims(client, config.manager, new Gson(), pictures, clock);
        run.load();
        return run;
    }

    /** A board load long enough after the last failure for a retry to be due. */
    private void retry(PendingClaims claims, EventInfo event) {
        clock.advance(Duration.ofHours(1));
        claims.retry("Jake", event, outcomes::add);
    }

    private void answerFirst(ClaimResponse response) {
        when(client.submitClaim(any())).thenReturn(CompletableFuture.completedFuture(response));
    }

    private void answerRetry(ClaimResponse response) {
        when(client.submitClaimOnce(any())).thenReturn(CompletableFuture.completedFuture(response));
    }

    private static int waiting(PendingClaims claims) {
        return (int) claims.snapshot().stream()
            .filter(item -> item.getStatus() == Status.WAITING).count();
    }

    private static PendingClaims.Item only(PendingClaims claims) {
        assertEquals(1, claims.snapshot().size());
        return claims.snapshot().get(0);
    }

    static ClaimRequest claim(String id, int itemId) {
        ClaimRequest claim = new ClaimRequest();
        claim.setClaimId(id);
        claim.setEventId(EVENT.getId());
        claim.setRsn("Jake");
        claim.setItemId(itemId);
        claim.setItemName("Abyssal whip");
        claim.setSource("Abyssal demon");
        claim.setDroppedAt(1_700_000_000_000L);
        return claim;
    }

    private static ClaimResponse response(String status) {
        ClaimResponse response = new ClaimResponse();
        response.setStatus(status);
        return response;
    }

    private static ClaimResponse error(String code) {
        ClaimResponse response = response(BingoResponses.ERROR);
        response.setError(code);
        return response;
    }

    private static EventInfo event(String id) {
        return EventInfo.of(id, "", EventInfo.API_VERSION);
    }

    private static final class TestClock extends Clock {
        private Instant now = Instant.parse("2026-01-10T12:00:00Z");

        void advance(Duration by) {
            now = now.plus(by);
        }

        @Override
        public Instant instant() {
            return now;
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }
    }
}
