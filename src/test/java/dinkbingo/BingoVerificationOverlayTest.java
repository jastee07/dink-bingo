package dinkbingo;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.Mock;
import org.mockito.MockitoAnnotations;

import java.awt.Dimension;
import java.awt.Graphics2D;
import java.awt.image.BufferedImage;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.when;

class BingoVerificationOverlayTest {

    @Mock
    private BingoConfig config;

    private Graphics2D graphics;

    @BeforeEach
    void setUp() {
        MockitoAnnotations.openMocks(this);
        graphics = new BufferedImage(400, 200, BufferedImage.TYPE_INT_ARGB).createGraphics();
    }

    @Test
    void doesNotRenderWhenDisabled() {
        when(config.showVerificationOverlay()).thenReturn(false);

        BingoVerificationOverlay overlay = overlayAtKnownTime();

        assertNull(overlay.render(graphics));
    }

    @Test
    void rendersContinuouslyWhenEnabled() {
        when(config.showVerificationOverlay()).thenReturn(true);
        when(config.verificationCode()).thenReturn("LASTYEAR");

        BingoVerificationOverlay overlay = overlayAtKnownTime();
        overlay.showEvent(event("SUMMER26"), false);
        // PanelComponent measures its children on its first frame, then uses the measured
        // dimensions on subsequent frames.
        overlay.render(graphics);
        Dimension first = overlay.render(graphics);
        Dimension second = overlay.render(graphics);

        assertNotNull(first);
        assertNotNull(second);
        assertEquals(first, second);
        assertEquals("SUMMER26", overlay.verificationCodeText());
        assertEquals("07/30/2026", overlay.currentDateText());
        assertEquals("5:42 PM EDT", overlay.currentTimeText());
    }

    /** The organizer left it blank, so an old code in the player's settings must not appear. */
    @Test
    void aBlankOrganizerCodeIsNotReplacedByTheLocalOne() {
        when(config.verificationCode()).thenReturn("LASTYEAR");
        BingoVerificationOverlay overlay = overlayAtKnownTime();

        overlay.showEvent(event("  "), false);

        assertEquals("Not configured", overlay.verificationCodeText());
    }

    /** A backend that has no such setting is the one case the player's own copy is for. */
    @Test
    void anOlderBackendFallsBackToTheLocalCode() {
        when(config.verificationCode()).thenReturn(" SUMMER26 ");
        BingoVerificationOverlay overlay = overlayAtKnownTime();

        overlay.showEvent(EventInfo.UNIDENTIFIED, true);
        assertEquals("SUMMER26", overlay.verificationCodeText());
        assertFalse(overlay.isCodeStale(), "a typed code was never confirmed by a refresh");

        when(config.verificationCode()).thenReturn("  ");
        assertEquals("Not configured", overlay.verificationCodeText());
    }

    @Test
    void aCodeThatCannotBeConfirmedIsLabelled() {
        when(config.showVerificationOverlay()).thenReturn(true);
        BingoVerificationOverlay overlay = overlayAtKnownTime();
        overlay.showEvent(event("FIRST"), false);
        overlay.render(graphics);
        int current = overlay.render(graphics).height;

        overlay.showEvent(event("FIRST"), true);
        assertTrue(overlay.isCodeStale());
        overlay.render(graphics);
        assertTrue(overlay.render(graphics).height > current, "the label takes a line of its own");

        overlay.showEvent(event("SECOND"), false);
        assertFalse(overlay.isCodeStale());
        assertEquals("SECOND", overlay.verificationCodeText());
    }

    @Test
    void noCodeIsShownWithoutABoard() {
        when(config.verificationCode()).thenReturn("LASTYEAR");
        BingoVerificationOverlay overlay = overlayAtKnownTime();
        assertEquals("Waiting for the board", overlay.verificationCodeText());

        overlay.showEvent(event("SUMMER26"), true);
        overlay.clearEvent();

        assertEquals("Waiting for the board", overlay.verificationCodeText());
        assertFalse(overlay.isCodeStale());
    }

    /** The value comes from a deployment the player does not control. */
    @Test
    void theCodeIsBoundedAndCannotCarryMarkup() {
        assertEquals("col=ff0000 RED FOX", EventInfo.displayCode("<col=ff0000>RED\n\u200bFOX"));
        assertEquals(EventInfo.MAX_CODE_LENGTH,
            EventInfo.displayCode(new String(new char[500]).replace('\0', 'x')).length());
        String astral = EventInfo.displayCode("x" + new String(new char[20]).replace("\0", "\uD83D\uDE00"));
        assertFalse(Character.isHighSurrogate(astral.charAt(astral.length() - 1)));
    }

    private static EventInfo event(String code) {
        return EventInfo.of("event-one-0123", "", EventInfo.API_VERSION, code);
    }

    private BingoVerificationOverlay overlayAtKnownTime() {
        Clock clock = Clock.fixed(
            Instant.parse("2026-07-30T21:42:18Z"),
            ZoneId.of("America/Kentucky/Louisville")
        );
        return new BingoVerificationOverlay(config, clock);
    }
}
