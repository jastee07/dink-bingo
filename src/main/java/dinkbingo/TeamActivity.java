package dinkbingo;

import lombok.Value;
import org.jetbrains.annotations.Nullable;

/**
 * One accepted contribution in the team's recent activity, as the backend described it.
 */
@Value
public class TeamActivity {

    int itemId;

    String itemName;

    String tileName;

    @Nullable
    String claimedBy;

    /** ISO 8601, or null when the organizer's row has no time. */
    @Nullable
    String claimedAt;

    /** How many items the tile had once this one counted. */
    int progress;

    int required;

    /** Whether this is the contribution that finished the tile. */
    boolean completed;
}
