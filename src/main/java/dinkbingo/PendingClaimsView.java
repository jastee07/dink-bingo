package dinkbingo;

import dinkbingo.PendingClaims.Item;
import dinkbingo.PendingClaims.Status;
import net.runelite.client.ui.ColorScheme;
import net.runelite.client.ui.FontManager;
import net.runelite.client.ui.PluginPanel;

import javax.swing.BorderFactory;
import javax.swing.BoxLayout;
import javax.swing.JButton;
import javax.swing.JLabel;
import javax.swing.JOptionPane;
import javax.swing.JPanel;
import javax.swing.JScrollPane;
import javax.swing.ScrollPaneConstants;
import javax.swing.plaf.basic.BasicHTML;
import javax.swing.text.View;
import java.awt.BorderLayout;
import java.awt.Color;
import java.awt.Component;
import java.awt.Dimension;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.time.format.FormatStyle;
import java.util.Collections;
import java.util.List;
import java.util.function.Consumer;

/**
 * The sidebar's list of claims that have no answer yet. Takes no space while there are none, and
 * one line until it is opened. Swing-owned: use it from the event dispatch thread.
 */
class PendingClaimsView extends JPanel {

    private static final int MAX_LIST_HEIGHT = 220;

    private static final int ROW_PADDING = 6;

    /** What is left of the sidebar after its border, the row's padding, and a scroll bar. */
    private static final int TEXT_WIDTH = PluginPanel.PANEL_WIDTH - 20 - 2 * ROW_PADDING
        - PluginPanel.SCROLLBAR_WIDTH;

    private final DateTimeFormatter timeFormat = DateTimeFormatter
        .ofLocalizedDateTime(FormatStyle.SHORT)
        .withZone(ZoneId.systemDefault());

    private final JButton toggle = new JButton();
    private final JButton retryButton = new JButton("Retry now");
    private final JPanel rows = new JPanel();
    private final JScrollPane scroll = new JScrollPane(rows,
        ScrollPaneConstants.VERTICAL_SCROLLBAR_AS_NEEDED,
        ScrollPaneConstants.HORIZONTAL_SCROLLBAR_NEVER);
    private final JPanel details = new JPanel(new BorderLayout(0, 4));

    private List<Item> items = Collections.emptyList();
    private Runnable retryHandler = () -> {
    };
    private Consumer<String> discardHandler = claimId -> {
    };

    PendingClaimsView() {
        super(new BorderLayout(0, 4));
        setBackground(ColorScheme.DARK_GRAY_COLOR);
        details.setBackground(ColorScheme.DARK_GRAY_COLOR);
        rows.setLayout(new BoxLayout(rows, BoxLayout.Y_AXIS));
        rows.setBackground(ColorScheme.DARK_GRAY_COLOR);
        scroll.setBorder(BorderFactory.createEmptyBorder());
        scroll.getVerticalScrollBar().setUnitIncrement(16);

        toggle.setFocusPainted(false);
        toggle.setFont(FontManager.getRunescapeSmallFont());
        toggle.setForeground(ColorScheme.PROGRESS_INPROGRESS_COLOR);
        toggle.addActionListener(e -> setExpanded(!details.isVisible()));
        retryButton.setFocusPainted(false);
        retryButton.setFont(FontManager.getRunescapeSmallFont());
        retryButton.addActionListener(e -> retryHandler.run());

        details.add(retryButton, BorderLayout.NORTH);
        details.add(scroll, BorderLayout.CENTER);
        details.setVisible(false);
        add(toggle, BorderLayout.NORTH);
        add(details, BorderLayout.CENTER);
        setVisible(false);
    }

    void setHandlers(Runnable retry, Consumer<String> discard) {
        this.retryHandler = retry;
        this.discardHandler = discard;
    }

    void show(List<Item> items) {
        this.items = items;
        if (items.isEmpty()) {
            details.setVisible(false);
        }
        setVisible(!items.isEmpty());
        retryButton.setEnabled(items.stream().anyMatch(i -> i.getStatus() == Status.WAITING));
        updateToggle();

        rows.removeAll();
        for (Item item : items) {
            rows.add(buildRow(item));
        }
        int height = Math.min(rows.getPreferredSize().height, MAX_LIST_HEIGHT);
        scroll.setPreferredSize(new Dimension(0, height));
        revalidate();
        repaint();
    }

    void setExpanded(boolean expanded) {
        details.setVisible(expanded);
        updateToggle();
        revalidate();
        repaint();
    }

    private void updateToggle() {
        toggle.setText((details.isVisible() ? "\u25BE " : "\u25B8 ") + headline(items));
    }

    /** The line exactly as a player reads it. */
    String headlineText() {
        return isVisible() ? toggle.getText() : "";
    }

    static String headline(List<Item> items) {
        long waiting = items.stream()
            .filter(i -> i.getStatus() == Status.WAITING || i.getStatus() == Status.SENDING)
            .count();
        // Claims that cannot be sent from here are not "awaiting" anything on this board.
        if (waiting == 0) {
            return count(items.size(), "claim") + " saved for another event";
        }
        return count(waiting, "claim") + " awaiting sync";
    }

    private static String count(long n, String noun) {
        return n + " " + noun + (n == 1 ? "" : "s");
    }

    private JPanel buildRow(Item item) {
        JPanel row = new JPanel(new BorderLayout(0, 2));
        row.setAlignmentX(Component.LEFT_ALIGNMENT);
        row.setBackground(ColorScheme.DARKER_GRAY_COLOR);
        row.setBorder(BorderFactory.createEmptyBorder(
            ROW_PADDING, ROW_PADDING, ROW_PADDING, ROW_PADDING));
        row.add(wrapped(item.getClaim().getItemName(), Color.WHITE), BorderLayout.NORTH);
        row.add(wrapped(describe(item), ColorScheme.LIGHT_GRAY_COLOR), BorderLayout.CENTER);

        JButton discard = new JButton("Discard");
        discard.setFocusPainted(false);
        discard.setFont(FontManager.getRunescapeSmallFont());
        discard.setEnabled(item.getStatus() != Status.SENDING);
        discard.addActionListener(e -> {
            if (confirmDiscard(item.getClaim())) {
                discardHandler.accept(item.getClaim().getClaimId());
            }
        });
        row.add(discard, BorderLayout.SOUTH);
        return row;
    }

    /**
     * A label that already knows how tall it is once wrapped. The list is sized before it is laid
     * out, and an HTML label asked for its size at that point answers for one long line.
     */
    private static JLabel wrapped(String text, Color color) {
        JLabel label = BingoPanel.wrappingLabel(text, color);
        View html = (View) label.getClientProperty(BasicHTML.propertyKey);
        html.setSize(TEXT_WIDTH, 0);
        label.setPreferredSize(
            new Dimension(TEXT_WIDTH, (int) Math.ceil(html.getPreferredSpan(View.Y_AXIS))));
        return label;
    }

    String describe(Item item) {
        PendingClaim claim = item.getClaim();
        String text = "Dropped " + timeFormat.format(Instant.ofEpochMilli(claim.getDroppedAt()))
            + ". ";
        switch (item.getStatus()) {
            case SENDING:
                return text + "Sending\u2026";
            case OTHER_EVENT:
                return text + "Belongs to a different event, so it will not be sent to this one.";
            case OTHER_PLAYER:
                return text + "Waiting for " + claim.getRsn() + " to log in.";
            default:
                if (claim.getAttempts() == 0) {
                    return text + "Not confirmed before the client closed or logged out.";
                }
                return text + (claim.getAttempts() == 1 ? "Tried once. "
                    : "Tried " + claim.getAttempts() + " times. ")
                    + BingoErrors.describePendingReason(claim.getLastError());
        }
    }

    /** Overridden in tests, which cannot answer a dialog. */
    boolean confirmDiscard(PendingClaim claim) {
        return JOptionPane.showConfirmDialog(
            this,
            "Discard this claim?\n\n"
                + "The plugin will stop trying to claim this drop. If it should still count, "
                + "tell the organizer.",
            "Discard pending claim",
            JOptionPane.OK_CANCEL_OPTION,
            JOptionPane.WARNING_MESSAGE) == JOptionPane.OK_OPTION;
    }
}
