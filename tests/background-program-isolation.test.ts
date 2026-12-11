import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import piFabric from "../src/index.js";
import { createFabricExtension } from "../src/extension.js";

// caair/pi/pi-stack#887: while one program is parked inside a long call, quick
// calls from other fabric_exec programs in the same session must still return.
// This runs the real Pi 1.8 AgentSession and the real Fabric extension. Pi
// serializes every sequential nested tool call of a session behind ONE queue
// (NestedToolCallRunner), so a long sequential call used to starve the
// sequential calls of unrelated programs, such as a hashline `read`.
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const workerPath = path.resolve("dist/worker.js");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

const PARALLEL_BUDGET_MS = 5_000;
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

const startSession = async (extension: (pi: ExtensionAPI) => unknown, fabricConfig: Record<string, unknown> = {}) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-bg-isolation-"));
  cleanups.push(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const agentDir = path.join(cwd, "agent");
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(cwd, "a.txt"), "file-body\n");
  fs.writeFileSync(path.join(agentDir, "fabric.json"), JSON.stringify({
    fullCodeMode: true, mesh: { enabled: false }, mcp: { enabled: false }, memory: { enabled: false },
    residency: { enabled: false }, prewalk: { enabled: false, alwaysRearm: false }, ...fabricConfig,
  }));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("PI_FABRIC_PROJECT_ROOT", cwd);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  cleanups.push(() => release());
  const programs: string[] = [];
  const settingsManager = SettingsManager.inMemory({ defaultProjectTrust: "never", compaction: { enabled: false }, retry: { enabled: false } });
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true,
    agentsFilesOverride: () => ({ agentsFiles: [] }),
    extensionFactories: [extension as never, (pi: ExtensionAPI) => {
      // As pi-hashline-edit-pro does, replace the core read with a sequential tool.
      pi.registerTool({
        name: "read", label: "read", description: "sequential read override", executionMode: "sequential",
        parameters: Type.Object({ path: Type.String() }),
        async execute(_id, args: { path: string }) { return text(fs.readFileSync(path.join(cwd, args.path), "utf8")); },
      });
      pi.registerTool({ name: "hold_seq", label: "hold", description: "A sequential tool that waits for a long time", executionMode: "sequential", parameters: Type.Object({}), async execute() { await gate; return text("held-done"); } });
      pi.registerTool({ name: "quick_seq", label: "quick", description: "quick sequential tool", executionMode: "sequential", parameters: Type.Object({}), async execute() { return text("quick-seq-done"); } });
      pi.registerTool({ name: "quick_tool", label: "quick", description: "quick tool", parameters: Type.Object({}), async execute() { return text("quick-tool-done"); } });
      pi.registerProvider("offline-isolation", {
        api: "offline-isolation", apiKey: "offline", baseUrl: "http://invalid.local",
        models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 2048 }],
        streamSimple(model, context) {
          const code = context.messages.at(-1)!.role === "user" ? programs.shift() : undefined;
          const message: AssistantMessage = {
            role: "assistant",
            content: code === undefined ? [{ type: "text", text: "done" }] : [{ type: "toolCall", id: `call-${Math.random().toString(36).slice(2)}`, name: "fabric_exec", arguments: JSON.parse(code) }],
            api: model.api, provider: model.provider, model: model.id, usage, timestamp: Date.now(),
            stopReason: code === undefined ? "stop" : "toolUse",
          };
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "start", partial: message });
          stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
          stream.end();
          return stream;
        },
      });
    }],
  });
  await loader.reload();
  expect(loader.getExtensions().errors).toEqual([]);
  const modelRuntime = await ModelRuntime.create({ authPath: path.join(cwd, "auth.json"), modelsPath: null, modelsStorePath: path.join(cwd, "models.json"), refreshOnCreate: false });
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, modelRuntime, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd) });
  cleanups.push(() => session.dispose());
  await session.bindExtensions({});
  await session.setModel(modelRuntime.getModel("offline-isolation", "fixture")!);
  const run = async (code: string, args: Record<string, unknown> = {}): Promise<{ text: string; ms: number }> => {
    programs.push(JSON.stringify({ code, ...args }));
    const started = Date.now();
    const outcome = await Promise.race([
      session.prompt("run the program").then(() => "settled" as const),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), PARALLEL_BUDGET_MS).unref()),
    ]);
    const ms = Date.now() - started;
    if (outcome === "hung") return { text: `HUNG after ${ms} ms: ${code}`, ms };
    const result = [...session.messages].reverse().find((message) => message.role === "toolResult");
    return { text: JSON.stringify(result), ms };
  };
  return { session, run, release };
};

// The three calls the incident lost ten minutes each to.
const PARALLEL_CALLS = {
  "pi.read": { code: 'return await pi.read("a.txt");', expect: "file-body" },
  "an extension tool": { code: "return await extensions.quick_tool({});", expect: "quick-tool-done" },
  "a captured sequential tool": { code: "return await extensions.quick_seq({});", expect: "quick-seq-done" },
} as const;

const expectParallelCallsReturn = async (run: Awaited<ReturnType<typeof startSession>>["run"]) => {
  for (const [label, call] of Object.entries(PARALLEL_CALLS)) {
    const result = await run(call.code, { timeoutMs: 60_000 });
    expect(result.text, label).toContain(call.expect);
    expect(result.ms, label).toBeLessThan(PARALLEL_BUDGET_MS);
  }
};

describe("a background program parked in a long call", () => {
  it("leaves pi.read, an extension tool and a sequential tool of other programs responsive", async () => {
    const { run } = await startSession(piFabric as never);
    const started = await run("return await extensions.hold_seq({});", { background: true, timeoutMs: 60_000 });
    expect(started.text).toContain("background");
    await expectParallelCallsReturn(run);
  }, 60_000);

  it.skipIf(!fs.existsSync(workerPath))("also holds while the same program awaits a running child agent", async () => {
    vi.stubEnv("PI_FABRIC_PI_BINARY", path.resolve("tests/fixtures/fake-pi.mjs"));
    vi.stubEnv("FAKE_PI_BEHAVIOR", "hang");
    const extension = createFabricExtension(pathToFileURL(path.resolve("dist/index.js")).href);
    const { run } = await startSession(extension as never, { agents: { runner: "pi", timeoutMs: 120_000 } });
    const started = await run(
      'const child = agents.run({ task: "stay running", tools: [], thinking: "off" }); const held = extensions.hold_seq({}); return await Promise.all([child, held]);',
      { background: true, timeoutMs: 60_000 },
    );
    expect(started.text).toContain("background");
    // The child is genuinely running, so the program is parked on a live agent.
    await vi.waitFor(async () => {
      const listed = await run("return JSON.stringify(await agents.list());", { timeoutMs: 60_000 });
      expect(listed.text).toContain("running");
    }, { timeout: 15_000, interval: 250 });
    await expectParallelCallsReturn(run);
  }, 60_000);
});
