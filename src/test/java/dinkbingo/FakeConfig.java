package dinkbingo;

import net.runelite.client.config.ConfigManager;

import java.util.Map;
import java.util.TreeMap;
import java.util.stream.Collectors;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** RuneLite's saved settings, reduced to a map that outlives the objects using it. */
final class FakeConfig {

    final Map<String, String> saved = new TreeMap<>();
    final ConfigManager manager = mock(ConfigManager.class);

    FakeConfig() {
        String group = BingoConfig.GROUP;
        when(manager.getConfigurationKeys(anyString())).thenAnswer(call -> saved.keySet().stream()
            .map(key -> group + "." + key)
            .filter(key -> key.startsWith(call.getArgument(0)))
            .collect(Collectors.toList()));
        when(manager.getConfiguration(eq(group), anyString()))
            .thenAnswer(call -> saved.get(call.<String>getArgument(1)));
        doAnswer(call -> saved.put(call.getArgument(1), call.getArgument(2)))
            .when(manager).setConfiguration(eq(group), anyString(), any(String.class));
        doAnswer(call -> saved.remove(call.<String>getArgument(1)))
            .when(manager).unsetConfiguration(eq(group), anyString());
    }
}
