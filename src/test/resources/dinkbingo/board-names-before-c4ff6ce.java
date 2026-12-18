// Excerpt of BingoPanel.java at c4ff6ce^ (before board names were wrapped).
// Not compiled. BoardTextGuardTest asserts this still fails the check.
class BoardNamesBeforeC4ff6ce {
    void renderOld() {
        headerLabel.setText(staleReason == null
            ? board.getTeam() : board.getTeam() + " \u2014 not live");
        if (staleReason == null) {
            statusLabel.setForeground(LIVE_STATUS_COLOR);
            statusLabel.setText(board.getRemainingCount() + " of " + board.getTiles().size()
                + " tiles left" + (board.isEventOpen() ? "" : " (event closed)"));
        } else {
            statusLabel.setForeground(STALE_COLOR);
            // The reason is bounded and single-line, and never leads, so a backend-controlled
            // string cannot be read as Swing markup or push the tile count off screen.
            statusLabel.setText("Not claiming drops \u2014 " + staleReason);
        }
    }

    void buildCheckRow(SystemCheck.Row check) {
        row.add(smallLabel(glyph(check.getState()) + " " + check.getName(),
            stateColor(check.getState())), BorderLayout.NORTH);
        row.add(wrappingLabel(check.getDetail(), OPEN_COLOR), BorderLayout.CENTER);
        String action = check.getAction();
        if (action != null) {
            row.add(wrappingLabel(action, ColorScheme.LIGHT_GRAY_COLOR), BorderLayout.SOUTH);
        }
    }
    private JPanel buildTileRow(BingoTile tile) {
        JPanel row = itemRowPanel();
        Map<Integer, BingoContribution> creditedItems = creditedById(tile);
        row.add(itemIcon(tileIconItem(tile, creditedItems)), BorderLayout.WEST);

        JLabel name;
        if (tile.isClaimed()) {
            String winner = tile.getClaimedItem() != null ? tile.getClaimedItem().getName() : null;
            name = smallLabel(struckThrough(tile.getName()), CLAIMED_COLOR);
            name.setToolTipText("Claimed by " + tile.getClaimedBy() +
                (winner == null ? "" : " with " + winner));
        } else {
            name = smallLabel(tile.getName(), OPEN_COLOR);
            StringJoiner credited = new StringJoiner(", ");
            for (BingoContribution contribution : tile.getClaimedItems()) {
                credited.add(contribution.getName());
            }
            StringJoiner missing = new StringJoiner(", ");
            for (BingoItem option : tile.getOptions()) {
                if (!creditedItems.containsKey(option.getId())) missing.add(option.getName());
            }
            name.setToolTipText((tile.getClaimedItems().isEmpty() ? "" :
                "Credited: " + credited + ". ") + "Still eligible: " + missing);
        }
        row.add(name, BorderLayout.CENTER);

        if (tile.isClaimed() && tile.getClaimedBy() != null) {
            row.add(smallLabel(tile.getClaimedBy(), ColorScheme.PROGRESS_COMPLETE_COLOR),
                BorderLayout.EAST);
        } else {
            addProgressLabel(row, tile, null);
        }

        return row;
    }

    private JPanel buildItemRow(BingoTile tile, BingoItem option) {
        JPanel row = itemRowPanel();
        row.add(itemIcon(option), BorderLayout.WEST);

        JLabel name = smallLabel(option.getName(), OPEN_COLOR);
        name.setToolTipText("Eligible for " + tile.getName());
        row.add(name, BorderLayout.CENTER);

        addProgressLabel(row, tile, tile.getName());

        return row;
    }

    /**
     * The item whose icon stands for the tile: the winning drop once it is complete, and
     * otherwise the first option still worth hunting. Null only for a tile with no options at
     * all, which leaves the icon slot blank rather than guessing.
     */
    @Nullable
    private static BingoItem tileIconItem(
        BingoTile tile,
        Map<Integer, BingoContribution> creditedItems
    ) {
        if (tile.getClaimedItem() != null) {
            return tile.getClaimedItem();
        }
        for (BingoItem option : tile.getOptions()) {
            if (!creditedItems.containsKey(option.getId())) {
                return option;
            }
        }
        return null;
    }

    /**
     * The {@code n/m} counter, shown only once there is something to count. A one-of-one tile
     * with no progress would otherwise read "0/1", which is just the open state spelled out.
     */
    private static void addProgressLabel(JPanel row, BingoTile tile, @Nullable String tooltip) {
        if (tile.getRequired() <= 1 && tile.getProgress() <= 0) {
            return;
        }
        JLabel progress = smallLabel(tile.getProgress() + "/" + tile.getRequired(),
            ColorScheme.PROGRESS_INPROGRESS_COLOR);
        progress.setToolTipText(tooltip);
        row.add(progress, BorderLayout.EAST);
    }

    /**
     * The items credited to a completed tile. A backend that reports only the winning item
     * still names one row, so the tile never disappears from the item view silently.
     */
    private static List<BingoContribution> creditedContributions(BingoTile tile) {
        List<BingoContribution> credited = new ArrayList<>(tile.getClaimedItems());
        BingoItem won = tile.getClaimedItem();
        if (won != null && !creditedById(tile).containsKey(won.getId())) {
            credited.add(new BingoContribution(
                won.getId(), won.getName(), tile.getClaimedBy(), tile.getClaimedAt()));
        }
        return credited;
    }

    private JPanel buildCreditedItemRow(BingoTile tile, BingoContribution credited) {
        JPanel row = itemRowPanel();
        row.add(itemIcon(credited.getId()), BorderLayout.WEST);

        String claimedBy = credited.getClaimedBy() != null
            ? credited.getClaimedBy() : tile.getClaimedBy();

        JLabel name = smallLabel(struckThrough(credited.getName()), CLAIMED_COLOR);
        name.setToolTipText((tile.isClaimed()
            ? "Completed " + tile.getName()
            : "Already counted toward " + tile.getName())
            + (claimedBy == null ? "" : " by " + claimedBy));
        row.add(name, BorderLayout.CENTER);

        if (claimedBy != null) {
            row.add(smallLabel(claimedBy, ColorScheme.PROGRESS_COMPLETE_COLOR),
                BorderLayout.EAST);
        }

        return row;
    }
}
