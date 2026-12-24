package dinkbingo;

import dinkbingo.BingoResponses.ClaimRequest;
import dinkbingo.BingoResponses.ClaimResponse;
import lombok.Getter;
import lombok.extern.slf4j.Slf4j;
import net.runelite.api.Client;
import net.runelite.client.game.ItemManager;
import net.runelite.client.game.ItemStack;
import net.runelite.client.util.Text;

import javax.inject.Inject;
import javax.inject.Singleton;
import java.util.Collection;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArraySet;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Owns the board snapshot and decides which drops are worth submitting.
 * <p>
 * Deliberately free of RuneLite event subscriptions so it can be unit tested directly;
 * {@link BingoPlugin} owns the {@code @Subscribe} methods and forwards to here.
 */
@Slf4j
@Singleton
public class BingoDetector {

    private static final Pattern COLLECTION_LOG_PATTERN =
        Pattern.compile("New item added to your collection log: (?<itemName>.*)");

    private final Client client;
    private final ItemManager itemManager;
    private final BingoConfig config;
    private final BingoClient bingoClient;
    private final PendingClaims pendingClaims;

    @Inject
    public BingoDetector(Client client, ItemManager itemManager, BingoConfig config, BingoClient bingoClient,
                         PendingClaims pendingClaims) {
        this.client = client;
        this.itemManager = itemManager;
        this.config = config;
        this.bingoClient = bingoClient;
        this.pendingClaims = pendingClaims;
    }

    /** The latest board snapshot; replaced wholesale, never mutated. */
    @Getter
    private volatile BingoBoard board = BingoBoard.EMPTY;

    /**
     * Item ids with a contribution POST in flight. Duplicate events for one item must not both
     * submit, while two different accepted items from one loot event must both be allowed.
     * {@code ServerNpcLoot} and {@code NpcLootReceived} for some NPCs) must not both submit.
     */
    private final Set<Integer> inFlight = new CopyOnWriteArraySet<>();

    /**
     * Item ids the backend has already credited for us this session.
     */
    private final Set<Integer> resolvedItems = new CopyOnWriteArraySet<>();

    /** Logical tiles completed before the refreshed board snapshot arrives. */
    private final Set<String> resolvedTiles = new CopyOnWriteArraySet<>();
    private final AtomicLong generation = new AtomicLong();

    /**
     * Invoked once for every submitted claim, off the client thread and on whichever thread
     * completed the request. The outcome carries the claim it answers rather than relying on
     * shared state, because another drop can land during the backend round trip.
     */
    private volatile Consumer<ClaimOutcome> claimListener = outcome -> {
    };

    public void setClaimListener(Consumer<ClaimOutcome> listener) {
        this.claimListener = listener;
    }

    /**
     * When false, no drop is submitted even though the last known board is still held.
     * <p>
     * Set after the backend explicitly refuses a request. The board stays on screen as
     * reference, but the backend has already said it will not honour this client, so
     * submitting against that snapshot only produces rejections the player cannot act on.
     * A transport failure is different and deliberately leaves detection alone: the board is
     * probably still correct and the next drop may well get through.
     */
    private volatile boolean detectionEnabled = true;

    public void setDetectionEnabled(boolean enabled) {
        this.detectionEnabled = enabled;
    }

    public boolean isDetectionEnabled() {
        return detectionEnabled;
    }

    public void setBoard(BingoBoard board) {
        // A board that loaded is proof the backend is answering this client again, so any
        // suspension from an earlier refusal is lifted here rather than at a separate call
        // site that could be forgotten.
        this.detectionEnabled = true;
        this.board = board;
        // The sheet is authoritative. If an organizer unclaimed a tile, allow this client
        // to submit it again instead of retaining the session-local resolved marker.
        this.resolvedItems.removeAll(board.getOpenItemIds());
        this.resolvedTiles.removeAll(board.getRemaining());
    }

    public void reset() {
        this.detectionEnabled = true;
        this.generation.incrementAndGet();
        this.board = BingoBoard.EMPTY;
        this.inFlight.clear();
        this.resolvedItems.clear();
        this.resolvedTiles.clear();
    }

    // ------------------------------------------------------------------
    // detection entry points
    // ------------------------------------------------------------------

    public void onLoot(Collection<ItemStack> items, String source) {
        if (items == null || !bingoClient.isConfigured()) {
            return;
        }
        for (ItemStack item : items) {
            // Un-notes, un-placeholders and un-wears so board ids match what actually dropped.
            int canonical = itemManager.canonicalize(item.getId());
            // Stack size is deliberately ignored: tiles count distinct item ids, never quantity.
            submitIfClaimable(canonical, source);
        }
    }

    public void onGameMessage(String message) {
        if (!config.includeCollectionLog() || !bingoClient.isConfigured()) {
            return;
        }
        // The game colors the item name (<col=ff0000>…</col>). Strip tags once, the way
        // RuneLite's screenshot plugin does, then match the plain name the sheet stores.
        Matcher matcher = COLLECTION_LOG_PATTERN.matcher(Text.removeTags(message));
        if (!matcher.find()) {
            return;
        }

        // The board already carries item names, so match on those rather than maintaining a
        // separate name -> id index just for this path.
        String itemName = matcher.group("itemName").trim();
        for (BingoTile tile : board.getTiles()) {
            for (BingoItem option : tile.getOptions()) {
                if (option.getName().equalsIgnoreCase(itemName)) {
                    submitIfClaimable(option.getId(), "Collection log");
                    return;
                }
            }
        }
    }

    // ------------------------------------------------------------------
    // claim submission
    // ------------------------------------------------------------------

    boolean shouldSubmit(int itemId) {
        BingoTile tile = board.getByItemId().get(itemId);
        return detectionEnabled
            && board.isClaimable(itemId)
            && tile != null
            && !inFlight.contains(itemId)
            && !resolvedItems.contains(itemId)
            && !resolvedTiles.contains(tile.getId());
    }

    private void submitIfClaimable(int itemId, String source) {
        if (!shouldSubmit(itemId)) {
            return;
        }
        // One snapshot, so the claim names the event whose board the drop was matched against
        // even if a refresh replaces the board in between.
        BingoBoard board = this.board;
        BingoTile tile = board.getByItemId().get(itemId);
        // An earlier drop of this item is still being claimed. It counts for exactly what this
        // one would, and it has the earlier drop time.
        if (pendingClaims.isPending(itemId, board.getEvent().getId(), getPlayerName())) {
            return;
        }
        if (tile == null || !inFlight.add(itemId)) {
            return; // lost the race against another event for this exact item
        }

        BingoItem option = board.findOption(itemId);
        ClaimRequest claim = new ClaimRequest();
        claim.setRsn(getPlayerName());
        claim.setItemId(itemId);
        claim.setItemName(option != null ? option.getName() : String.valueOf(itemId));
        claim.setSource(source != null ? source : "");
        claim.setClaimId(UUID.randomUUID().toString());
        claim.setEventId(board.getEvent().getId());
        claim.setDroppedAt(System.currentTimeMillis());
        long claimGeneration = generation.get();

        log.debug("Submitting bingo claim for {} ({}) from {}", claim.getItemName(), itemId, source);

        pendingClaims.submit(claim).whenComplete((outcome, error) -> {
            try {
                // No outcome means a logout or shutdown overtook it. The claim is still queued,
                // so it is sent again, and answered the same way, next time.
                if (outcome == null || claimGeneration != generation.get()) {
                    return;
                }
                ClaimResponse response = outcome.getResponse();
                if (response != null && response.isResolvedOutcome()) {
                    if (response.isComplete()) {
                        resolvedTiles.add(tile.getId());
                    } else {
                        resolvedItems.add(itemId);
                    }
                }
                claimListener.accept(outcome);
            } finally {
                inFlight.remove(itemId);
            }
        });
    }

    private String getPlayerName() {
        return client.getLocalPlayer() != null ? client.getLocalPlayer().getName() : null;
    }
}
