package dinkbingo;

import dinkbingo.BingoResponses.ClaimResponse;
import lombok.Value;
import org.jetbrains.annotations.Nullable;

/** What sending a claim once led to. */
@Value
public class ClaimOutcome {

    /** The claim as it was when it was sent, so {@code attempts} is 0 for a first try. */
    PendingClaim claim;

    /** Null when no usable response arrived. */
    @Nullable
    ClaimResponse response;

    /** Whether the backend decided the claim, so it must not be sent again. */
    boolean decided;

    /** Whether an undecided claim is held to be retried. False only when the queue was full. */
    boolean held;

    /** Whether a picture taken at the drop was saved on this computer. */
    boolean pictureSaved;
}
