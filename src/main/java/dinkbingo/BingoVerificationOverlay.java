package dinkbingo;

import net.runelite.client.ui.overlay.OverlayLayer;
import net.runelite.client.ui.overlay.OverlayPanel;
import net.runelite.client.ui.overlay.OverlayPosition;
import net.runelite.client.ui.overlay.components.LineComponent;
import org.jetbrains.annotations.Nullable;

import javax.inject.Inject;
import javax.inject.Singleton;
import java.awt.Color;
import java.awt.Dimension;
import java.awt.Graphics2D;
import java.time.Clock;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;

/**
 * Shows the organizer's code and the time, so a Dink screenshot can be matched to its bingo.
 * <p>
 * A coordination aid, not proof: the time comes from the player's own computer and a screenshot
 * can be edited. The code comes from the loaded board, so every player on one event sees the same
 * one, and it is marked when that board can no longer be confirmed as current.
 */
@Singleton
public class BingoVerificationOverlay extends OverlayPanel {

    private static final Color ACCENT = new Color(0x00, 0xB0, 0x50);
    private static final Color STALE = new Color(0xDB, 0x6E, 0x6E);
    private static final int WIDTH = 240;
    private static final DateTimeFormatter DATE_FORMAT =
        DateTimeFormatter.ofPattern("MM/dd/uuuu");
    private static final DateTimeFormatter TIME_FORMAT =
        DateTimeFormatter.ofPattern("h:mm a z");

    private final BingoConfig config;
    private final Clock clock;

    /** The event the board on screen belongs to; null until one has loaded. */
    @Nullable
    private volatile EventInfo event;

    /** Whether the last refresh after that board failed or was refused. */
    private volatile boolean stale;

    @Inject
    public BingoVerificationOverlay(BingoConfig config) {
        this(config, Clock.systemDefaultZone());
    }

    BingoVerificationOverlay(BingoConfig config, Clock clock) {
        this.config = config;
        this.clock = clock;
        setPosition(OverlayPosition.TOP_LEFT);
        setLayer(OverlayLayer.ABOVE_WIDGETS);
        setPreferredSize(new Dimension(WIDTH, 0));
    }

    @Override
    public Dimension render(Graphics2D graphics) {
        if (!config.showVerificationOverlay()) {
            return null;
        }

        panelComponent.getChildren().add(LineComponent.builder()
            .left("Bingo verification")
            .leftColor(ACCENT)
            .build());
        ZonedDateTime now = ZonedDateTime.now(clock);
        panelComponent.getChildren().add(LineComponent.builder()
            .left(formatDate(now))
            .build());
        panelComponent.getChildren().add(LineComponent.builder()
            .left(formatTime(now))
            .build());
        panelComponent.getChildren().add(LineComponent.builder()
            .left("Code: " + verificationCodeText())
            .build());
        if (isCodeStale()) {
            panelComponent.getChildren().add(LineComponent.builder()
                .left("Not current - refresh failed")
                .leftColor(STALE)
                .build());
        }

        return super.render(graphics);
    }

    String currentDateText() {
        return formatDate(ZonedDateTime.now(clock));
    }

    String currentTimeText() {
        return formatTime(ZonedDateTime.now(clock));
    }

    /** A board arrived, or its refresh failed. Safe to call from any thread. */
    public void showEvent(EventInfo event, boolean stale) {
        this.stale = stale;
        this.event = event;
    }

    /** No board is held, so no code can be shown. Safe to call from any thread. */
    public void clearEvent() {
        this.event = null;
        this.stale = false;
    }

    String verificationCodeText() {
        EventInfo event = this.event;
        if (event == null) {
            return "Waiting for the board";
        }
        String code = event.getVerificationCode();
        if (code == null) {
            // A backend without the setting. The player's own copy is the only one there is.
            String local = config.verificationCode();
            code = local == null ? "" : EventInfo.displayCode(local);
        }
        return code.isEmpty() ? "Not configured" : code;
    }

    /** A code the player typed was never confirmed by a refresh, so it cannot go stale. */
    boolean isCodeStale() {
        EventInfo event = this.event;
        return stale && event != null && event.getVerificationCode() != null;
    }

    private static String formatDate(ZonedDateTime dateTime) {
        return DATE_FORMAT.format(dateTime);
    }

    private static String formatTime(ZonedDateTime dateTime) {
        return TIME_FORMAT.format(dateTime);
    }
}
