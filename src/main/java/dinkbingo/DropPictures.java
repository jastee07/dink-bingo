package dinkbingo;

import lombok.extern.slf4j.Slf4j;
import net.runelite.client.ui.DrawManager;
import net.runelite.client.util.ImageCapture;
import net.runelite.client.util.ImageUtil;

import javax.inject.Inject;
import javax.inject.Singleton;
import java.awt.Image;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Keeps a picture of each drop until its claim is decided, and saves it on this computer if the
 * claim has to wait.
 * <p>
 * Dink takes its screenshot when it is told to announce something, and its external message has no
 * way to carry an earlier one. A claim accepted later is therefore announced with a picture of some
 * other moment, and this file is what the player can show instead. It is never sent anywhere.
 */
@Slf4j
@Singleton
public class DropPictures {

    /** Under RuneLite's screenshots folder, beside the ones its own plugin saves. */
    static final String FOLDER = "Bingo drops";

    /** Each one is a full frame in memory, so only as many as can be in flight at once. */
    private static final int MAX_HELD = 8;

    private final DrawManager drawManager;
    private final ImageCapture imageCapture;
    private final BingoConfig config;

    /** Frames by claim id. A null frame has been asked for and not drawn yet. Guarded by this. */
    private final Map<String, Held> held = new LinkedHashMap<>();

    private static final class Held {
        final String itemName;
        Image frame;

        Held(String itemName) {
            this.itemName = itemName;
        }
    }

    @Inject
    public DropPictures(DrawManager drawManager, ImageCapture imageCapture, BingoConfig config) {
        this.drawManager = drawManager;
        this.imageCapture = imageCapture;
        this.config = config;
    }

    /** Take a picture of the next frame, unless the player has turned screenshots off. */
    public void take(String claimId, String itemName) {
        if (!config.sendScreenshot()) {
            return;
        }
        Held picture = new Held(itemName);
        synchronized (this) {
            if (held.size() >= MAX_HELD) {
                return;
            }
            held.put(claimId, picture);
        }
        drawManager.requestNextFrameListener(frame -> {
            synchronized (this) {
                picture.frame = frame;
            }
        });
    }

    /** The claim was decided straight away, so Dink's own picture is close enough. */
    public synchronized void drop(String claimId) {
        held.remove(claimId);
    }

    /** The claim has to wait. Returns whether a picture was handed over to be written. */
    public boolean save(String claimId) {
        Held picture;
        synchronized (this) {
            picture = held.remove(claimId);
            if (picture == null || picture.frame == null) {
                return false;
            }
        }
        try {
            // Writes on RuneLite's executor and adds the time to the file name.
            imageCapture.saveScreenshot(ImageUtil.bufferedImageFromImage(picture.frame),
                fileName(picture.itemName), FOLDER, false, false);
            return true;
        } catch (RuntimeException e) {
            // The claim matters more than its picture.
            log.warn("Could not save the picture of a bingo drop", e);
            return false;
        }
    }

    /**
     * The plugin is stopping with these claims undecided. RuneLite saves nothing on the login
     * screen, so after a logout this only frees them: the claims are kept, their pictures are not.
     */
    public void saveAll() {
        ArrayList<String> ids;
        synchronized (this) {
            ids = new ArrayList<>(held.keySet());
        }
        ids.forEach(this::save);
    }

    /** The name comes from the organizer's sheet, so it must not be able to name a path. */
    static String fileName(String itemName) {
        String safe = itemName.replaceAll("[^A-Za-z0-9 '()-]+", "_").trim();
        return safe.isEmpty() ? "Bingo drop" : safe.substring(0, Math.min(safe.length(), 60));
    }
}
