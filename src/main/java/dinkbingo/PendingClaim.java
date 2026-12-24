package dinkbingo;

import dinkbingo.BingoResponses.ClaimRequest;
import lombok.Value;
import org.jetbrains.annotations.Nullable;

/**
 * One detected drop whose claim has no answer yet, as it is stored between client runs.
 * <p>
 * Holds what is needed to send the same claim again and nothing else. The event token is added
 * when a request is sent, so neither it nor the backend URL can end up in the saved copy.
 */
@Value
public class PendingClaim {

    /** Names come from the board and the client; this only stops an absurd one being stored. */
    private static final int MAX_TEXT = 100;

    /** Never changes, so however often the claim is sent it is the same operation. */
    String claimId;

    /** Null when the backend cannot name its events. Such a claim is never saved. */
    @Nullable
    String eventId;

    String rsn;

    int itemId;

    String itemName;

    String source;

    /** When the drop was detected, by this computer's clock. */
    long droppedAt;

    /** How many times sending it ended without an answer. */
    int attempts;

    /** A {@link BingoErrors} code, never the backend's own text. Null if nothing answered. */
    @Nullable
    String lastError;

    static PendingClaim of(ClaimRequest claim) {
        return new PendingClaim(claim.getClaimId(), claim.getEventId(), claim.getRsn(),
            claim.getItemId(), bounded(claim.getItemName()), bounded(claim.getSource()),
            claim.getDroppedAt(), 0, null);
    }

    PendingClaim failed(@Nullable String error) {
        return new PendingClaim(claimId, eventId, rsn, itemId, itemName, source, droppedAt,
            attempts + 1, error);
    }

    ClaimRequest toRequest() {
        ClaimRequest claim = new ClaimRequest();
        claim.setClaimId(claimId);
        claim.setEventId(eventId);
        claim.setRsn(rsn);
        claim.setItemId(itemId);
        claim.setItemName(itemName);
        claim.setSource(source);
        claim.setDroppedAt(droppedAt);
        return claim;
    }

    /** Whether a stored copy still has everything a claim needs. */
    boolean isUsable() {
        return claimId != null && !claimId.isEmpty() && eventId != null && !eventId.isEmpty()
            && rsn != null && itemId > 0 && droppedAt > 0 && itemName != null && source != null;
    }

    boolean isFor(@Nullable String player) {
        return player != null && normalize(player).equals(normalize(rsn));
    }

    private static String normalize(String name) {
        return name.replace('\u00A0', ' ').replace('_', ' ').trim().toLowerCase();
    }

    private static String bounded(@Nullable String text) {
        if (text == null) {
            return "";
        }
        return text.length() <= MAX_TEXT ? text : text.substring(0, MAX_TEXT);
    }
}
