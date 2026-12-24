package dinkbingo;

import lombok.Data;
import org.jetbrains.annotations.Nullable;

import java.util.List;

/**
 * Wire types for the Apps Script backend. Deserialized by Gson, so these are mutable
 * beans with field names matching the JSON exactly.
 */
public class BingoResponses {

    private BingoResponses() {
    }

    /** Outcomes of a claim attempt. Accepted progress and completion trigger announcements. */
    public static final String CLAIMED = "claimed";
    public static final String PROGRESS = "progress";
    public static final String DUPLICATE = "duplicate";
    public static final String NOT_ON_BOARD = "not_on_board";
    public static final String NOT_ON_TEAM = "not_on_team";
    public static final String EVENT_CLOSED = "event_closed";
    public static final String ERROR = "error";

    @Data
    public static class BoardRequest {
        String action;
        String token;
        String rsn;
        int apiVersion = EventInfo.API_VERSION;
    }

    @Data
    public static class BoardResponse {
        String status;
        /** Zero from a backend that predates the number. */
        int apiVersion;
        int minClientApiVersion;
        @Nullable
        String eventId;
        @Nullable
        String eventName;
        /** "" when the organizer set none; null from a backend that has no such setting. */
        @Nullable
        String verificationCode;
        @Nullable
        String team;
        int remaining;
        int total;
        boolean eventOpen;
        @Nullable
        List<BoardTile> tiles;
        /** Absent from a backend deployed before this field existed. */
        @Nullable
        List<BoardActivity> activity;
        /** Absent from a backend deployed before this field existed. */
        @Nullable
        BoardStandings standings;
        @Nullable
        String error;
    }

    @Data
    public static class BoardStandings {
        int teamCount;
        @Nullable
        List<BoardStanding> teams;
    }

    @Data
    public static class BoardStanding {
        int rank;
        String team;
        int points;
        int completed;
        int remaining;
        boolean yours;
    }

    @Data
    public static class BoardActivity {
        int itemId;
        String itemName;
        String tileName;
        @Nullable
        String claimedBy;
        @Nullable
        String claimedAt;
        int progress;
        int required;
        boolean completed;
    }

    @Data
    public static class BoardTile {
        String id;
        String name;
        int points;
        int required;
        int progress;
        boolean claimed;
        @Nullable
        String claimedBy;
        @Nullable
        String claimedAt;
        @Nullable
        BoardItem claimedItem;
        @Nullable
        List<BoardClaimedItem> claimedItems;
        @Nullable
        List<BoardItem> options;
    }

    @Data
    public static class BoardItem {
        int id;
        String name;
    }

    @Data
    public static class BoardClaimedItem {
        int id;
        String name;
        @Nullable
        String claimedBy;
        @Nullable
        String claimedAt;
    }

    @Data
    public static class ClaimRequest {
        String token;
        String rsn;
        int itemId;
        String itemName;
        String source;
        String claimId;
        int apiVersion = EventInfo.API_VERSION;
        /** The event the drop was matched against; null when the backend does not name one. */
        @Nullable
        String eventId;
        /**
         * When the drop was detected, in epoch milliseconds by this computer's clock. The backend
         * uses it only for a claim that arrives after the event ended.
         */
        long droppedAt;
    }

    @Data
    public static class ClaimResponse {
        String status;
        boolean replay;
        /** Accepted after the event ended, for a drop from before it. */
        boolean late;
        /** The drop time sent with the claim, written in the spreadsheet's time zone. */
        @Nullable
        String dropTime;
        @Nullable
        String team;
        @Nullable
        String tileId;
        @Nullable
        String tileName;
        int itemId;
        @Nullable
        String itemName;
        int points;
        int progress;
        int required;
        boolean complete;
        int remaining;
        int total;
        @Nullable
        String claimedBy;
        @Nullable
        String claimedAt;
        @Nullable
        List<BoardClaimedItem> claimedItems;
        @Nullable
        String error;
        boolean retryable;

        public boolean isClaimed() {
            return CLAIMED.equals(status);
        }

        public boolean isProgress() {
            return PROGRESS.equals(status);
        }

        public boolean isAnnounceable() {
            return isClaimed() || isProgress();
        }

        public boolean isResolvedOutcome() {
            return CLAIMED.equals(status)
                || PROGRESS.equals(status)
                || DUPLICATE.equals(status)
                || NOT_ON_BOARD.equals(status)
                || NOT_ON_TEAM.equals(status)
                || EVENT_CLOSED.equals(status);
        }
    }
}
