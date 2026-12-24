package dinkbingo;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import dinkbingo.BingoResponses.ClaimResponse;
import net.runelite.client.config.ConfigItem;
import net.runelite.client.eventbus.EventBus;
import net.runelite.client.events.PluginMessage;
import okhttp3.HttpUrl;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.MockitoAnnotations;
import org.slf4j.LoggerFactory;

import java.time.Instant;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class BingoAnnouncerTest {

    @Mock
    private EventBus eventBus;

    @Mock
    private BingoConfig config;

    private BingoAnnouncer announcer;

    @BeforeEach
    void setUp() {
        MockitoAnnotations.openMocks(this);
        when(config.notifyMessage()).thenReturn("%USERNAME% claimed %ITEM% for %TEAM% — %REMAINING% tiles left");
        when(config.progressMessage()).thenReturn(
            "%USERNAME% added %ITEM% to %TILE% for %TEAM% — %PROGRESS%/%REQUIRED%");
        when(config.sendScreenshot()).thenReturn(true);
        when(config.bingoWebhook()).thenReturn("");

        announcer = new BingoAnnouncer(eventBus, config);
    }

    @Test
    void postsADinkNotifyMessageForAClaim() {
        announcer.announce(claim(BingoResponses.CLAIMED), "Abyssal demon");

        PluginMessage message = capture();
        assertEquals("dink", message.getNamespace());
        assertEquals("notify", message.getName());

        Map<String, Object> data = message.getData();
        assertEquals("Bingo with Dink Notifications", data.get("sourcePlugin"));
        assertEquals("Bingo tile completed", data.get("title"));
        assertEquals(true, data.get("imageRequested"));
        assertEquals("https://static.runelite.net/cache/item/icon/4151.png", data.get("thumbnail"));
        assertTrue(String.valueOf(data.get("text")).contains("%ITEM%"));
    }

    /** Dink takes the picture when it is told, so a late post must not pass for a live one. */
    @Test
    void aLateClaimIsLabelledWithItsDropTimeAndStillAsksForAScreenshot() {
        ClaimResponse late = claim(BingoResponses.CLAIMED);
        late.setLate(true);

        announcer.announce(late, "Abyssal demon", Instant.parse("2026-01-10T16:58:30Z"));

        Map<String, Object> data = capture().getData();
        assertEquals("Bingo tile completed (late claim)", data.get("title"));
        assertEquals(true, data.get("imageRequested"));
        String fields = String.valueOf(data.get("fields"));
        assertTrue(fields.contains("2026-01-10 16:58 UTC"), fields);
        assertTrue(fields.contains("after the event ended"), fields);
        assertTrue(fields.contains("not at the drop"), fields);

        // A current backend words it in the organizer's time zone.
        late.setDropTime("2026-01-10 11:58 EST");
        announcer.announce(late, "Abyssal demon", Instant.parse("2026-01-10T16:58:30Z"));
        ArgumentCaptor<PluginMessage> posts = ArgumentCaptor.forClass(PluginMessage.class);
        verify(eventBus, times(2)).post(posts.capture());
        fields = String.valueOf(posts.getValue().getData().get("fields"));
        assertTrue(fields.contains("2026-01-10 11:58 EST"), fields);
        assertFalse(fields.contains("UTC"), fields);
    }

    @Test
    void aClaimRecoveredDuringTheEventIsDelayedRatherThanLate() {
        announcer.announce(claim(BingoResponses.PROGRESS), "x", Instant.parse("2026-01-10T16:58:30Z"));

        Map<String, Object> data = capture().getData();
        assertEquals("Bingo tile progress (delayed claim)", data.get("title"));
        assertFalse(String.valueOf(data.get("fields")).contains("event ended"));
    }

    @Test
    void suppliesReplacementsForEveryTemplateToken() {
        announcer.announce(claim(BingoResponses.CLAIMED), "Abyssal demon");

        Map<String, Map<String, String>> replacements = replacements();

        assertEquals("Abyssal whip", replacements.get("%ITEM%").get("value"));
        assertTrue(replacements.get("%ITEM%").get("richValue").contains("oldschool.runescape.wiki"));
        assertEquals("Any rare drop", replacements.get("%TILE%").get("value"));
        assertEquals("Team One", replacements.get("%TEAM%").get("value"));
        assertEquals("2", replacements.get("%PROGRESS%").get("value"));
        assertEquals("2", replacements.get("%REQUIRED%").get("value"));
        assertEquals("3", replacements.get("%REMAINING%").get("value"));
        assertEquals("Abyssal demon", replacements.get("%SOURCE%").get("value"));
    }

    @Test
    void linksTheItemNameToAWikiSearchForIt() {
        announcer.announce(claim(BingoResponses.CLAIMED), "Abyssal demon");

        assertEquals(
            "[Abyssal whip](https://oldschool.runescape.wiki/w/Special:Search?search=Abyssal+whip)",
            replacements().get("%ITEM%").get("richValue"));
    }

    /**
     * The search term is a query-string value and the label is Discord markdown, so an item
     * name is only safe in either position once it has been encoded for that position.
     */
    @Test
    void encodesTheWikiLinkForItemNamesCarryingQueryOrMarkdownCharacters() {
        ClaimResponse response = claim(BingoResponses.CLAIMED);
        response.setItemName("Odd item & co + [special]");

        announcer.announce(response, "Abyssal demon");

        Map<String, String> item = replacements().get("%ITEM%");
        assertEquals("Odd item & co + [special]", item.get("value"));
        assertEquals(
            "[Odd item & co + \\[special\\]](https://oldschool.runescape.wiki/w/Special:Search"
                + "?search=Odd+item+%26+co+%2B+%5Bspecial%5D)",
            item.get("richValue"));
    }

    @Test
    void includesTheLogicalTileAndWinningItemAsEvidence() {
        announcer.announce(claim(BingoResponses.CLAIMED), "Abyssal demon");

        Map<String, Object> data = capture().getData();
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> fields = (List<Map<String, Object>>) data.get("fields");
        assertTrue(fields.stream().anyMatch(field ->
            "Bingo Tile".equals(field.get("name")) && "Any rare drop".equals(field.get("value"))));
        assertTrue(fields.stream().anyMatch(field ->
            "Completing Item".equals(field.get("name")) && "Abyssal whip".equals(field.get("value"))));
        assertTrue(fields.stream().anyMatch(field ->
            "Progress".equals(field.get("name")) && "2 / 2".equals(field.get("value"))));
        assertTrue(fields.stream().anyMatch(field ->
            "Credited Items".equals(field.get("name"))
                && "Bandos chestplate, Abyssal whip".equals(field.get("value"))));
    }

    @Test
    void postsADinkNotifyMessageForAcceptedProgress() {
        ClaimResponse response = claim(BingoResponses.PROGRESS);
        response.setProgress(1);
        response.setComplete(false);
        response.setPoints(0);

        announcer.announce(response, "Abyssal demon");

        Map<String, Object> data = capture().getData();
        assertEquals("Bingo tile progress", data.get("title"));
        assertEquals(config.progressMessage(), data.get("text"));
        @SuppressWarnings("unchecked")
        Map<String, Object> metadata = (Map<String, Object>) data.get("metadata");
        assertEquals(0, metadata.get("points"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> fields = (List<Map<String, Object>>) data.get("fields");
        assertTrue(fields.stream().anyMatch(field ->
            "Contributed Item".equals(field.get("name")) && "Abyssal whip".equals(field.get("value"))));
    }

    /** Dink drops the entire request unless every url is an okhttp3.HttpUrl instance. */
    @Test
    void passesWebhookOverrideAsHttpUrlInstances() {
        when(config.bingoWebhook()).thenReturn("https://discord.com/api/webhooks/a/b");

        announcer.announce(claim(BingoResponses.CLAIMED), "Abyssal demon");

        Object urls = capture().getData().get("urls");
        assertTrue(urls instanceof List);
        for (Object url : (List<?>) urls) {
            assertTrue(url instanceof HttpUrl, "Dink rejects url entries that are not HttpUrl");
        }
    }

    @Test
    void omitsUrlsWhenNoOverrideIsSet() {
        announcer.announce(claim(BingoResponses.CLAIMED), "Abyssal demon");
        assertFalse(capture().getData().containsKey("urls"));
    }

    @Test
    void omitsAnInsecureWebhookOverride() {
        when(config.bingoWebhook()).thenReturn("http://example.com/webhook");
        announcer.announce(claim(BingoResponses.CLAIMED), "Abyssal demon");
        assertFalse(capture().getData().containsKey("urls"));
    }

    @Test
    void doesNotAnnounceADuplicate() {
        announcer.announce(claim(BingoResponses.DUPLICATE), "Abyssal demon");
        verify(eventBus, never()).post(any());
    }

    @Test
    void doesNotAnnounceWhenTheRsnIsNotOnATeam() {
        announcer.announce(claim(BingoResponses.NOT_ON_TEAM), "Abyssal demon");
        verify(eventBus, never()).post(any());
    }

    @Test
    void announcesAReplayReturnedToTheOriginalInFlightClaim() {
        ClaimResponse response = claim(BingoResponses.CLAIMED);
        response.setReplay(true);

        announcer.announce(response, "Abyssal demon");

        assertEquals("notify", capture().getName());
    }

    @Test
    void toleratesANullResponse() {
        announcer.announce(null, "Abyssal demon");
        verify(eventBus, never()).post(any());
    }

    // ------------------------------------------------------------------
    // Dink test notification
    // ------------------------------------------------------------------

    /**
     * The whole point of the test action is that it exercises the real handoff, so it has to
     * be the same namespace and message name Dink listens on.
     */
    @Test
    void dinkTestPostsOnTheSameExternalMessageAsARealAnnouncement() {
        announcer.announceTest();

        PluginMessage message = capture();
        assertEquals("dink", message.getNamespace());
        assertEquals("notify", message.getName());
        assertEquals("Bingo with Dink Notifications", message.getData().get("sourcePlugin"));
    }

    /** A test that read like a drop would be usable as fake proof of one. */
    @Test
    void dinkTestIsUnmistakablyMarkedAsATest() {
        announcer.announceTest();

        Map<String, Object> data = capture().getData();
        String title = String.valueOf(data.get("title"));
        String text = String.valueOf(data.get("text"));
        assertTrue(title.toLowerCase().contains("test"), title);
        assertTrue(title.toLowerCase().contains("not a claim"), title);
        assertTrue(text.contains("TEST"), text);
        assertTrue(text.contains("no tile was claimed"), text);

        @SuppressWarnings("unchecked")
        List<Map<String, Object>> fields = (List<Map<String, Object>>) data.get("fields");
        assertTrue(fields.stream().anyMatch(field -> "Test".equals(field.get("name"))));
    }

    /** No item, no tile, no team: nothing that could be read as a drop that happened. */
    @Test
    void dinkTestCarriesNoClaimDetail() {
        announcer.announceTest();

        Map<String, Object> data = capture().getData();
        assertFalse(data.containsKey("thumbnail"));
        assertFalse(data.containsKey("replacements"));

        @SuppressWarnings("unchecked")
        Map<String, Object> metadata = (Map<String, Object>) data.get("metadata");
        assertEquals(true, metadata.get("test"));
        assertFalse(metadata.containsKey("itemId"));
        assertFalse(metadata.containsKey("tileId"));
        assertFalse(metadata.containsKey("team"));

        @SuppressWarnings("unchecked")
        List<Map<String, Object>> fields = (List<Map<String, Object>>) data.get("fields");
        assertFalse(fields.stream().anyMatch(field -> "Team".equals(field.get("name"))));
        assertFalse(fields.stream().anyMatch(field -> "Progress".equals(field.get("name"))));
    }

    /** Verifying the screenshot path is most of why an organizer asks for a test. */
    @Test
    void dinkTestRequestsAnImageExactlyWhenARealAnnouncementWould() {
        announcer.announceTest();
        assertEquals(true, capture().getData().get("imageRequested"));

        when(config.sendScreenshot()).thenReturn(false);
        announcer = new BingoAnnouncer(eventBus, config);
        announcer.announceTest();

        ArgumentCaptor<PluginMessage> captor = ArgumentCaptor.forClass(PluginMessage.class);
        verify(eventBus, times(2)).post(captor.capture());
        assertEquals(false, captor.getAllValues().get(1).getData().get("imageRequested"));
    }

    /**
     * A test routed anywhere other than the configured override would prove the wrong
     * channel works.
     */
    @Test
    void dinkTestUsesTheSameUrlSelectionAsARealAnnouncement() {
        when(config.bingoWebhook()).thenReturn("https://discord.com/api/webhooks/a/b");

        announcer.announceTest();

        Object urls = capture().getData().get("urls");
        assertTrue(urls instanceof List);
        assertEquals(1, ((List<?>) urls).size());
        for (Object url : (List<?>) urls) {
            assertTrue(url instanceof HttpUrl, "Dink rejects url entries that are not HttpUrl");
            assertEquals("https://discord.com/api/webhooks/a/b", url.toString());
        }
    }

    @Test
    void dinkTestOmitsUrlsWhenNoOverrideIsSet() {
        announcer.announceTest();
        assertFalse(capture().getData().containsKey("urls"));
    }

    @Test
    void dinkTestOmitsAnInsecureWebhookOverride() {
        when(config.bingoWebhook()).thenReturn("http://example.com/webhook");
        announcer.announceTest();
        assertFalse(capture().getData().containsKey("urls"));
    }

    /**
     * An empty field leaves the channel to Dink. A non-empty field is ignored only when
     * none of its lines survive as an HTTPS url, which is the case the player has to be
     * told about.
     */
    @Test
    void webhookOverrideIgnoredOnlyWhenNothingHttpsRemains() {
        assertFalse(BingoAnnouncer.webhookOverrideIgnored(null));
        assertFalse(BingoAnnouncer.webhookOverrideIgnored(""));
        assertFalse(BingoAnnouncer.webhookOverrideIgnored("  \n  "));
        assertFalse(BingoAnnouncer.webhookOverrideIgnored("https://discord.com/api/webhooks/a/b"));
        assertFalse(BingoAnnouncer.webhookOverrideIgnored(
            "http://example.com/nope\nhttps://discord.com/api/webhooks/a/b"));
        assertTrue(BingoAnnouncer.webhookOverrideIgnored("http://example.com/webhook"));
        assertTrue(BingoAnnouncer.webhookOverrideIgnored("not a url"));
        assertTrue(BingoAnnouncer.webhookOverrideIgnored("http://a.example\nnot-a-url"));
    }

    /** A usable line is still sent when a neighbour is not, and only as an HttpUrl. */
    @Test
    void keepsTheHttpsLineOfAMixedOverride() {
        when(config.bingoWebhook()).thenReturn(
            "not a url\nhttps://discord.com/api/webhooks/a/b\nhttp://example.com/webhook");

        announcer.announce(claim(BingoResponses.CLAIMED), "Abyssal demon");

        Object urls = capture().getData().get("urls");
        assertTrue(urls instanceof List);
        assertEquals(1, ((List<?>) urls).size());
        Object url = ((List<?>) urls).get(0);
        assertTrue(url instanceof HttpUrl);
        assertEquals("https://discord.com/api/webhooks/a/b", url.toString());
    }

    /**
     * The override is a webhook secret. It is handed to Dink as an HttpUrl and must not
     * also be written to the log, which is the file a player pastes when they are stuck.
     */
    @Test
    void aValidOverrideIsSentAsHttpUrlsAndNotLogged() {
        String secret = "https://discord.com/api/webhooks/a/b";
        when(config.bingoWebhook()).thenReturn(secret);
        Logger logger = (Logger) LoggerFactory.getLogger(BingoAnnouncer.class);
        ListAppender<ILoggingEvent> appender = new ListAppender<>();
        appender.start();
        logger.addAppender(appender);
        try {
            announcer.announce(claim(BingoResponses.CLAIMED), "Abyssal demon");
            announcer.announceTest();

            ArgumentCaptor<PluginMessage> captor = ArgumentCaptor.forClass(PluginMessage.class);
            verify(eventBus, times(2)).post(captor.capture());
            for (PluginMessage message : captor.getAllValues()) {
                Object urls = message.getData().get("urls");
                assertTrue(urls instanceof List);
                assertEquals(1, ((List<?>) urls).size());
                assertTrue(((List<?>) urls).get(0) instanceof HttpUrl);
            }
            assertFalse(appender.list.isEmpty());
            for (ILoggingEvent event : appender.list) {
                assertFalse(event.getFormattedMessage().contains(secret),
                    event.getFormattedMessage());
                assertFalse(event.getFormattedMessage().contains("discord.com"),
                    event.getFormattedMessage());
            }
        } finally {
            logger.detachAppender(appender);
        }
    }

    /** Changing the field asks before screenshots and the RSN leave for that Discord URL. */
    @Test
    void theWebhookSettingWarnsThatScreenshotsAndTheRsnAreSent() throws Exception {
        ConfigItem item = BingoConfig.class.getMethod("bingoWebhook").getAnnotation(ConfigItem.class);
        assertNotNull(item);
        assertTrue(item.secret());
        assertTrue(item.warning().toLowerCase().contains("screenshot"), item.warning());
        assertTrue(item.warning().contains("RSN"), item.warning());
        assertTrue(item.warning().toLowerCase().contains("discord"), item.warning());
        assertTrue(item.warning().contains("Dink"), item.warning());
    }

    // ------------------------------------------------------------------

    @SuppressWarnings("unchecked")
    private Map<String, Map<String, String>> replacements() {
        return (Map<String, Map<String, String>>) capture().getData().get("replacements");
    }

    private PluginMessage capture() {
        ArgumentCaptor<PluginMessage> captor = ArgumentCaptor.forClass(PluginMessage.class);
        verify(eventBus).post(captor.capture());
        return captor.getValue();
    }

    private static ClaimResponse claim(String status) {
        ClaimResponse response = new ClaimResponse();
        response.setStatus(status);
        response.setTeam("Team One");
        response.setTileId("rare-drop");
        response.setTileName("Any rare drop");
        response.setItemId(4151);
        response.setItemName("Abyssal whip");
        response.setPoints(1);
        response.setProgress(2);
        response.setRequired(2);
        response.setComplete(true);
        response.setRemaining(3);
        response.setTotal(10);
        BingoResponses.BoardClaimedItem first = new BingoResponses.BoardClaimedItem();
        first.setId(11832);
        first.setName("Bandos chestplate");
        BingoResponses.BoardClaimedItem second = new BingoResponses.BoardClaimedItem();
        second.setId(4151);
        second.setName("Abyssal whip");
        response.setClaimedItems(java.util.Arrays.asList(first, second));
        return response;
    }
}
