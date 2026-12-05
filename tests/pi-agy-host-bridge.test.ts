import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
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
  return { pi, emit, shutdown, discover, tools, listeners };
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
      code: "return 'agy-bridge-' + (6 * 7);",
      timeoutMs: 30_000,
      description: "bridge probe",
      // Unnamed fields never reach fabric_exec.
      background: true,
      payloads: { injected: "x" },
    });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("agy-bridge-42");
    expect(execute).toHaveBeenCalledOnce();
    const [callId, params] = execute.mock.calls[0]!;
    expect(callId).toMatch(/^agy-mcp-/);
    expect(params).toEqual({
      code: "return 'agy-bridge-' + (6 * 7);",
      timeoutMs: 30_000,
      display: { description: "bridge probe" },
    });
  }, 60_000); // Cold compiler/worker watchdog, not a latency assertion.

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
