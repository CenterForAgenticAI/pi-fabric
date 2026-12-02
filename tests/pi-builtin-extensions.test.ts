import { describe, expect, it } from "vitest";
import * as PiSdk from "@earendil-works/pi-coding-agent";
import { piBuiltinExtensions, type PiBuiltinExtensionSdk } from "../src/core/pi-builtin-extensions.js";

const codemode = () => {};
const toolSearch = () => {};
const mcp = () => {};
const llama = () => {};

function sdk(extra: Record<string, unknown> = {}): PiBuiltinExtensionSdk {
  return {
    createCodemodeExtension: () => codemode,
    createToolSearchExtension: () => toolSearch,
    createMcpExtension: () => mcp,
    ...extra,
  } as PiBuiltinExtensionSdk;
}

const exportedList = [
  { name: "llama.cpp", factory: llama, builtin: true },
  { name: "codemode", factory: codemode, replaceable: true, builtin: true },
  { name: "tool-search", factory: toolSearch, replaceable: true, builtin: true },
  { name: "mcp", factory: mcp, replaceable: true, builtin: true },
];

describe("piBuiltinExtensions", () => {
  it("loads Pi's exported list, llama.cpp included, with its own factories", () => {
    const result = piBuiltinExtensions(sdk({ builtInExtensions: exportedList }));
    expect(result.map((extension) => extension.name)).toEqual(["llama.cpp", "codemode", "tool-search", "mcp"]);
    expect(result[0]).toEqual({ name: "llama.cpp", factory: llama, builtin: true });
    expect(result[1]).toEqual({ name: "codemode", factory: codemode, replaceable: true, builtin: true });
  });

  it("drops mcp from the exported list under --no-mcp and keeps llama.cpp", () => {
    const result = piBuiltinExtensions(sdk({ builtInExtensions: exportedList }), { noMcp: true });
    expect(result.map((extension) => extension.name)).toEqual(["llama.cpp", "codemode", "tool-search"]);
  });

  it("falls back to the three SDK-built extensions when the list is not exported", () => {
    const result = piBuiltinExtensions(sdk());
    expect(result).toEqual([
      { name: "codemode", factory: codemode, replaceable: true, builtin: true },
      { name: "tool-search", factory: toolSearch, replaceable: true, builtin: true },
      { name: "mcp", factory: mcp, replaceable: true, builtin: true },
    ]);
    expect(piBuiltinExtensions(sdk(), { noMcp: true }).map((extension) => extension.name)).toEqual(["codemode", "tool-search"]);
  });

  it("ignores an exported list that is not the expected shape", () => {
    for (const builtInExtensions of [[], "llama", [{ name: "llama.cpp" }], [{ name: "", factory: llama }], [null]]) {
      expect(piBuiltinExtensions(sdk({ builtInExtensions })).map((extension) => extension.name))
        .toEqual(["codemode", "tool-search", "mcp"]);
    }
  });

  it("matches the installed Pi SDK", () => {
    const names = piBuiltinExtensions(PiSdk).map((extension) => extension.name);
    if ("builtInExtensions" in PiSdk) expect(names).toContain("llama.cpp");
    else expect(names).toEqual(["codemode", "tool-search", "mcp"]);
  });
});
