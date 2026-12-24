package dinkbingo;

import lombok.Value;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Every team's score, ranked by the backend.
 */
@Value
public class TeamStandings {

    /** Teams in the event, which can be more than {@link #rows} lists. */
    int teamCount;

    List<Row> rows;

    public TeamStandings(int teamCount, List<Row> rows) {
        this.teamCount = teamCount;
        this.rows = Collections.unmodifiableList(new ArrayList<>(rows));
    }

    @Value
    public static class Row {

        /** Teams with equal points share a rank. */
        int rank;

        String team;

        int points;

        int completed;

        int remaining;

        /** Whether this is the local player's team. */
        boolean yours;
    }
}
