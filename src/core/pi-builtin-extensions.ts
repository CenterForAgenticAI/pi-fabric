import type { ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent";

/** The parts of the Pi SDK that build the built-in extensions pi-fabric can reach. */
export interface PiBuiltinExtensionSdk {
  createCodemodeExtension(): ExtensionFactory;
  createToolSearchExtension(): ExtensionFactory;
  createMcpExtension(): ExtensionFactory;
}

export interface PiBuiltinExtensionOptions {
  /** Leave out the built-in MCP extension, as `pi --no-mcp` does. */
  noMcp?: boolean;
}

type BuiltinExtension = Exclude<InlineExtension, ExtensionFactory>;

/**
 * Pi's built-in extensions, as its own CLI loads them.
 *
 * Pi keeps the list in `builtInExtensions`, which Pi 1.7.0 does not export from
 * its package; that list also holds llama.cpp. When the SDK exports the list,
 * pi-fabric loads exactly what `pi` loads. Otherwise it builds the three
 * built-ins the SDK does export, and `/llama` is missing.
 */
export function piBuiltinExtensions(
  sdk: PiBuiltinExtensionSdk,
  options: PiBuiltinExtensionOptions = {},
): BuiltinExtension[] {
  const list = exportedBuiltinExtensions(sdk) ?? [
    { name: "codemode", factory: sdk.createCodemodeExtension(), replaceable: true, builtin: true },
    { name: "tool-search", factory: sdk.createToolSearchExtension(), replaceable: true, builtin: true },
    { name: "mcp", factory: sdk.createMcpExtension(), replaceable: true, builtin: true },
  ];
  return options.noMcp ? list.filter((extension) => extension.name !== "mcp") : list;
}

/** The SDK's exported list, or undefined when it is absent or not the expected shape. */
function exportedBuiltinExtensions(sdk: object): BuiltinExtension[] | undefined {
  const value = (sdk as { builtInExtensions?: unknown }).builtInExtensions;
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const extensions: BuiltinExtension[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") return undefined;
    const { name, factory, replaceable, hidden } = entry as Record<string, unknown>;
    if (typeof name !== "string" || name.length === 0 || typeof factory !== "function") return undefined;
    extensions.push({
      name,
      factory: factory as ExtensionFactory,
      builtin: true,
      ...(replaceable === true ? { replaceable: true } : {}),
      ...(hidden === true ? { hidden: true } : {}),
    });
  }
  return extensions;
}
