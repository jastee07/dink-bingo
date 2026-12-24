package dinkbingo;

import net.runelite.client.ui.DrawManager;
import net.runelite.client.util.ImageCapture;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.awt.Image;
import java.awt.image.BufferedImage;
import java.util.function.Consumer;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class DropPicturesTest {

    private final DrawManager drawManager = mock(DrawManager.class);
    private final ImageCapture imageCapture = mock(ImageCapture.class);
    private final BingoConfig config = mock(BingoConfig.class);
    private final DropPictures pictures = new DropPictures(drawManager, imageCapture, config);

    @BeforeEach
    void setUp() {
        when(config.sendScreenshot()).thenReturn(true);
    }

    @Test
    void savesTheFrameDrawnAtTheDropOnce() {
        pictures.take("a-1", "Abyssal whip");
        assertFalse(pictures.save("a-9"), "another claim has no picture");
        draw();

        assertTrue(pictures.save("a-1"));
        assertFalse(pictures.save("a-1"));
        verify(imageCapture, times(1)).saveScreenshot(
            any(BufferedImage.class), eq("Abyssal whip"), eq(DropPictures.FOLDER), eq(false), eq(false));
    }

    @Test
    void aDecidedClaimLeavesNoFile() {
        pictures.take("a-1", "Abyssal whip");
        draw();
        pictures.drop("a-1");
        pictures.saveAll();

        assertNothingSaved();
    }

    @Test
    void nothingIsTakenWithScreenshotsTurnedOff() {
        when(config.sendScreenshot()).thenReturn(false);

        pictures.take("a-1", "Abyssal whip");

        verify(drawManager, never()).requestNextFrameListener(any());
        assertFalse(pictures.save("a-1"));
    }

    @Test
    void aFrameThatWasNeverDrawnOrCannotBeWrittenIsNotReportedAsSaved() {
        pictures.take("a-1", "Abyssal whip");
        assertFalse(pictures.save("a-1"));

        doThrow(new IllegalStateException("disk")).when(imageCapture)
            .saveScreenshot(any(), anyString(), anyString(), anyBoolean(), anyBoolean());
        pictures.take("a-2", "Abyssal whip");
        draw();
        assertFalse(pictures.save("a-2"));
    }

    /** The item name comes from the organizer's sheet. */
    @Test
    void anItemNameCannotNameAPath() {
        assertEquals("_etc_x", DropPictures.fileName("../../etc/x").replaceAll("^_+", "_"));
        assertFalse(DropPictures.fileName("a\\b/../c:d").matches(".*[\\\\/:.].*"));
        assertEquals("Bingo drop", DropPictures.fileName("  "));
        assertEquals("Ahrim's hood", DropPictures.fileName("Ahrim's hood"));
    }

    @SuppressWarnings("unchecked")
    private void draw() {
        ArgumentCaptor<Consumer<Image>> frame = ArgumentCaptor.forClass(Consumer.class);
        verify(drawManager, org.mockito.Mockito.atLeastOnce()).requestNextFrameListener(frame.capture());
        frame.getValue().accept(new BufferedImage(2, 2, BufferedImage.TYPE_INT_ARGB));
    }

    private void assertNothingSaved() {
        verify(imageCapture, never())
            .saveScreenshot(any(), anyString(), anyString(), anyBoolean(), anyBoolean());
    }
}
