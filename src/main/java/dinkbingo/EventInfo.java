package dinkbingo;

import lombok.Value;
import org.jetbrains.annotations.Nullable;

import java.util.regex.Pattern;

/**
 * Which event a board belongs to, and which version of the protocol described it.
 * <p>
 * The backend URL and token do not identify an event: an organizer can start a new one on the
 * same Sheet. The id does, and it is not a credential, so it can be stored and compared.
 */
@Value
public class EventInfo {

    /** The version of the board and claim messages this client speaks. */
    public static final int API_VERSION = 3;

    /** What a backend that sends no version speaks. It has no event id either. */
    static final int UNVERSIONED = 2;

    /** The oldest backend this client works with. */
    static final int MIN_BACKEND_API_VERSION = UNVERSIONED;

    private static final Pattern ID = Pattern.compile("[A-Za-z0-9-]{1,64}");

    /** One line of the overlay. The backend applies the same limit. */
    static final int MAX_CODE_LENGTH = 24;

    private static final Pattern UNDISPLAYABLE = Pattern.compile("[\\p{C}\\s\\p{Z}<>&&[^\\p{Cs}]]+");

    /** A board from a backend that predates event identity. */
    public static final EventInfo UNIDENTIFIED = new EventInfo(null, "", UNVERSIONED, null);

    /** Null when the backend did not name one. */
    @Nullable
    String id;

    /** The organizer's name for the event, one bounded line, or "". */
    String name;

    int apiVersion;

    /**
     * The organizer's code for the overlay: "" when none is set, null when the backend has no
     * such setting.
     */
    @Nullable
    String verificationCode;

    static EventInfo of(@Nullable String id, @Nullable String name, int apiVersion) {
        return of(id, name, apiVersion, null);
    }

    static EventInfo of(
        @Nullable String id, @Nullable String name, int apiVersion, @Nullable String code
    ) {
        return new EventInfo(
            id != null && ID.matcher(id).matches() ? id : null,
            name == null ? "" : BingoErrors.summarize(name),
            apiVersion > 0 ? apiVersion : UNVERSIONED,
            code == null ? null : displayCode(code));
    }

    /**
     * A code reduced to one short line of plain text.
     * <p>
     * The overlay reads {@code <col=...>} as markup, so angle brackets are dropped along with
     * control and invisible formatting characters.
     */
    static String displayCode(String code) {
        String text = UNDISPLAYABLE.matcher(code).replaceAll(" ").trim();
        if (text.length() <= MAX_CODE_LENGTH) {
            return text;
        }
        int end = Character.isHighSurrogate(text.charAt(MAX_CODE_LENGTH - 1))
            ? MAX_CODE_LENGTH - 1 : MAX_CODE_LENGTH;
        return text.substring(0, end).trim();
    }

    /** Whether the backend can tell its events apart at all. */
    public boolean isVersioned() {
        return apiVersion > UNVERSIONED;
    }

    /**
     * Whether this is certainly a different event from {@code other}. An event with no id
     * proves nothing either way, which is what an organizer upgrading mid-event looks like.
     */
    public boolean differsFrom(@Nullable String otherId) {
        return id != null && otherId != null && !id.equals(otherId);
    }

    /**
     * Why this client and that backend cannot work together, as a {@link BingoErrors} code, or
     * null when they can.
     */
    @Nullable
    static String incompatibility(int backendApiVersion, int minClientApiVersion) {
        if (minClientApiVersion > API_VERSION) {
            return BingoErrors.CLIENT_OUTDATED;
        }
        int backend = backendApiVersion > 0 ? backendApiVersion : UNVERSIONED;
        return backend < MIN_BACKEND_API_VERSION ? BingoErrors.BACKEND_OUTDATED : null;
    }
}
