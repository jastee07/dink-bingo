package dinkbingo;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Fails when a board, team, or player name can reach a Swing label or tooltip raw.
 * <p>
 * Swing renders a string that starts with {@code <html>} as HTML, and that HTML can contain
 * {@code <img src>}. Backend error text was kept from leading a label, then the same strings
 * shipped again as tile, team, and player names (c4ff6ce). {@code boardText}, {@code struckThrough},
 * {@code escape}, and {@code wrappingLabel} are the wrappers that stop it.
 */
final class BoardTextGuard {

    private static final Set<String> CONTROL = Set.of(
        "if", "for", "while", "switch", "catch", "synchronized");
    private static final Set<String> SANITIZERS = Set.of(
        "boardText", "struckThrough", "escape", "wrappingLabel");
    private static final Pattern UNSAFE_GETTER = Pattern.compile(
        "\\.(?:getName|getItemName|getTileName|getTeam|getClaimedBy|getDetail|getAction)\\s*\\(");
    private static final Pattern SINK = Pattern.compile(
        "(?<![A-Za-z0-9_])(?:setToolTipText|setText|smallLabel|new\\s+JLabel)\\s*\\(");
    private static final Pattern NULL_CHECK = Pattern.compile(
        "\\b([A-Za-z_][A-Za-z0-9_]*)\\s*[!=]=\\s*null|null\\s*[!=]=\\s*([A-Za-z_][A-Za-z0-9_]*)");

    private BoardTextGuard() {
    }

    static boolean parses(String source, String methodName) {
        for (Method method : methods(blankNonCode(source))) {
            if (method.name.equals(methodName)) {
                return true;
            }
        }
        return false;
    }

    static List<String> violations(String source, String display) {
        String code = blankNonCode(source);
        List<Method> methods = methods(code);
        Map<String, Set<Integer>> taintedParams = taintedParameters(code, methods);

        List<String> violations = new ArrayList<>();
        for (Method method : methods) {
            if (method.name.equals("smallLabel")) {
                continue;
            }
            Set<String> tainted = taintedNames(method, taintedParams.getOrDefault(method.name, Set.of()));
            Matcher sinks = SINK.matcher(method.body);
            while (sinks.find()) {
                int open = indexOf(method.body, '(', sinks.start());
                int close = matchForward(method.body, open, '(', ')');
                String args = method.body.substring(open + 1, close);
                if (unsanitized(args, tainted)) {
                    int at = method.bodyStart + sinks.start();
                    violations.add(display + ":" + lineNumber(source, at) + ": " + lineText(source, at));
                }
            }
        }
        return violations;
    }

    static String explain(List<String> violations) {
        return "A board, team, or player name reached a JLabel or tooltip without boardText(), "
            + "struckThrough(), escape(), or wrappingLabel(). Swing renders a leading <html> as HTML, "
            + "including <img src>. Backend error text was wrapped for this, then tile, team, and player "
            + "names had to be wrapped again (c4ff6ce) because later labels skipped it. Wrap the value.\n"
            + String.join("\n", violations);
    }

    private static Set<String> taintedNames(Method method, Set<Integer> taintedParams) {
        Set<String> tainted = new HashSet<>();
        for (int index : taintedParams) {
            if (index < method.parameters.size()) {
                tainted.add(method.parameters.get(index));
            }
        }
        boolean changed = true;
        while (changed) {
            changed = false;
            for (Assignment assignment : method.assignments) {
                if (!tainted.contains(assignment.name) && unsanitized(assignment.rhs, tainted)) {
                    tainted.add(assignment.name);
                    changed = true;
                }
            }
            for (Absorption absorption : method.absorptions) {
                if (!tainted.contains(absorption.receiver) && unsanitized(absorption.args, tainted)) {
                    tainted.add(absorption.receiver);
                    changed = true;
                }
            }
        }
        return tainted;
    }

    private static boolean unsanitized(String expr, Set<String> tainted) {
        String visible = NULL_CHECK.matcher(stripSanitizers(expr)).replaceAll(" ");
        // System-check row titles are fixed labels. Their detail and action are not.
        visible = visible.replaceAll("\\bcheck\\.getName\\s*\\(", " ");
        if (UNSAFE_GETTER.matcher(visible).find()) {
            return true;
        }
        for (String name : tainted) {
            if (Pattern.compile("\\b" + Pattern.quote(name) + "\\b").matcher(visible).find()) {
                return true;
            }
        }
        return false;
    }

    private static String stripSanitizers(String expr) {
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < expr.length(); ) {
            String name = sanitizerAt(expr, i);
            if (name != null) {
                int open = indexOf(expr, '(', i + name.length());
                if (open >= 0) {
                    i = matchForward(expr, open, '(', ')') + 1;
                    continue;
                }
            }
            out.append(expr.charAt(i));
            i++;
        }
        return out.toString();
    }

    private static String sanitizerAt(String expr, int i) {
        for (String name : SANITIZERS) {
            if (!expr.startsWith(name, i)) {
                continue;
            }
            int before = i - 1;
            int after = i + name.length();
            boolean boundaryBefore = before < 0 || !Character.isJavaIdentifierPart(expr.charAt(before));
            boolean call = after < expr.length() && (expr.charAt(after) == '('
                || Character.isWhitespace(expr.charAt(after)));
            if (boundaryBefore && call) {
                return name;
            }
        }
        return null;
    }

    private static Map<String, Set<Integer>> taintedParameters(String code, List<Method> methods) {
        Map<String, Method> byArity = new HashMap<>();
        for (Method method : methods) {
            byArity.put(method.name + "/" + method.parameters.size(), method);
        }
        Map<String, Set<Integer>> tainted = new HashMap<>();
        for (int i = 0; i < code.length(); ) {
            if (!Character.isJavaIdentifierStart(code.charAt(i))) {
                i++;
                continue;
            }
            int start = i;
            while (i < code.length() && Character.isJavaIdentifierPart(code.charAt(i))) {
                i++;
            }
            String name = code.substring(start, i);
            int open = i;
            while (open < code.length() && Character.isWhitespace(code.charAt(open))) {
                open++;
            }
            if (open >= code.length() || code.charAt(open) != '(') {
                continue;
            }
            int close = matchForward(code, open, '(', ')');
            int after = close + 1;
            while (after < code.length() && Character.isWhitespace(code.charAt(after))) {
                after++;
            }
            if (after < code.length() && (code.charAt(after) == '{' || code.startsWith("throws", after))) {
                i = close + 1;
                continue;
            }
            List<String> args = splitArgs(code.substring(open + 1, close));
            Method method = byArity.get(name + "/" + args.size());
            if (method == null) {
                i = close + 1;
                continue;
            }
            for (int arg = 0; arg < args.size(); arg++) {
                if (unsanitized(args.get(arg), Set.of())) {
                    tainted.computeIfAbsent(method.name, key -> new HashSet<>()).add(arg);
                }
            }
            i = close + 1;
        }
        return tainted;
    }

    private static List<Method> methods(String code) {
        List<Method> methods = new ArrayList<>();
        for (int i = 0; i < code.length(); i++) {
            if (code.charAt(i) != '{') {
                continue;
            }
            int closeParen = previousNonSpace(code, i - 1);
            if (closeParen < 0 || code.charAt(closeParen) != ')') {
                continue;
            }
            int openParen = matchBackward(code, closeParen, ')', '(');
            int nameEnd = previousNonSpace(code, openParen - 1);
            if (nameEnd < 0 || !Character.isJavaIdentifierPart(code.charAt(nameEnd))) {
                continue;
            }
            int nameStart = nameEnd;
            while (nameStart > 0 && Character.isJavaIdentifierPart(code.charAt(nameStart - 1))) {
                nameStart--;
            }
            String name = code.substring(nameStart, nameEnd + 1);
            if (CONTROL.contains(name)) {
                continue;
            }
            int bodyEnd = matchForward(code, i, '{', '}');
            Method method = new Method(name, code.substring(i + 1, bodyEnd), i + 1);
            method.parameters.addAll(parameterNames(code.substring(openParen + 1, closeParen)));
            collectFlows(method);
            methods.add(method);
        }
        return methods;
    }

    private static void collectFlows(Method method) {
        String body = method.body;
        int paren = 0;
        int brace = 0;
        int bracket = 0;
        for (int i = 0; i < body.length(); i++) {
            char c = body.charAt(i);
            if (c == '(') {
                paren++;
            } else if (c == ')') {
                paren--;
            } else if (c == '{') {
                brace++;
            } else if (c == '}') {
                brace--;
            } else if (c == '[') {
                bracket++;
            } else if (c == ']') {
                bracket--;
            } else if (c == '=' && paren == 0 && brace == 0 && bracket == 0 && !isComparison(body, i)) {
                String lhs = identifierBefore(body, i);
                if (lhs == null) {
                    continue;
                }
                int rhsStart = i + 1;
                int rhsEnd = statementEnd(body, rhsStart);
                method.assignments.add(new Assignment(lhs, body.substring(rhsStart, rhsEnd)));
                i = rhsEnd;
            } else if (c == '.' && paren >= 0) {
                String receiver = identifierBefore(body, i);
                if (receiver == null) {
                    continue;
                }
                int member = i + 1;
                while (member < body.length() && Character.isWhitespace(body.charAt(member))) {
                    member++;
                }
                if (member >= body.length() || !Character.isJavaIdentifierStart(body.charAt(member))) {
                    continue;
                }
                int memberEnd = member + 1;
                while (memberEnd < body.length() && Character.isJavaIdentifierPart(body.charAt(memberEnd))) {
                    memberEnd++;
                }
                int open = memberEnd;
                while (open < body.length() && Character.isWhitespace(body.charAt(open))) {
                    open++;
                }
                if (open >= body.length() || body.charAt(open) != '(') {
                    continue;
                }
                int close = matchForward(body, open, '(', ')');
                method.absorptions.add(new Absorption(receiver, body.substring(open + 1, close)));
            }
        }
    }

    private static boolean isComparison(String body, int eq) {
        char before = eq > 0 ? body.charAt(eq - 1) : 0;
        char after = eq + 1 < body.length() ? body.charAt(eq + 1) : 0;
        return before == '=' || before == '!' || before == '<' || before == '>' || after == '=';
    }

    private static int statementEnd(String body, int start) {
        int paren = 0;
        int brace = 0;
        int bracket = 0;
        for (int i = start; i < body.length(); i++) {
            char c = body.charAt(i);
            if (c == '(') {
                paren++;
            } else if (c == ')') {
                paren--;
            } else if (c == '{') {
                brace++;
            } else if (c == '}') {
                brace--;
            } else if (c == '[') {
                bracket++;
            } else if (c == ']') {
                bracket--;
            } else if (c == ';' && paren == 0 && brace == 0 && bracket == 0) {
                return i;
            }
        }
        return body.length();
    }

    private static String identifierBefore(String body, int index) {
        int end = previousNonSpace(body, index - 1);
        if (end < 0 || !Character.isJavaIdentifierPart(body.charAt(end))) {
            return null;
        }
        int start = end;
        while (start > 0 && Character.isJavaIdentifierPart(body.charAt(start - 1))) {
            start--;
        }
        if (start > 0 && body.charAt(start - 1) == '.') {
            return null;
        }
        return body.substring(start, end + 1);
    }

    private static List<String> parameterNames(String params) {
        List<String> names = new ArrayList<>();
        for (String param : splitArgs(params)) {
            String name = lastIdentifier(param.trim());
            if (name != null && !name.equals("void")) {
                names.add(name);
            }
        }
        return names;
    }

    private static String lastIdentifier(String param) {
        int i = param.length() - 1;
        while (i >= 0 && !Character.isJavaIdentifierPart(param.charAt(i))) {
            i--;
        }
        if (i < 0) {
            return null;
        }
        int end = i + 1;
        while (i >= 0 && Character.isJavaIdentifierPart(param.charAt(i))) {
            i--;
        }
        return param.substring(i + 1, end);
    }

    private static List<String> splitArgs(String args) {
        List<String> parts = new ArrayList<>();
        int start = 0;
        int paren = 0;
        int angle = 0;
        int bracket = 0;
        for (int i = 0; i < args.length(); i++) {
            char c = args.charAt(i);
            if (c == '(') {
                paren++;
            } else if (c == ')') {
                paren--;
            } else if (c == '<') {
                angle++;
            } else if (c == '>') {
                angle--;
            } else if (c == '[') {
                bracket++;
            } else if (c == ']') {
                bracket--;
            } else if (c == ',' && paren == 0 && angle == 0 && bracket == 0) {
                parts.add(args.substring(start, i));
                start = i + 1;
            }
        }
        if (!args.substring(start).trim().isEmpty() || !parts.isEmpty()) {
            parts.add(args.substring(start));
        }
        if (parts.size() == 1 && parts.get(0).trim().isEmpty()) {
            return new ArrayList<>();
        }
        return parts;
    }

    private static String blankNonCode(String source) {
        char[] out = source.toCharArray();
        int i = 0;
        while (i < out.length) {
            if (out[i] == '"' || out[i] == '\'') {
                char quote = out[i];
                out[i] = ' ';
                i++;
                while (i < out.length) {
                    char c = out[i];
                    out[i] = c == '\n' ? '\n' : ' ';
                    i++;
                    if (c == '\\' && i < out.length) {
                        if (out[i] != '\n') {
                            out[i] = ' ';
                        }
                        i++;
                        continue;
                    }
                    if (c == quote) {
                        break;
                    }
                }
            } else if (out[i] == '/' && i + 1 < out.length && out[i + 1] == '/') {
                while (i < out.length && out[i] != '\n') {
                    out[i] = ' ';
                    i++;
                }
            } else if (out[i] == '/' && i + 1 < out.length && out[i + 1] == '*') {
                out[i] = ' ';
                out[i + 1] = ' ';
                i += 2;
                while (i < out.length) {
                    if (out[i] == '*' && i + 1 < out.length && out[i + 1] == '/') {
                        out[i] = ' ';
                        out[i + 1] = ' ';
                        i += 2;
                        break;
                    }
                    if (out[i] != '\n') {
                        out[i] = ' ';
                    }
                    i++;
                }
            } else {
                i++;
            }
        }
        return new String(out);
    }

    private static int previousNonSpace(String code, int index) {
        while (index >= 0 && Character.isWhitespace(code.charAt(index))) {
            index--;
        }
        return index;
    }

    private static int indexOf(String code, char needle, int start) {
        for (int i = Math.max(0, start); i < code.length(); i++) {
            if (code.charAt(i) == needle) {
                return i;
            }
        }
        return -1;
    }

    private static int matchForward(String code, int open, char left, char right) {
        int depth = 0;
        for (int i = open; i < code.length(); i++) {
            if (code.charAt(i) == left) {
                depth++;
            } else if (code.charAt(i) == right && --depth == 0) {
                return i;
            }
        }
        return code.length() - 1;
    }

    private static int matchBackward(String code, int close, char right, char left) {
        int depth = 0;
        for (int i = close; i >= 0; i--) {
            if (code.charAt(i) == right) {
                depth++;
            } else if (code.charAt(i) == left && --depth == 0) {
                return i;
            }
        }
        return 0;
    }

    private static int lineNumber(String source, int index) {
        int line = 1;
        for (int i = 0; i < index && i < source.length(); i++) {
            if (source.charAt(i) == '\n') {
                line++;
            }
        }
        return line;
    }

    private static String lineText(String source, int index) {
        int start = source.lastIndexOf('\n', Math.max(0, index - 1)) + 1;
        int end = source.indexOf('\n', index);
        if (end < 0) {
            end = source.length();
        }
        return source.substring(start, end).trim();
    }

    private static final class Method {
        private final String name;
        private final int bodyStart;
        private final String body;
        private final List<String> parameters = new ArrayList<>();
        private final List<Assignment> assignments = new ArrayList<>();
        private final List<Absorption> absorptions = new ArrayList<>();

        private Method(String name, String body, int bodyStart) {
            this.name = name;
            this.body = body;
            this.bodyStart = bodyStart;
        }
    }

    private static final class Assignment {
        private final String name;
        private final String rhs;

        private Assignment(String name, String rhs) {
            this.name = name;
            this.rhs = rhs;
        }
    }

    private static final class Absorption {
        private final String receiver;
        private final String args;

        private Absorption(String receiver, String args) {
            this.receiver = receiver;
            this.args = args;
        }
    }
}
