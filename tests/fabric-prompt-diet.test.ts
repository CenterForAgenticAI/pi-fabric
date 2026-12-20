import {
  createSyntheticSourceInfo,
  defineTool,
  type ExtensionContext,
  type ExtensionRunner,
  type ToolLoadout,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { CapturedToolCatalog } from "../src/capture/catalog.js";
import { builtinModelGuidance } from "../src/components/builtin-guidance.js";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";
import { ActionRegistry } from "../src/core/action-registry.js";
import { JEV_ACTION_DESCRIPTORS } from "../src/providers/jev-provider.js";
import { extensionToolRosterGuidance, fabricExecutionKernelGuidance } from "../src/core/system-guidance.js";
import { fabricToolLoadout } from "../src/core/tool-ownership.js";
import { FabricExecutionService } from "../src/execution-service.js";
import { CapturedToolsProvider } from "../src/providers/captured-tools-provider.js";
import { PiNativeMcpTools } from "../src/providers/pi-native-mcp.js";
import { PiToolsProvider } from "../src/providers/pi-tools-provider.js";

const registryContext = {
  cwd: process.cwd(),
  signal: new AbortController().signal,
  parentToolCallId: "parent",
  nestedToolCallId: "describe",
  extensionContext: { cwd: process.cwd() } as ExtensionContext,
  update: vi.fn(),
  approve: vi.fn(async () => {}),
  audits: [],
  maxResultChars: 100_000,
};

const runnerWith = (activeTools: string[]): ExtensionRunner =>
  ({
    createContext: () => ({ cwd: process.cwd() }),
    getActiveTools: () => activeTools,
    emit: vi.fn(async () => {}),
    emitToolCall: vi.fn(async () => undefined),
    emitToolResult: vi.fn(async () => undefined),
  }) as unknown as ExtensionRunner;

describe("fabric prompt diet", () => {
  it("does not inline hidden-tool promptGuidelines onto fabric_exec.description", () => {
    const tools = [
      { name: "fabric_exec", description: "Base Fabric description" },
      { name: "read", description: "Read file" },
      { name: "mcp_huge", description: "Huge MCP tool" },
    ];
    const largeGuideline = "Usage note: " + "x".repeat(4_000);
    const loadout = {
      registered: tools,
      declared: tools,
      callable: tools.slice(1),
      getPromptGuidelines: () => [largeGuideline],
    } as unknown as ToolLoadout;

    const changes = fabricToolLoadout(loadout, true);
    expect(changes?.hiddenDeclarations).toEqual(["read", "mcp_huge"]);
    expect(changes?.descriptions).toBeUndefined();
  });

  it("separates discovery and reference skills from manual workflows across kernels", () => {
    for (const [kernel, profile, lookup] of [
      ["typescript", "additive", "tools.describe({ref})"],
      ["typescript", "native", "fabric.tools.describe({ref})"],
      ["python", "additive", "tools.describe(ref=ref)"],
    ] as const) {
      const guidance = fabricExecutionKernelGuidance(true, kernel, "monty", profile);
      expect(guidance).toContain(lookup);
      expect(guidance).toContain("promptGuidelines");
      expect(guidance).toContain("fabric-exec");
      expect(guidance).toContain("user-invoked only");
    }
    for (const name of ["run", "spawn", "evaluate"]) {
      expect(JEV_ACTION_DESCRIPTORS.find(d => d.name === name)?.description).toContain("/skill:fabric-jev (user-invoked only)");
    }
    expect(JEV_ACTION_DESCRIPTORS.find(d => d.name === "evaluate")?.description).toContain("consumes API credits");
  });

  it("omits the static Jev lecture from builtinModelGuidance", () => {
    expect(builtinModelGuidance({ jev: DEFAULT_FABRIC_CONFIG.jev, schema: DEFAULT_FABRIC_CONFIG.schema })).toEqual([]);
  });

  it("points extensionToolRosterGuidance at tools.describe alongside tools.list", () => {
    const roster = extensionToolRosterGuidance(
      [{ name: "demo_tool", sourceInfo: { source: "pi-demo" } }],
      new Set(["read"]),
    );
    expect(roster).toContain("tools.list");
    expect(roster).toContain("tools.describe");
  });

  it("serves promptGuidelines on demand via tools.describe while keeping tools.list lean", async () => {
    const codemodeRule = "`widget_op` in a codemode script returns structured JSON.";
    const regularRule = "Always pass id before mutating.";
    const widgetTool = defineTool({
      name: "widget_op",
      label: "Widget",
      description: "Operate on a widget",
      promptGuidelines: [codemodeRule, regularRule],
      parameters: Type.Object({ id: Type.String() }),
      async execute() {
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    });
    const plainTool = defineTool({
      name: "plain_op",
      label: "Plain",
      description: "No extra rules",
      promptGuidelines: ["   ", ""],
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    });
    const catalog = new CapturedToolCatalog();
    catalog.replace(
      [
        {
          definition: widgetTool,
          sourceInfo: createSyntheticSourceInfo("/ext/pi-widget/index.ts", { source: "pi-widget" }),
        },
        {
          definition: plainTool,
          sourceInfo: createSyntheticSourceInfo("/ext/pi-widget/index.ts", { source: "pi-widget" }),
        },
      ],
      runnerWith(["widget_op", "plain_op"]),
      DEFAULT_FABRIC_CONFIG.capture,
      "/ext/pi-fabric/index.ts",
    );
    const provider = new CapturedToolsProvider(catalog);

    // Discovery list stays lean (no promptGuidelines)
    const listed = await provider.list({}, registryContext);
    expect(listed.find((d) => d.name === "widget_op")?.promptGuidelines).toBeUndefined();

    // Provider describe includes normalized promptGuidelines
    expect((await provider.describe("widget_op", registryContext))?.promptGuidelines).toEqual([
      codemodeRule,
      regularRule,
    ]);
    expect((await provider.describe("plain_op", registryContext))?.promptGuidelines).toBeUndefined();

    // ActionRegistry resolves promptGuidelines for both qualified and bare refs
    const registry = new ActionRegistry();
    registry.register(provider);
    expect((await registry.describe("extensions.widget_op", registryContext)).promptGuidelines).toEqual([
      codemodeRule,
      regularRule,
    ]);
    expect((await registry.describe("widget_op", registryContext)).promptGuidelines).toEqual([
      codemodeRule,
      regularRule,
    ]);

    // Execution service labels codemode-script guidelines in additive mode, preserves in native mode
    const additiveConfig = structuredClone(DEFAULT_FABRIC_CONFIG);
    additiveConfig.fullCodeMode = true;
    const additiveService = new FabricExecutionService(registry, additiveConfig);
    const additiveExec = await additiveService.execute({
      code: 'return await tools.describe({ ref: "extensions.widget_op" });',
      parentToolCallId: "describe-additive",
      signal: undefined,
      context: { cwd: process.cwd(), hasUI: false } as ExtensionContext,
      onPartial() {},
    });
    expect(additiveExec.success, additiveExec.error ?? JSON.stringify(additiveExec.typeErrors)).toBe(true);
    expect((additiveExec.value as { promptGuidelines?: string[] }).promptGuidelines).toEqual([
      `nativeTools only: ${codemodeRule}`,
      regularRule,
    ]);

    const nativeConfig = structuredClone(DEFAULT_FABRIC_CONFIG);
    nativeConfig.fullCodeMode = true;
    nativeConfig.executor.codemodeProfile = "native";
    const nativeService = new FabricExecutionService(registry, nativeConfig);
    const nativeExec = await nativeService.execute({
      code: 'return await fabric.tools.describe({ ref: "extensions.widget_op" });',
      parentToolCallId: "describe-native",
      signal: undefined,
      context: { cwd: process.cwd(), hasUI: false } as ExtensionContext,
      onPartial() {},
    });
    expect(nativeExec.success, nativeExec.error ?? JSON.stringify(nativeExec.typeErrors)).toBe(true);
    expect((nativeExec.value as { promptGuidelines?: string[] }).promptGuidelines).toEqual([
      codemodeRule,
      regularRule,
    ]);
  });

  it("serves promptGuidelines on PiToolsProvider.describe and PiNativeMcpTools.describe without bloating list()", async () => {
    const readTool = defineTool({
      name: "read",
      label: "Read",
      description: "Read override",
      promptGuidelines: ["Use offset and limit for large files."],
      parameters: Type.Object({ path: Type.String() }),
      async execute() {
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    });
    const piCatalog = new CapturedToolCatalog();
    piCatalog.replace(
      [
        {
          definition: readTool,
          sourceInfo: createSyntheticSourceInfo("/ext/pi-read/index.ts", { source: "pi-read" }),
        },
      ],
      runnerWith(["read"]),
      DEFAULT_FABRIC_CONFIG.capture,
      "/ext/pi-fabric/index.ts",
    );
    const piProvider = new PiToolsProvider(process.cwd(), piCatalog, new CapturedToolsProvider(piCatalog));
    const listedPi = await piProvider.list({}, registryContext);
    expect(listedPi.find((d) => d.name === "read")?.promptGuidelines).toBeUndefined();
    expect((await piProvider.describe("read", registryContext))?.promptGuidelines).toEqual([
      "Use offset and limit for large files.",
    ]);

    const mcpCatalog = new CapturedToolCatalog();
    const mcpDef = {
      ...defineTool({
        name: "mcp__docs__search",
        label: "docs/search",
        description: "Search docs",
        promptGuidelines: ["Prefer narrow queries first."],
        parameters: Type.Object({ query: Type.String() }),
        async execute() {
          return { content: [{ type: "text", text: "ok" }], details: {} };
        },
      }),
      namespace: { name: "mcp__docs" },
    };
    mcpCatalog.replace(
      [
        {
          definition: mcpDef,
          sourceInfo: createSyntheticSourceInfo("builtin:mcp", { source: "builtin" }),
        },
      ],
      runnerWith(["mcp__docs__search"]),
      DEFAULT_FABRIC_CONFIG.capture,
      "/ext/pi-fabric/index.ts",
    );
    const mcpTools = new PiNativeMcpTools(mcpCatalog, ["docs"], 5_000);
    const listedMcp = mcpTools.list();
    expect(listedMcp[0]?.promptGuidelines).toBeUndefined();
    expect(mcpTools.describe("docs", "search").promptGuidelines).toEqual([
      "Prefer narrow queries first.",
    ]);
  });
});
