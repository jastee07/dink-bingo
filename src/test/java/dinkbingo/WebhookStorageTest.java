package dinkbingo;

import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Where a Discord webhook lives was copied into README, SETUP, SECURITY, and the backend
 * guide. Removing backend announcements updated some of those copies and left the others
 * saying the Sheet still holds a webhook (1890e8b).
 */
class WebhookStorageTest {

    static final String CANONICAL = "Store Discord webhooks in the player's secret Dink configuration "
        + "or the Bingo Webhook Override. The backend holds no webhook.";

    private static final String[] STALE = {
        "holds no webhook",
        "backend webhook",
        "backend discord webhook",
        "webhooks remain in the organizer-owned sheet"
    };

    @Test
    void webhookStorageIsStatedOnce() throws IOException {
        List<String> violations = new ArrayList<>();
        int copies = 0;
        Path home = null;
        try (Stream<Path> paths = Files.walk(Paths.get("."))) {
            Iterable<Path> markdown = paths
                .filter(path -> path.toString().endsWith(".md"))
                .filter(path -> !path.toString().contains("/build/"))
                ::iterator;
            for (Path path : markdown) {
                String text = Files.readString(path, StandardCharsets.UTF_8);
                int found = count(text, CANONICAL);
                if (found > 0) {
                    copies += found;
                    home = path;
                }
                int lineNo = 0;
                for (String line : text.split("\n", -1)) {
                    lineNo++;
                    if (line.contains(CANONICAL)) {
                        continue;
                    }
                    String lower = line.toLowerCase(Locale.ROOT);
                    for (String stale : STALE) {
                        if (lower.contains(stale)) {
                            violations.add(path + ":" + lineNo + ": " + line.trim());
                        }
                    }
                }
            }
        }
        if (copies != 1) {
            violations.add("expected one copy of the webhook storage sentence, found " + copies);
        } else if (home == null || !home.getFileName().toString().equals("SECURITY.md")) {
            violations.add("the webhook storage sentence must live in SECURITY.md, found " + home);
        }
        assertTrue(violations.isEmpty(),
            "Webhook storage is stated once, in SECURITY.md: \"" + CANONICAL + "\". "
                + "Do not copy it into another doc. After backend announcements were removed "
                + "(1890e8b), README, SETUP, and SECURITY.md still told organizers to keep a "
                + "webhook in the Sheet while other sections said the backend holds none. "
                + "Link to SECURITY.md instead.\n"
                + String.join("\n", violations));
    }

    private static int count(String text, String needle) {
        int copies = 0;
        int from = 0;
        while (true) {
            int at = text.indexOf(needle, from);
            if (at < 0) {
                return copies;
            }
            copies++;
            from = at + needle.length();
        }
    }
}
