package dinkbingo;

import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Guards against reintroducing {@code SwingUtil.fastRemoveAll}, which enters an AWT
 * {@code SecondaryLoop} and pumps queued Swing events mid-render. That re-entrancy let older
 * renders paint over newer screens in both the board view (37621f9) and the system-check view
 * (#60).
 */
class SwingRenderGuardTest {

    private static final Path MAIN_JAVA_ROOT = Paths.get("src", "main", "java");
    private static final Pattern BLOCK_COMMENT = Pattern.compile("/\\*.*?\\*/", Pattern.DOTALL);
    private static final Pattern LINE_COMMENT = Pattern.compile("//.*");
    private static final Pattern FAST_REMOVE_ALL = Pattern.compile("\\bfastRemoveAll\\s*\\(");

    @Test
    void productionCodeDoesNotCallSwingUtilFastRemoveAll() throws IOException {
        List<String> violations = new ArrayList<>();
        try (Stream<Path> paths = Files.walk(MAIN_JAVA_ROOT)) {
            paths.filter(path -> path.toString().endsWith(".java"))
                .sorted()
                .forEach(path -> checkFile(path, violations));
        }
        assertTrue(violations.isEmpty(),
            "Do not call SwingUtil.fastRemoveAll in production code: it pumps the Swing event "
                + "queue re-entrantly and lets older renders paint over newer screens. Use "
                + "Container.removeAll() on small panels instead. Violations:\n"
                + String.join("\n", violations));
    }

    private static void checkFile(Path path, List<String> violations) {
        String source;
        try {
            source = Files.readString(path, StandardCharsets.UTF_8);
        } catch (IOException e) {
            throw new IllegalStateException("Failed to read " + path, e);
        }

        String withoutBlockComments = preserveNewlines(BLOCK_COMMENT.matcher(source));
        String[] lines = withoutBlockComments.split("\n", -1);
        for (int i = 0; i < lines.length; i++) {
            String code = LINE_COMMENT.matcher(lines[i]).replaceAll("");
            if (FAST_REMOVE_ALL.matcher(code).find()) {
                violations.add(path + ":" + (i + 1) + ": " + lines[i].trim());
            }
        }
    }

    private static String preserveNewlines(Matcher matcher) {
        StringBuffer out = new StringBuffer();
        while (matcher.find()) {
            String match = matcher.group();
            StringBuilder replacement = new StringBuilder();
            for (int i = 0; i < match.length(); i++) {
                if (match.charAt(i) == '\n') {
                    replacement.append('\n');
                }
            }
            matcher.appendReplacement(out, Matcher.quoteReplacement(replacement.toString()));
        }
        matcher.appendTail(out);
        return out.toString();
    }
}
