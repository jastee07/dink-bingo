package dinkbingo;

import com.google.gson.Gson;
import com.google.gson.JsonParseException;
import dinkbingo.BingoResponses.ClaimRequest;
import dinkbingo.BingoResponses.ClaimResponse;
import lombok.Value;
import lombok.extern.slf4j.Slf4j;
import net.runelite.client.config.ConfigManager;
import org.jetbrains.annotations.Nullable;

import javax.inject.Inject;
import javax.inject.Singleton;
import java.time.Clock;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.Function;

/**
 * Every claim that has been sent and not yet decided, kept until the backend decides it.
 * <p>
 * A claim is saved before its first request, so an outage, a logout, or a closed client cannot
 * lose the drop. It leaves only when the plugin has dealt with a decision ({@link #settle}) or the
 * player discards it, and every send reuses its claim id, so a claim the Sheet already recorded
 * comes back as the original answer.
 * <p>
 * A claim is only ever sent for the player who got the drop, and only while the backend serves the
 * event it belongs to. Retries follow a successful board load, which is what proves both.
 */
@Slf4j
@Singleton
public class PendingClaims {

    /**
     * Below the backend's cap of 30 new claims per player per window, so a full queue can be
     * delivered after an outage without being refused.
     */
    static final int MAX_CLAIMS = 25;

    /**
     * One setting per claim rather than one list, so two clients sharing a profile add and remove
     * their own claims without overwriting each other's.
     */
    static final String KEY_PREFIX = "pendingClaim.";

    private static final long FIRST_RETRY_MS = TimeUnit.MINUTES.toMillis(1);
    private static final long MAX_RETRY_MS = TimeUnit.MINUTES.toMillis(15);

    /** The backend counts claims in windows of this length, so retrying sooner cannot help. */
    private static final long RATE_LIMIT_MS = TimeUnit.MINUTES.toMillis(10);

    /** What a claim is waiting for, for the sidebar. */
    public enum Status { WAITING, SENDING, OTHER_EVENT, OTHER_PLAYER }

    /** One row of the sidebar list. */
    @Value
    public static class Item {
        PendingClaim claim;
        Status status;
    }

    private final BingoClient bingoClient;
    private final ConfigManager configManager;
    private final Gson gson;
    private final DropPictures pictures;
    private final Clock clock;

    // Everything below is guarded by this.
    private final Map<String, PendingClaim> claims = new LinkedHashMap<>();

    /** Claims with a request out, or with a decision the plugin has not dealt with yet. */
    private final Set<String> busy = new HashSet<>();

    /** Moves on whenever outstanding responses stop being ours to act on. */
    private long generation;
    private boolean retrying;
    private int failures;
    private long retryAt;

    /** Whether the last failure was a lost connection, which the next loaded board disproves. */
    private boolean unreachable;

    /** Who and which event the last loaded board was for. */
    private boolean boardSeen;
    @Nullable
    private String player;
    @Nullable
    private String eventId;

    private volatile Runnable changeListener = () -> {
    };

    @Inject
    public PendingClaims(
        BingoClient bingoClient, ConfigManager configManager, Gson gson, DropPictures pictures
    ) {
        this(bingoClient, configManager, gson, pictures, Clock.systemUTC());
    }

    PendingClaims(
        BingoClient bingoClient, ConfigManager configManager, Gson gson, DropPictures pictures,
        Clock clock
    ) {
        this.pictures = pictures;
        this.bingoClient = bingoClient;
        this.configManager = configManager;
        this.gson = gson;
        this.clock = clock;
    }

    /** Called on any thread whenever {@link #snapshot()} may have changed. */
    public void setChangeListener(Runnable listener) {
        this.changeListener = listener;
    }

    // ------------------------------------------------------------------
    // lifecycle
    // ------------------------------------------------------------------

    /** Replace what is held with what the current profile has saved. */
    public void load() {
        synchronized (this) {
            releaseLocked();
            claims.clear();
            failures = 0;
            retryAt = 0;
            unreachable = false;
            boardSeen = false;
            String prefix = BingoConfig.GROUP + "." + KEY_PREFIX;
            for (String key : configManager.getConfigurationKeys(prefix)) {
                String name = key.substring(BingoConfig.GROUP.length() + 1);
                PendingClaim claim = read(name);
                if (claim == null) {
                    log.warn("Removing a saved bingo claim that cannot be read");
                    configManager.unsetConfiguration(BingoConfig.GROUP, name);
                } else if (claims.size() < MAX_CLAIMS) {
                    claims.put(claim.getClaimId(), claim);
                }
            }
        }
        changeListener.run();
    }

    @Nullable
    private PendingClaim read(String name) {
        try {
            PendingClaim claim = gson.fromJson(
                configManager.getConfiguration(BingoConfig.GROUP, name), PendingClaim.class);
            return claim != null && claim.isUsable()
                && name.equals(KEY_PREFIX + claim.getClaimId()) ? claim : null;
        } catch (JsonParseException e) {
            return null;
        }
    }

    /**
     * Stop acting on responses that are still on their way, for a logout or a shutdown.
     * <p>
     * The claims stay. If one of those requests was recorded after all, the next send of the same
     * claim id returns the original answer, and it is announced then.
     */
    public void release() {
        pictures.saveAll();
        synchronized (this) {
            releaseLocked();
        }
        changeListener.run();
    }

    private void releaseLocked() {
        generation++;
        busy.clear();
        retrying = false;
    }

    /**
     * The backend URL or token changed. Claims that name their event wait for it to come back;
     * one that does not could only be sent to whatever event is there now, so it is dropped.
     */
    public void connectionChanged() {
        synchronized (this) {
            releaseLocked();
            claims.values().removeIf(claim -> claim.getEventId() == null);
            failures = 0;
            retryAt = 0;
            boardSeen = false;
        }
        changeListener.run();
    }

    // ------------------------------------------------------------------
    // sending
    // ------------------------------------------------------------------

    /**
     * Save a new claim and send it. Completes with null if {@link #release} overtook the answer.
     */
    public CompletableFuture<ClaimOutcome> submit(ClaimRequest request) {
        PendingClaim claim = PendingClaim.of(request);
        long sentIn;
        pictures.take(claim.getClaimId(), claim.getItemName());
        synchronized (this) {
            sentIn = generation;
            if (claim.getRsn() != null && claims.size() < MAX_CLAIMS) {
                claims.put(claim.getClaimId(), claim);
                busy.add(claim.getClaimId());
                save(claim);
            }
        }
        return send(claim, sentIn, bingoClient::submitClaim);
    }

    /** Whether this player's drop of this item in this event is already waiting for an answer. */
    public synchronized boolean isPending(int itemId, @Nullable String event, @Nullable String rsn) {
        for (PendingClaim claim : claims.values()) {
            if (claim.getItemId() == itemId && Objects.equals(claim.getEventId(), event)
                && claim.isFor(rsn)) {
                return true;
            }
        }
        return false;
    }

    /**
     * A board loaded for this player, so send what is waiting for that player and event.
     * <p>
     * One claim at a time and one request each, stopping at the first that gets no decision:
     * whatever stopped it would stop the rest, and each try can count against the claim cap.
     */
    public void retry(String rsn, EventInfo event, Consumer<ClaimOutcome> listener) {
        long sentIn;
        synchronized (this) {
            player = rsn;
            eventId = event.getId();
            boardSeen = true;
            if (retrying || clock.millis() < retryAt && !unreachable) {
                sentIn = -1;
            } else {
                retrying = true;
                sentIn = generation;
            }
        }
        changeListener.run();
        if (sentIn >= 0) {
            retryNext(sentIn, listener);
        }
    }

    private void retryNext(long sentIn, Consumer<ClaimOutcome> listener) {
        PendingClaim next;
        synchronized (this) {
            if (sentIn != generation) {
                return;
            }
            next = claims.values().stream()
                .filter(claim -> !busy.contains(claim.getClaimId()) && isSendable(claim))
                .min(Comparator.comparingInt(PendingClaim::getAttempts)
                    .thenComparingLong(PendingClaim::getDroppedAt))
                .orElse(null);
            if (next == null) {
                retrying = false;
                return;
            }
            busy.add(next.getClaimId());
        }
        changeListener.run();
        send(next, sentIn, bingoClient::submitClaimOnce).thenAccept(outcome -> {
            if (outcome == null) {
                return;
            }
            listener.accept(outcome);
            if (outcome.isDecided()) {
                retryNext(sentIn, listener);
            }
        });
    }

    private CompletableFuture<ClaimOutcome> send(
        PendingClaim claim, long sentIn,
        Function<ClaimRequest, CompletableFuture<ClaimResponse>> request
    ) {
        CompletableFuture<ClaimResponse> response;
        try {
            response = request.apply(claim.toRequest());
        } catch (RuntimeException e) {
            // The client is expected to report every failure through the future, but a claim
            // left busy by a throw would never be sent again.
            log.warn("Bingo claim for {} was not submitted", claim.getItemId(), e);
            response = CompletableFuture.completedFuture(null);
        }
        return response.handle((answer, error) ->
            conclude(claim, error == null ? answer : null, sentIn));
    }

    @Nullable
    private ClaimOutcome conclude(
        PendingClaim claim, @Nullable ClaimResponse response, long sentIn
    ) {
        String id = claim.getClaimId();
        boolean decided = response != null
            && (response.isResolvedOutcome() || BingoErrors.isFinalClaimError(response.getError()));
        boolean held = false;
        synchronized (this) {
            if (sentIn != generation) {
                return null;
            }
            if (decided) {
                // Stays busy until the plugin settles it, so it cannot be sent and announced
                // a second time in between.
                failures = 0;
                unreachable = false;
            } else {
                String error = response == null ? null : BingoErrors.code(response.getError());
                backOff(error, response == null);
                busy.remove(id);
                retrying = false;
                if (claims.containsKey(id)) {
                    PendingClaim failed = claim.failed(error);
                    claims.put(id, failed);
                    save(failed);
                    held = true;
                }
            }
        }
        boolean pictureSaved = false;
        if (decided) {
            pictures.drop(id);
        } else {
            pictureSaved = pictures.save(id);
        }
        changeListener.run();
        return new ClaimOutcome(claim, response, decided, held, pictureSaved);
    }

    private void backOff(@Nullable String error, boolean noAnswer) {
        long delay = Math.min(FIRST_RETRY_MS << Math.min(failures, 10), MAX_RETRY_MS);
        failures++;
        if (BingoErrors.isRateLimited(error)) {
            delay = Math.max(delay, RATE_LIMIT_MS);
        }
        retryAt = clock.millis() + delay;
        unreachable = noAnswer;
    }

    /** The board that a retry was waiting for did not load. */
    public synchronized void boardFailed() {
        if (hasSendable()) {
            backOff(null, true);
        }
    }

    /** The player asked, so do not wait out the delay. */
    public synchronized void retrySoon() {
        retryAt = 0;
    }

    /** Whether something is waiting that a board load would now send. */
    public synchronized boolean isRetryDue() {
        return !retrying && clock.millis() >= retryAt && hasSendable();
    }

    private boolean hasSendable() {
        for (PendingClaim claim : claims.values()) {
            if (!busy.contains(claim.getClaimId()) && isSendable(claim)) {
                return true;
            }
        }
        return false;
    }

    private boolean isSendable(PendingClaim claim) {
        return statusOf(claim) == Status.WAITING;
    }

    /** Before any board has loaded there is nothing to compare with, so everything is waiting. */
    private Status statusOf(PendingClaim claim) {
        if (boardSeen && !claim.isFor(player)) {
            return Status.OTHER_PLAYER;
        }
        // Only a claim that names no event may go to a backend that names one: it was made on
        // this same connection, before the organizer updated the script.
        if (boardSeen && claim.getEventId() != null && !claim.getEventId().equals(eventId)) {
            return Status.OTHER_EVENT;
        }
        return Status.WAITING;
    }

    // ------------------------------------------------------------------
    // leaving the queue
    // ------------------------------------------------------------------

    /** The decision has been announced or reported, so the claim is finished. */
    public void settle(String claimId) {
        synchronized (this) {
            busy.remove(claimId);
            remove(claimId);
        }
        changeListener.run();
    }

    /** The decision could not be dealt with now. The next send returns it again. */
    public void putBack(String claimId) {
        synchronized (this) {
            busy.remove(claimId);
        }
        changeListener.run();
    }

    /** The player gave up on a claim. Returns false while it is being sent. */
    public boolean discard(String claimId) {
        synchronized (this) {
            if (busy.contains(claimId) || !remove(claimId)) {
                return false;
            }
        }
        changeListener.run();
        return true;
    }

    private boolean remove(String claimId) {
        PendingClaim removed = claims.remove(claimId);
        if (removed != null && removed.getEventId() != null) {
            configManager.unsetConfiguration(BingoConfig.GROUP, KEY_PREFIX + claimId);
        }
        return removed != null;
    }

    private void save(PendingClaim claim) {
        // Without an event id nothing could stop the next run from sending it to another event.
        if (claim.getEventId() != null) {
            configManager.setConfiguration(
                BingoConfig.GROUP, KEY_PREFIX + claim.getClaimId(), gson.toJson(claim));
        }
    }

    /** What the sidebar lists, oldest first. A first try still in progress is not listed. */
    public synchronized List<Item> snapshot() {
        List<Item> items = new ArrayList<>();
        for (PendingClaim claim : claims.values()) {
            boolean sending = busy.contains(claim.getClaimId());
            if (!sending || claim.getAttempts() > 0) {
                items.add(new Item(claim, sending ? Status.SENDING : statusOf(claim)));
            }
        }
        items.sort(Comparator.comparingLong(item -> item.getClaim().getDroppedAt()));
        return Collections.unmodifiableList(items);
    }
}
