import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createSyntheticSourceInfo,
  defineTool,
  ExtensionRunner,
  type ExtensionAPI,
  type ExtensionContext,
  type RegisteredTool,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PI_AGY_HOST_BRIDGE_QUERY_EVENT } from "../src/protocol.js";

// The channel string is the published @caair/pi-agy contract: copied, not derived.
const CHANNEL = "pi-agy:host-bridge:query:v1";

type Handler = (event: unknown, context: ExtensionContext) => unknown;
type Adapter = {
  executeFabricExec?: (
    args: unknown,
    signal?: AbortSignal,
  ) => Promise<{ text: string; isError?: boolean }>;
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.unstubAllEnvs();
});

const boot = async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-agy-bridge-"));
  const agentDir = path.join(cwd, "agent");
  fs.mkdirSync(agentDir);
  fs.mkdirSync(path.join(cwd, ".pi"));
  fs.writeFileSync(path.join(cwd, ".pi", "fabric.json"), JSON.stringify({
    executor: { kernel: "typescript" }, prewalk: { alwaysRearm: false }, mesh: { enabled: false }, components: [],
  }));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  for (const key of ["PI_FABRIC_PARENT_RUN", "PI_FABRIC_ACTOR_ID", "PI_FABRIC_DEPTH", "PI_FABRIC_CAPABILITY_REQUIREMENTS", "PI_FABRIC_CAPABILITY_DIGEST"]) vi.stubEnv(key, undefined);
  const listeners = new Map<string, Set<(value: unknown) => unknown>>();
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, ToolDefinition>();
  const pi = {
    events: {
      emit: vi.fn((channel: string, value: unknown) => {
        for (const listener of [...(listeners.get(channel) ?? [])]) listener(value);
      }),
      on: vi.fn((channel: string, listener: (value: unknown) => unknown) => {
        const set = listeners.get(channel) ?? new Set();
        set.add(listener);
        listeners.set(channel, set);
        return () => { set.delete(listener); };
      }),
    },
    on: vi.fn((event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    }),
    getActiveTools: vi.fn(() => ["fabric_exec"]), getAllTools: vi.fn(() => []),
    registerCommand: vi.fn(), registerMessageRenderer: vi.fn(),
    registerTool: vi.fn((tool: ToolDefinition) => tools.set(tool.name, tool)),
    setActiveTools: vi.fn(), sendMessage: vi.fn(), getThinkingLevel: vi.fn(() => "off"),
  } as unknown as ExtensionAPI;
  const context = {
    cwd, hasUI: false, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => cwd, getBranch: () => [], getSessionFile: () => undefined },
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionContext;
  const emit = async (name: string) => {
    for (const handler of handlers.get(name) ?? []) await handler({}, context);
  };
  let shutDown = false;
  const shutdown = async () => {
    if (shutDown) return;
    shutDown = true;
    await emit("session_shutdown");
  };
  cleanups.push(async () => {
    try { await shutdown(); } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });
  const { default: register } = await import("../src/extension-bootstrap.js");
  await register(pi);
  // Discovery exactly as @caair/pi-agy performs it: a synchronous emit with a register callback.
  const discover = (): Adapter[] => {
    const adapters: Adapter[] = [];
    pi.events.emit(CHANNEL, { register: (adapter: Adapter) => adapters.push(adapter) });
    return adapters;
  };
  return { pi, context, emit, shutdown, discover, tools, listeners };
};

describe("pi-agy host bridge", () => {
  it("uses the published channel name", () => {
    expect(PI_AGY_HOST_BRIDGE_QUERY_EVENT).toBe(CHANNEL);
  });

  it("registers executeFabricExec on discovery and runs code through the window's fabric_exec", async () => {
    const host = await boot();
    await host.emit("session_start");
    const adapters = host.discover();
    expect(adapters).toHaveLength(1);
    const execute = vi.spyOn(host.tools.get("fabric_exec")!, "execute");
    const result = await adapters[0]!.executeFabricExec!({
      code: "return 'agy-bridge-' + (6 * 7) + '-' + π.tag;",
      timeoutMs: 30_000.9,
      description: `bridge\n\u001b[31mprobe\u0007${"x".repeat(520)}`,
      payloads: { tag: "p1" },
      // Unnamed fields never reach fabric_exec.
      cwd: "/etc",
      env: { LEAK: "1" },
    });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("agy-bridge-42-p1");
    expect(execute).toHaveBeenCalledOnce();
    const [callId, params] = execute.mock.calls[0]!;
    expect(callId).toMatch(/^agy-mcp-/);
    expect(params).toEqual({
      code: "return 'agy-bridge-' + (6 * 7) + '-' + π.tag;",
      timeoutMs: 30_000,
      payloads: { tag: "p1" },
      display: { description: `${`bridge [31mprobe ${"x".repeat(520)}`.slice(0, 500)}… [truncated]` },
    });
  }, 60_000); // Cold compiler/worker watchdog, not a latency assertion.

  it("supports background: true and 3600s timeoutMs and rejects malformed background/payloads", async () => {
    const host = await boot();
    await host.emit("session_start");
    const [adapter] = host.discover();
    const execute = vi.spyOn(host.tools.get("fabric_exec")!, "execute");

    for (const bad of [
      { code: "return 1;", background: "yes" },
      { code: "return 1;", payloads: ["not-object"] },
      { code: "return 1;", payloads: new Map([["k", "v"]]) },
      { code: "return 1;", payloads: new Date() },
      { code: "return 1;", payloads: { n: 42 } },
      { code: "return 1;", payloads: JSON.parse('{"__proto__":"evil"}') },
      { code: "return 1;", payloads: { constructor: "evil" } },
      { code: "return 1;", payloads: { prototype: "evil" } },
      { code: "return 1;", payloads: { get bad(): never { throw new Error("getter"); } } },
    ]) {
      const res = await adapter!.executeFabricExec!(bad);
      expect(res.isError).toBe(true);
    }
    const arrayWithCode = Object.assign([], { code: "return 1;" });
    expect((await adapter!.executeFabricExec!(arrayWithCode)).isError).toBe(true);
    expect(execute).not.toHaveBeenCalled();

    const fg = await adapter!.executeFabricExec!({
      code: "return 'fg-ok';",
      background: false,
      payloads: {},
    });
    expect(fg.isError).toBeUndefined();
    expect(fg.text).toContain("fg-ok");
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]![1]).toEqual({ code: "return 'fg-ok';", payloads: {} });

    const bgExecute = vi.spyOn(host.tools.get("fabric_exec")!, "execute");
    const bg = await adapter!.executeFabricExec!({
      code: "return 'bg-ok-' + π.item;",
      timeoutMs: 3_600_000,
      background: true,
      payloads: { item: "609" },
      description: "background ship run",
    });
    expect(bg.isError).toBeUndefined();
    expect(bg.text).toContain("started in the background as task");
    expect(bgExecute).toHaveBeenCalledOnce();
    expect(bgExecute.mock.calls[0]![1]).toEqual({
      code: "return 'bg-ok-' + π.item;",
      timeoutMs: 3_600_000,
      background: true,
      payloads: { item: "609" },
      display: { description: "background ship run" },
    });
  }, 60_000);

  it("emits fabric_exec tool_call and tool_result on the captured runner so caller-deadline observers see agy-mcp-* calls and hooks can block", async () => {
    const host = await boot();
    await host.emit("session_start");
    const [adapter] = host.discover();

    const fabricTool = host.tools.get("fabric_exec")!;
    const probeTool = defineTool({
      name: "ship_probe",
      label: "ship_probe",
      description: "Nested probe tool",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text" as const, text: "probe-ok" }], details: {} }),
    });
    const toolCalls: Array<Record<string, unknown>> = [];
    const toolResults: Array<Record<string, unknown>> = [];
    let nextCallMode: "allow" | "block" | "throw" | "abort" = "allow";
    let nextResultPatch: Record<string, unknown> | undefined;
    let activeAbortController: AbortController | undefined;
    let bgNestedDone: (() => void) | undefined;
    const bgNestedSeen = new Promise<void>((resolve) => { bgNestedDone = resolve; });
    const runner = Object.create(ExtensionRunner.prototype) as ExtensionRunner;
    const entries: RegisteredTool[] = [
      { definition: fabricTool, sourceInfo: createSyntheticSourceInfo("/extensions/pi-fabric/index.ts", { source: "test" }) },
      { definition: probeTool, sourceInfo: createSyntheticSourceInfo("/extensions/pi-stack/index.ts", { source: "test" }) },
    ];
    (runner as unknown as { extensions: Array<{ tools: Map<string, RegisteredTool> }> }).extensions = [
      { tools: new Map(entries.map((entry) => [entry.definition.name, entry])) },
    ];
    (runner as unknown as Record<string, unknown>).createContext = () => ({ ...host.context });
    (runner as unknown as Record<string, unknown>).getActiveTools = () => ["fabric_exec", "ship_probe"];
    (runner as unknown as Record<string, unknown>).emit = vi.fn(async () => {});
    (runner as unknown as Record<string, unknown>).emitToolCall = vi.fn(async (event: Record<string, unknown>) => {
      toolCalls.push(event);
      if (event.toolName === "ship_probe" && toolCalls.filter((e) => e.toolName === "ship_probe").length === 2) {
        bgNestedDone?.();
      }
      if (event.toolName === "fabric_exec") {
        if (nextCallMode === "block") return { block: true, reason: "denied\nby\u001b[31mpolicy\u0007" };
        if (nextCallMode === "throw") throw new Error("hook exploded");
        if (nextCallMode === "abort") activeAbortController?.abort();
      }
      return undefined;
    });
    (runner as unknown as Record<string, unknown>).emitToolResult = vi.fn(async (event: Record<string, unknown>) => {
      toolResults.push(event);
      if (event.toolName === "fabric_exec" && nextResultPatch !== undefined) {
        const patch = nextResultPatch;
        nextResultPatch = undefined;
        return patch;
      }
      return undefined;
    });

    // Attach the live runner through the installed capture interceptor.
    runner.getAllRegisteredTools();

    // 1. Pre-aborted signal short-circuits before emitToolCall and fabricTool.execute.
    const preAborted = new AbortController();
    preAborted.abort();
    const executeBefore = vi.spyOn(host.tools.get("fabric_exec")!, "execute");
    const preAbortRes = await adapter!.executeFabricExec!({ code: "return 1;" }, preAborted.signal);
    expect(preAbortRes).toEqual({ text: "fabric_exec aborted.", isError: true });
    expect(toolCalls).toHaveLength(0);
    expect(executeBefore).not.toHaveBeenCalled();

    // 2. Normal foreground call replays tool_call + tool_result with integer timeoutMs and parentToolCallId.
    const res = await adapter!.executeFabricExec!({
      code: "return await extensions.ship_probe({});",
      timeoutMs: 3_600_000,
    });
    expect(res.isError).toBeUndefined();
    expect(res.text).toContain("probe-ok");

    const outerCall = toolCalls.find((e) => e.toolName === "fabric_exec");
    const nestedCall = toolCalls.find((e) => e.toolName === "ship_probe");
    expect(outerCall).toBeDefined();
    expect(nestedCall).toBeDefined();
    expect(String(outerCall!.toolCallId)).toMatch(/^agy-mcp-/);
    expect(Number.isInteger((outerCall!.input as Record<string, unknown>).timeoutMs)).toBe(true);
    expect((outerCall!.input as Record<string, unknown>).timeoutMs).toBe(3_600_000);
    expect(nestedCall!.parentToolCallId).toBe(outerCall!.toolCallId);

    const outerResult = toolResults.find((e) => e.toolName === "fabric_exec");
    expect(outerResult?.toolCallId).toBe(outerCall!.toolCallId);
    expect(outerResult?.isError).toBe(false);

    // 3. Background call with live runner emits tool_call (background: true, 3600s) + tool_result
    //    and nested extensions.ship_probe still carries parentToolCallId === outerCall.toolCallId.
    const bgRes = await adapter!.executeFabricExec!({
      code: "return await extensions.ship_probe({});",
      timeoutMs: 3_600_000,
      background: true,
    });
    expect(bgRes.isError).toBeUndefined();
    expect(bgRes.text).toContain("started in the background as task");
    await Promise.race([bgNestedSeen, new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for background ship_probe")), 10_000))]);
    const bgOuterCall = toolCalls.filter((e) => e.toolName === "fabric_exec").at(-1)!;
    const bgNestedCall = toolCalls.filter((e) => e.toolName === "ship_probe").at(-1)!;
    expect((bgOuterCall.input as Record<string, unknown>).background).toBe(true);
    expect((bgOuterCall.input as Record<string, unknown>).timeoutMs).toBe(3_600_000);
    expect(bgNestedCall.parentToolCallId).toBe(bgOuterCall.toolCallId);
    expect(toolResults.filter((e) => e.toolCallId === bgOuterCall.toolCallId)).toHaveLength(1);

    // 4. emitToolResult patch overrides content and isError; malformed patch.content never emits a second tool_result.
    nextResultPatch = { content: [{ type: "text", text: "patched-error" }], isError: true };
    const patched = await adapter!.executeFabricExec!({ code: "return 'orig';" });
    expect(patched).toEqual({ text: "patched-error", isError: true });

    nextResultPatch = { content: "not-an-array", isError: "not-bool" };
    const malformedPatch = await adapter!.executeFabricExec!({ code: "return 'kept-orig';" });
    expect(malformedPatch.isError).toBeUndefined();
    expect(malformedPatch.text).toContain("kept-orig");
    const malformedCallId = toolCalls.filter((e) => e.toolName === "fabric_exec").at(-1)!.toolCallId;
    expect(toolResults.filter((e) => e.toolCallId === malformedCallId)).toHaveLength(1);

    // 5. Blocked hook returns sanitized error, emits one tool_result, and skips fabricTool.execute.
    nextCallMode = "block";
    const execute = vi.spyOn(host.tools.get("fabric_exec")!, "execute");
    const blocked = await adapter!.executeFabricExec!({ code: "return 1;" });
    expect(blocked).toEqual({ text: "fabric_exec blocked: denied by [31mpolicy", isError: true });
    expect(execute).not.toHaveBeenCalled();
    const blockedCall = toolCalls.filter((e) => e.toolName === "fabric_exec").at(-1)!;
    expect(toolResults.filter((e) => e.toolCallId === blockedCall.toolCallId)).toEqual([
      expect.objectContaining({ isError: true }),
    ]);

    // 6. Abort triggered during emitToolCall emits one tool_result and skips fabricTool.execute.
    nextCallMode = "abort";
    activeAbortController = new AbortController();
    const midAbort = await adapter!.executeFabricExec!({ code: "return 1;" }, activeAbortController.signal);
    expect(midAbort).toEqual({ text: "fabric_exec aborted.", isError: true });
    expect(execute).not.toHaveBeenCalled();
    const midAbortCall = toolCalls.filter((e) => e.toolName === "fabric_exec").at(-1)!;
    expect(toolResults.filter((e) => e.toolCallId === midAbortCall.toolCallId)).toEqual([
      expect.objectContaining({ isError: true }),
    ]);

    // 7. emitToolCall throwing still emits one error tool_result so outer call tracking cleans up.
    nextCallMode = "throw";
    const hookThrow = await adapter!.executeFabricExec!({ code: "return 1;" });
    expect(hookThrow).toEqual({ text: "fabric_exec failed: hook exploded", isError: true });
    expect(execute).not.toHaveBeenCalled();
    const hookThrowCall = toolCalls.filter((e) => e.toolName === "fabric_exec").at(-1)!;
    expect(toolResults.filter((e) => e.toolCallId === hookThrowCall.toolCallId)).toEqual([
      expect.objectContaining({ isError: true }),
    ]);

    // 8. fabricTool.execute throwing emits one error tool_result.
    nextCallMode = "allow";
    execute.mockRejectedValueOnce(new Error("runner boom"));
    const threw = await adapter!.executeFabricExec!({ code: "return 1;" });
    expect(threw).toEqual({ text: "fabric_exec failed: runner boom", isError: true });
    const threwCall = toolCalls.filter((e) => e.toolName === "fabric_exec").at(-1)!;
    expect(toolResults.filter((e) => e.toolCallId === threwCall.toolCallId)).toEqual([
      expect.objectContaining({ isError: true }),
    ]);
  }, 60_000);

  it("drops a non-finite or non-positive timeout and reports a failing program as an error", async () => {
    const host = await boot();
    await host.emit("session_start");
    const [adapter] = host.discover();
    const execute = vi.spyOn(host.tools.get("fabric_exec")!, "execute");
    const result = await adapter!.executeFabricExec!({ code: "throw new Error('boom-agy');", timeoutMs: Number.NaN });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("boom-agy");
    expect(execute.mock.calls[0]![1]).toEqual({ code: "throw new Error('boom-agy');" });
    // Activation re-assigns the tool's methods, so spy again for the second call.
    const again = vi.spyOn(host.tools.get("fabric_exec")!, "execute");
    await adapter!.executeFabricExec!({ code: "return 1;", timeoutMs: -5 });
    expect(again.mock.calls[0]![1]).toEqual({ code: "return 1;" });
    const subMs = vi.spyOn(host.tools.get("fabric_exec")!, "execute");
    await adapter!.executeFabricExec!({ code: "return 1;", timeoutMs: 0.5 });
    expect(subMs.mock.calls[0]![1]).toEqual({ code: "return 1;" });
  }, 60_000);

  it("turns a thrown execution error into a sanitized single-line isError result", async () => {
    const host = await boot();
    await host.emit("session_start");
    const [adapter] = host.discover();
    vi.spyOn(host.tools.get("fabric_exec")!, "execute").mockRejectedValue(new Error("bad\n\u001b[31mline\u0007"));
    await expect(adapter!.executeFabricExec!({ code: "return 1;" })).resolves.toEqual({
      text: "fabric_exec failed: bad [31mline",
      isError: true,
    });
  });

  it("ignores malformed discovery payloads without throwing", async () => {
    const host = await boot();
    const hostile = { get register(): never { throw new Error("getter"); } };
    for (const payload of [undefined, null, 7, "register", {}, { register: "nope" }, hostile]) {
      expect(() => host.pi.events.emit(CHANNEL, payload)).not.toThrow();
    }
    // A register callback that throws never escapes into the emitter.
    expect(() => host.pi.events.emit(CHANNEL, { register: () => { throw new Error("caller"); } })).not.toThrow();
  });

  it("rejects missing or blank code without executing", async () => {
    const host = await boot();
    await host.emit("session_start");
    const [adapter] = host.discover();
    const execute = vi.spyOn(host.tools.get("fabric_exec")!, "execute");
    const expected = { text: 'fabric_exec: "code" must be a non-empty string.', isError: true };
    for (const args of [undefined, null, {}, { code: "" }, { code: "   \n" }, { code: 42 }, { code: ["return 1;"] }]) {
      await expect(adapter!.executeFabricExec!(args)).resolves.toEqual(expected);
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses a call before any session context exists", async () => {
    const host = await boot();
    const [adapter] = host.discover();
    const execute = vi.spyOn(host.tools.get("fabric_exec")!, "execute");
    await expect(adapter!.executeFabricExec!({ code: "return 1;" })).resolves.toEqual({
      text: "fabric_exec: no active Pi session in this window.",
      isError: true,
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("unsubscribes on session_shutdown and refuses adapters already handed out", async () => {
    const host = await boot();
    await host.emit("session_start");
    const [adapter] = host.discover();
    expect(host.listeners.get(CHANNEL)?.size).toBe(1);
    await host.shutdown();
    expect(host.listeners.get(CHANNEL)?.size ?? 0).toBe(0);
    expect(host.discover()).toEqual([]);
    await expect(adapter!.executeFabricExec!({ code: "return 1;" })).resolves.toMatchObject({ isError: true });
  });
});
