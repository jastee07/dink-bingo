package dinkbingo;

import lombok.Getter;
import org.jetbrains.annotations.Nullable;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * An immutable snapshot of the board for one team.
 * <p>
 * Replaced wholesale on each fetch rather than mutated, so a detection thread reading
 * {@link #getRemaining()} always sees a coherent view.
 */
@Getter
public final class BingoBoard {

    public static final BingoBoard EMPTY = new BingoBoard(null, Collections.emptyList(), false);

    /** The team the local player belongs to, or null if the backend does not recognise the RSN. */
    @Nullable
    private final String team;

    private final List<BingoTile> tiles;

    private final boolean eventOpen;

    private final EventInfo event;

    private final Map<Integer, BingoTile> byItemId;

    /** Logical tile ids this team has not claimed yet. */
    private final Set<String> remaining;

    /** Accepted item ids not yet credited for their logical tile. */
    private final Set<Integer> openItemIds;

    /** The team's newest contributions, newest first, or null if the backend does not send them. */
    @Nullable
    private final List<TeamActivity> activity;

    /** Every team's score, or null if the backend does not send it. */
    @Nullable
    private final TeamStandings standings;

    public BingoBoard(@Nullable String team, List<BingoTile> tiles, boolean eventOpen) {
        this(team, tiles, eventOpen, EventInfo.UNIDENTIFIED);
    }

    public BingoBoard(
        @Nullable String team, List<BingoTile> tiles, boolean eventOpen, EventInfo event
    ) {
        this(team, tiles, eventOpen, event, null, null);
    }

    public BingoBoard(
        @Nullable String team,
        List<BingoTile> tiles,
        boolean eventOpen,
        @Nullable List<TeamActivity> activity,
        @Nullable TeamStandings standings
    ) {
        this(team, tiles, eventOpen, EventInfo.UNIDENTIFIED, activity, standings);
    }

    public BingoBoard(
        @Nullable String team,
        List<BingoTile> tiles,
        boolean eventOpen,
        EventInfo event,
        @Nullable List<TeamActivity> activity,
        @Nullable TeamStandings standings
    ) {
        this.event = event;
        this.team = team;
        this.standings = standings;
        this.activity = activity == null
            ? null : Collections.unmodifiableList(new ArrayList<>(activity));
        this.tiles = Collections.unmodifiableList(new ArrayList<>(tiles));
        this.eventOpen = eventOpen;

        Map<Integer, BingoTile> byItemId = new LinkedHashMap<>();
        Set<String> tileIds = new LinkedHashSet<>();
        Set<String> remaining = new LinkedHashSet<>();
        Set<Integer> openItemIds = new LinkedHashSet<>();
        for (BingoTile tile : tiles) {
            if (!tileIds.add(tile.getId())) {
                throw new IllegalArgumentException("Duplicate tile id: " + tile.getId());
            }
            Set<Integer> credited = new LinkedHashSet<>();
            for (BingoContribution contribution : tile.getClaimedItems()) {
                credited.add(contribution.getId());
            }
            for (BingoItem option : tile.getOptions()) {
                if (byItemId.put(option.getId(), tile) != null) {
                    throw new IllegalArgumentException("Item belongs to multiple tiles: " + option.getId());
                }
                if (!tile.isClaimed() && !credited.contains(option.getId())) {
                    openItemIds.add(option.getId());
                }
            }
            if (!tile.isClaimed()) {
                remaining.add(tile.getId());
            }
        }
        this.byItemId = Collections.unmodifiableMap(byItemId);
        this.remaining = Collections.unmodifiableSet(remaining);
        this.openItemIds = Collections.unmodifiableSet(openItemIds);
    }

    /**
     * Whether a drop of this item should be submitted as a claim.
     * <p>
     * A tile we already know is claimed is deliberately not resubmitted: the backend would
     * reject it anyway, and resubmitting is how the audit log fills with noise.
     */
    public boolean isClaimable(int itemId) {
        BingoTile tile = byItemId.get(itemId);
        return eventOpen && team != null && tile != null && openItemIds.contains(itemId);
    }

    public int getRemainingCount() {
        return remaining.size();
    }

    @Nullable
    public BingoItem findOption(int itemId) {
        BingoTile tile = byItemId.get(itemId);
        if (tile == null) {
            return null;
        }
        for (BingoItem option : tile.getOptions()) {
            if (option.getId() == itemId) {
                return option;
            }
        }
        return null;
    }

    /** Whether the backend recognised our RSN and gave us a team. */
    public boolean isConfigured() {
        return team != null;
    }
}
