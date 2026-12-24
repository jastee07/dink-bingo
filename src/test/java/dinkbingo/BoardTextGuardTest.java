package dinkbingo;

import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * The panel used to hand tile, team, and player names straight to a label. Swing renders a
 * leading {@code <html>} as HTML. c4ff6ce wrapped the names that were already on screen;
 * this check fails if a later label skips the wrapper.
 */
class BoardTextGuardTest {

    private static final Path MAIN_JAVA = Paths.get("src", "main", "java");
    private static final Path BEFORE = Paths.get(
        "src", "test", "resources", "dinkbingo", "board-names-before-c4ff6ce.java");

    @Test
    void productionLabelsWrapBoardNames() throws IOException {
        List<String> violations = new ArrayList<>();
        try (Stream<Path> paths = Files.walk(MAIN_JAVA)) {
            paths.filter(path -> path.toString().endsWith(".java"))
                .sorted()
                .forEach(path -> violations.addAll(violationsIn(path)));
        }
        assertTrue(violations.isEmpty(), BoardTextGuard.explain(violations));
        String panel = Files.readString(
            Paths.get("src", "main", "java", "dinkbingo", "BingoPanel.java"), StandardCharsets.UTF_8);
        assertTrue(BoardTextGuard.parses(panel, "buildTileRow"), "BingoPanel was not parsed");
        assertTrue(BoardTextGuard.parses(panel, "addProgressLabel"), "BingoPanel was not parsed");
    }

    @Test
    void namesBeforeC4ff6ceAreRejected() throws IOException {
        String source = Files.readString(BEFORE, StandardCharsets.UTF_8);
        assertTrue(BoardTextGuard.parses(source, "buildTileRow"), "the fixture was not parsed");
        assertTrue(BoardTextGuard.parses(source, "addProgressLabel"), "the fixture was not parsed");
        assertTrue(BoardTextGuard.parses(source, "buildCreditedItemRow"), "the fixture was not parsed");
        List<String> violations = BoardTextGuard.violations(source, BEFORE.toString());
        String report = String.join("\n", violations);

        assertTrue(report.contains("headerLabel.setText(staleReason == null"), report);
        assertTrue(report.contains("smallLabel(tile.getName(), OPEN_COLOR)"), report);
        assertTrue(report.contains("Claimed by "), report);
        assertTrue(report.contains("smallLabel(tile.getClaimedBy()"), report);
        assertTrue(report.contains("smallLabel(option.getName(), OPEN_COLOR)"), report);
        assertTrue(report.contains("Eligible for "), report);
        assertTrue(report.contains("setToolTipText(tooltip)"), report);
        assertTrue(report.contains("smallLabel(claimedBy,"), report);
        assertTrue(report.contains("getClaimedItems().isEmpty()"), report);
        assertTrue(report.contains("setToolTipText((tile.isClaimed()"), report);

        assertFalse(report.contains("check.getName()"), report);
        assertFalse(report.contains("struckThrough(tile.getName())"), report);
        assertFalse(report.contains("struckThrough(credited.getName())"), report);
        assertFalse(report.contains("Not claiming drops"), report);
    }

    @Test
    void rawActivityNamesAreRejected() {
        String source = "class P { void row(TeamActivity entry) {\n"
            + "smallLabel(entry.getItemName(), C);\n"
            + "String tile = PREFIX + entry.getTileName();\n"
            + "row.setToolTipText(tile);\n"
            + "smallLabel(boardText(entry.getItemName()), C); } }";
        List<String> violations = BoardTextGuard.violations(source, "P.java");
        assertTrue(violations.size() == 2, violations.toString());
    }

    private static List<String> violationsIn(Path path) {
        try {
            return BoardTextGuard.violations(
                Files.readString(path, StandardCharsets.UTF_8), path.toString());
        } catch (IOException e) {
            throw new IllegalStateException("Failed to read " + path, e);
        }
    }
}
