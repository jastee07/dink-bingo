package dinkbingo;

import org.jetbrains.annotations.Nullable;

import java.util.EnumSet;
import java.util.Set;

/**
 * The one place a backend {@code error} value is turned into words for a player.
 * <p>
 * A board fetch and a claim fail for the same reasons, but they used to explain themselves in
 * different places. The panel had a bounded, sanitized mapping; the claim path switched on
 * {@code status}, which is the literal string {@code "error"} for every failure, so every one
 * of them rendered as {@code Bingo: claim failed (error).} That is the moment a player most
 * needs to know whether the token is wrong, the deployment is stale, or the sheet is broken,
 * because a rare drop may need the organizer to intervene.
 * <p>
 * Both phrasings for a reason live on the same enum constant, so neither surface can be
 * reworded without the other being right there.
 */
final class BingoErrors {

    /**
     * Backend reasons are free text from a deployment the player does not control, so an
     * unrecognized one is bounded before it reaches a label or the chat box.
     */
    private static final int MAX_REASON_LENGTH = 80;

    /**
     * Shared wording for the family of errors that all mean "this deployment does not
     * understand the request", which is nearly always an outdated or misconfigured Apps Script.
     */
    private static final String REQUEST_BOARD =
        "The backend rejected the request. Check the Apps Script deployment.";
    private static final String REQUEST_CLAIM =
        "the backend rejected the request, so nothing was claimed. "
            + "The Apps Script deployment is probably out of date.";

    /** This plugin is older than the backend accepts. Sent by the backend, or decided here. */
    static final String CLIENT_OUTDATED = "client_outdated";

    /** The backend is older than this plugin works with. Only ever decided by this client. */
    static final String BACKEND_OUTDATED = "backend_outdated";

    /** Any backend reason this client does not recognize. */
    static final String OTHER = "other";

    private enum Reason {
        BAD_TOKEN(
            "bad_token",
            "Event token rejected. Check the token on the Config tab.",
            "your event token was rejected, so nothing was claimed. "
                + "Check the plugin's Event Token against the organizer's Config tab."),

        LOCK_TIMEOUT(
            "lock_timeout",
            "The backend is busy. Press Refresh to try again.",
            "the backend stayed busy, so nothing was claimed. "
                + "Tell the organizer if this keeps happening."),

        CLAIM_ID_CONFLICT(
            "claim_id_conflict",
            "The backend rejected the request. Check the Apps Script deployment.",
            "that claim id was already used for a different drop, so nothing was claimed. "
                + "Tell the organizer if this keeps happening."),

        BAD_CLAIM_ID(
            "bad_claim_id",
            "The backend rejected the request. Check the Apps Script deployment.",
            "the backend could not use that claim id, so nothing was claimed. "
                + "Tell the organizer if this keeps happening."),

        RATE_LIMITED(
            "rate_limited",
            "Too many requests. Wait a few minutes, then press Refresh.",
            "too many claims were sent under your name, so nothing was claimed. "
                + "Tell the organizer, who may need to add this drop by hand."),

        EVENT_CHANGED(
            "event_changed",
            "The organizer started a different event. Press Refresh.",
            "that drop belongs to a different event, so nothing was claimed. "
                + "The board is being refreshed."),

        CLIENT_OUTDATED(
            BingoErrors.CLIENT_OUTDATED,
            "This plugin is too old for the event. Update it, then press Refresh.",
            "this plugin is too old for the event, so nothing was claimed. Update it, and "
                + "tell the organizer about this drop."),

        /**
         * A claim the backend could read and refused because the player name or the item id
         * was missing. The current deployment returns this for a null local player or a
         * non-numeric item id, which is this client's submission, not an old copy of
         * {@code Code.gs}.
         */
        BAD_REQUEST(
            "bad_request",
            "The request was missing a player name or item id.",
            "the claim was missing a player name or item id, so nothing was claimed."),

        /**
         * The reasons that mean the deployment did not understand the request at all.
         * Marked on the constant rather than listed again in a predicate, so a new one cannot
         * be given wording without also being recognized by
         * {@link BingoErrors#isUnsupportedRequest}.
         * <p>
         * {@code bad_request} is deliberately not one of them.
         */
        BACKEND_OUTDATED(
            BingoErrors.BACKEND_OUTDATED,
            "The event's backend is too old for this plugin. Ask the organizer to update it.",
            REQUEST_CLAIM, true),
        BAD_JSON("bad_json", REQUEST_BOARD, REQUEST_CLAIM, true),
        POST_REQUIRED("post_required", REQUEST_BOARD, REQUEST_CLAIM, true),
        UNKNOWN_ACTION("unknown_action", REQUEST_BOARD, REQUEST_CLAIM, true);

        /** Refusals of the claim itself, which sending it again cannot change. */
        private static final Set<Reason> FINAL = EnumSet.of(
            CLAIM_ID_CONFLICT, BAD_CLAIM_ID, EVENT_CHANGED, BAD_REQUEST);

        private final String code;
        private final String board;
        private final String claim;
        private final boolean unsupportedRequest;

        Reason(String code, String board, String claim) {
            this(code, board, claim, false);
        }

        Reason(String code, String board, String claim, boolean unsupportedRequest) {
            this.code = code;
            this.board = board;
            this.claim = claim;
            this.unsupportedRequest = unsupportedRequest;
        }
    }

    private BingoErrors() {
    }

    /** Why the board could not be loaded, for the sidebar. */
    static String describeBoardError(@Nullable String backendError) {
        String error = normalize(backendError);
        if (error.isEmpty()) {
            return "Check your connection, then press Refresh";
        }
        Reason reason = lookup(error);
        return reason != null ? reason.board : "Backend error: " + summarize(error);
    }

    /**
     * Why a drop was not claimed, as a game-chat line.
     * <p>
     * Every message is a full sentence starting with {@code Bingo:} so it reads the same as an
     * accepted claim, and says plainly that nothing was claimed.
     */
    static String describeClaimError(@Nullable String backendError) {
        String error = normalize(backendError);
        if (error.isEmpty()) {
            // A response arrived and was refused, but named no reason. Treat it as a backend
            // problem rather than implying the player's connection is at fault.
            return "Bingo: the backend refused the claim without giving a reason.";
        }
        Reason reason = lookup(error);
        return "Bingo: " + (reason != null ? reason.claim
            : "the backend refused the claim: " + summarize(error));
    }

    /** No usable response ever arrived, and the claim could not be kept for later either. */
    static String describeUnresolvedClaim(@Nullable String itemName) {
        return "Bingo: couldn't reach the backend, so " + itemOrDrop(itemName)
            + " was not claimed, and too many claims are waiting to save it. Tell the organizer. "
            + "It will be tried again if you get it again.";
    }

    /** The claim has no decision yet and is queued. {@code code} is null if nothing answered. */
    static String describeHeldClaim(@Nullable String itemName, @Nullable String code) {
        return "Bingo: " + itemOrDrop(itemName) + " is not claimed yet. "
            + describePendingReason(code) + " The claim is saved and will be retried.";
    }

    /** Why a queued claim is still waiting, as one sentence. */
    static String describePendingReason(@Nullable String code) {
        if (code == null) {
            return "The backend could not be reached.";
        }
        Reason reason = lookup(code);
        if (reason == Reason.LOCK_TIMEOUT) {
            return "The backend is busy.";
        }
        if (reason == Reason.RATE_LIMITED) {
            return "Too many claims were sent, so this one waits a few minutes.";
        }
        return reason != null ? reason.board
            : "The backend reported an error. Tell the organizer if this lasts.";
    }

    private static String itemOrDrop(@Nullable String itemName) {
        return itemName == null || itemName.trim().isEmpty() ? "that drop" : summarize(itemName);
    }

    /**
     * A backend reason reduced to a known code, so nothing a backend chose to say is stored.
     * Anything unrecognized becomes {@link #OTHER}.
     */
    static String code(@Nullable String backendError) {
        Reason reason = lookup(normalize(backendError));
        return reason != null ? reason.code : OTHER;
    }

    /** Whether the backend refused the claim for good, rather than failing to handle it now. */
    static boolean isFinalClaimError(@Nullable String backendError) {
        Reason reason = lookup(normalize(backendError));
        return reason != null && Reason.FINAL.contains(reason);
    }

    static boolean isRateLimited(@Nullable String backendError) {
        return lookup(normalize(backendError)) == Reason.RATE_LIMITED;
    }

    /**
     * Whether a backend reason means the deployment did not understand the request at all,
     * which is what an Apps Script left on an old copy of {@code Code.gs} looks like from
     * here.
     */
    static boolean isUnsupportedRequest(@Nullable String backendError) {
        Reason reason = lookup(normalize(backendError));
        return reason != null && reason.unsupportedRequest;
    }

    /** Whether a backend reason means the backend was briefly busy and will likely recover. */
    static boolean isBusy(@Nullable String backendError) {
        return lookup(normalize(backendError)) == Reason.LOCK_TIMEOUT;
    }

    /** Whether the fix is to update this plugin rather than the deployment. */
    static boolean isClientOutdated(@Nullable String backendError) {
        return lookup(normalize(backendError)) == Reason.CLIENT_OUTDATED;
    }

    /** Whether a backend reason means the event token itself was refused. */
    static boolean isBadToken(@Nullable String backendError) {
        return lookup(normalize(backendError)) == Reason.BAD_TOKEN;
    }

    @Nullable
    private static Reason lookup(String error) {
        for (Reason reason : Reason.values()) {
            if (reason.code.equals(error)) {
                return reason;
            }
        }
        return null;
    }

    private static String normalize(@Nullable String backendError) {
        return backendError == null ? "" : backendError.trim();
    }

    /**
     * Collapses a backend reason to a single bounded line.
     * <p>
     * Callers always prefix the result, which keeps it from starting with {@code <html>} — Swing
     * would otherwise render a backend-controlled string as markup. Whitespace and control
     * characters collapse to single spaces so a multi-line stack trace cannot take over the
     * panel or spill across several chat lines. The untruncated value is already in the log.
     */
    static String summarize(String error) {
        StringBuilder out = new StringBuilder(error.length());
        boolean pendingSpace = false;
        for (int i = 0; i < error.length(); i++) {
            char c = error.charAt(i);
            if (Character.isWhitespace(c) || Character.isISOControl(c)) {
                pendingSpace = out.length() > 0;
                continue;
            }
            if (out.length() + (pendingSpace ? 2 : 1) > MAX_REASON_LENGTH) {
                return out.append('…').toString();
            }
            if (pendingSpace) {
                out.append(' ');
                pendingSpace = false;
            }
            out.append(c);
        }
        return out.toString();
    }
}
