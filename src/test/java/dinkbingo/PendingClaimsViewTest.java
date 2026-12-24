package dinkbingo;

import dinkbingo.PendingClaims.Item;
import dinkbingo.PendingClaims.Status;
import net.runelite.client.ui.PluginPanel;
import org.junit.jupiter.api.Test;

import javax.swing.JButton;
import javax.swing.JLabel;
import javax.swing.SwingUtilities;
import java.awt.Component;
import java.awt.Container;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PendingClaimsViewTest {

    @Test
    void saysHowManyClaimsAreWaitingAndHidesWhenNoneAre() throws Exception {
        SwingUtilities.invokeAndWait(() -> {
            PendingClaimsView view = new PendingClaimsView();
            assertEquals("", view.headlineText());

            view.show(Collections.singletonList(item("a-1", Status.WAITING)));
            assertTrue(view.headlineText().endsWith("1 claim awaiting sync"),
                view.headlineText());
            view.show(Arrays.asList(item("a-1", Status.WAITING), item("a-2", Status.SENDING),
                item("a-3", Status.OTHER_EVENT)));
            assertTrue(view.headlineText().endsWith("2 claims awaiting sync"));
            view.show(Collections.singletonList(item("a-3", Status.OTHER_EVENT)));
            assertTrue(view.headlineText().endsWith("1 claim saved for another event"));

            view.show(Collections.emptyList());
            assertFalse(view.isVisible());
        });
    }

    @Test
    void discardingAsksFirst() throws Exception {
        SwingUtilities.invokeAndWait(() -> {
            boolean[] answer = {false};
            PendingClaimsView view = new PendingClaimsView() {
                @Override
                boolean confirmDiscard(PendingClaim claim) {
                    return answer[0];
                }
            };
            List<String> discarded = new ArrayList<>();
            AtomicInteger retries = new AtomicInteger();
            view.setHandlers(retries::incrementAndGet, discarded::add);
            view.show(Collections.singletonList(item("a-1", Status.WAITING)));

            button(view, "Discard").doClick();
            assertTrue(discarded.isEmpty());
            answer[0] = true;
            button(view, "Discard").doClick();
            assertEquals(Collections.singletonList("a-1"), discarded);
            button(view, "Retry now").doClick();
            assertEquals(1, retries.get());

            view.show(Collections.singletonList(item("a-1", Status.SENDING)));
            assertFalse(button(view, "Discard").isEnabled());
            assertFalse(button(view, "Retry now").isEnabled());
        });
    }

    /** The item name comes from the organizer's sheet. */
    @Test
    void namesCannotRenderAsMarkup() throws Exception {
        SwingUtilities.invokeAndWait(() -> {
            PendingClaimsView view = new PendingClaimsView();
            view.show(Collections.singletonList(new Item(new PendingClaim("a-1", "event-one-0123",
                "Jake", 1, "<html><img src=x>", "", 1L, 2, "lock_timeout"), Status.WAITING)));
            List<JLabel> labels = new ArrayList<>();
            collect(view, JLabel.class, labels);
            assertTrue(labels.stream().anyMatch(l -> l.getText().contains("&lt;img")));
            assertTrue(labels.stream().noneMatch(l -> l.getText().contains("<img")));
            assertTrue(labels.stream().anyMatch(l -> l.getText()
                .contains("Tried 2 times. The backend is busy.")));
        });
    }

    /** The sidebar is narrow and does not scroll sideways, so nothing may be wider than it. */
    @Test
    void everyRowFitsTheSidebarAndShowsItsWholeReason() throws Exception {
        SwingUtilities.invokeAndWait(() -> {
            PendingClaimsView view = new PendingClaimsView();
            view.show(Collections.singletonList(item("a-1", Status.OTHER_EVENT)));
            List<JLabel> labels = new ArrayList<>();
            collect(view, JLabel.class, labels);
            for (JLabel label : labels) {
                assertTrue(label.getPreferredSize().width < PluginPanel.PANEL_WIDTH - 20);
            }
            int name = labels.get(0).getPreferredSize().height;
            assertTrue(labels.get(1).getPreferredSize().height >= 2 * name, "the reason wraps");
        });
    }

    private static Item item(String id, Status status) {
        return new Item(PendingClaim.of(PendingClaimsTest.claim(id, 4151)), status);
    }

    private static JButton button(Container root, String text) {
        List<JButton> buttons = new ArrayList<>();
        collect(root, JButton.class, buttons);
        return buttons.stream().filter(b -> text.equals(b.getText())).findFirst()
            .orElseThrow(() -> new AssertionError("No button " + text));
    }

    private static <T> void collect(Container root, Class<T> type, List<T> found) {
        for (Component child : root.getComponents()) {
            if (type.isInstance(child)) {
                found.add(type.cast(child));
            }
            if (child instanceof Container) {
                collect((Container) child, type, found);
            }
        }
    }
}
