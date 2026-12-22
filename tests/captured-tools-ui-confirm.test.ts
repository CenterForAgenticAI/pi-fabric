import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import piFabric from "../src/index.js";

// caair/pi/pi-stack#570: a captured extension tool invoking ctx.ui.confirm inside
// fabric_exec (foreground or background) must reach the live session UI handler
// and return promptly on answer or abort instead of hanging.
const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

const makeUi = (confirmImpl: ExtensionUIContext["confirm"]): ExtensionUIContext =>
  ({
    select: async () => undefined,
    confirm: confirmImpl,
    input: async () => undefined,
    editor: async () => undefined,
    notify: () => {},
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    custom: async () => undefined as never,
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    setEditorComponent: () => {},
    theme: {} as never,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
  }) as unknown as ExtensionUIContext;

const startSession = async (confirmImpl: ExtensionUIContext["confirm"]) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-ui-confirm-"));
  cleanups.push(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const agentDir = path.join(cwd, "agent");
  fs.mkdirSync(agentDir);
  fs.writeFileSync(
    path.join(agentDir, "fabric.json"),
    JSON.stringify({
      fullCodeMode: true,
      mesh: { enabled: false },
      mcp: { enabled: false },
      memory: { enabled: false },
      residency: { enabled: false },
      prewalk: { enabled: false, alwaysRearm: false },
    }),
  );
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("PI_FABRIC_PROJECT_ROOT", cwd);

  const programs: string[] = [];
  const confirmCalls: Array<{ title: string; message: string; hasSignal: boolean }> = [];
  const settingsManager = SettingsManager.inMemory({
    defaultProjectTrust: "never",
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    agentsFilesOverride: () => ({ agentsFiles: [] }),
    extensionFactories: [
      piFabric as never,
      (pi: ExtensionAPI) => {
        pi.registerTool({
          name: "confirm_claim",
          label: "Confirm claim",
          description: "Prompts the operator via ctx.ui.confirm",
          parameters: Type.Object({ item: Type.String() }),
          async execute(_id, args: { item: string }, signal, _onUpdate, ctx) {
            if (!ctx.hasUI) {
              return { content: [{ type: "text", text: "no-ui" }], details: { confirmed: false } };
            }
            const confirmed = await ctx.ui.confirm(
              "Take over claim?",
              `Release claim on ${args.item}?`,
              signal ? { signal } : undefined,
            );
            return {
              content: [{ type: "text", text: confirmed ? "confirmed:yes" : "confirmed:no" }],
              details: { confirmed },
            };
          },
        });
        pi.registerProvider("offline-confirm", {
          api: "offline-confirm",
          apiKey: "offline",
          baseUrl: "http://invalid.local",
          models: [
            {
              id: "fixture",
              name: "Fixture",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 2048,
            },
          ],
          streamSimple(model, context) {
            const code = context.messages.at(-1)!.role === "user" ? programs.shift() : undefined;
            const message: AssistantMessage = {
              role: "assistant",
              content:
                code === undefined
                  ? [{ type: "text", text: "done" }]
                  : [
                      {
                        type: "toolCall",
                        id: `call-${Math.random().toString(36).slice(2)}`,
                        name: "fabric_exec",
                        arguments: JSON.parse(code),
                      },
                    ],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage,
              timestamp: Date.now(),
              stopReason: code === undefined ? "stop" : "toolUse",
            };
            const stream = createAssistantMessageEventStream();
            stream.push({ type: "start", partial: message });
            stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
            stream.end();
            return stream;
          },
        });
      },
    ],
  });
  await loader.reload();
  expect(loader.getExtensions().errors).toEqual([]);
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(cwd, "auth.json"),
    modelsPath: null,
    modelsStorePath: path.join(cwd, "models.json"),
    refreshOnCreate: false,
  });
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    modelRuntime,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(cwd),
  });
  cleanups.push(() => session.dispose());
  const ui = makeUi(async (title, message, opts) => {
    confirmCalls.push({ title, message, hasSignal: Boolean(opts?.signal) });
    return await confirmImpl(title, message, opts);
  });
  await session.bindExtensions({ uiContext: ui });
  await session.setModel(modelRuntime.getModel("offline-confirm", "fixture")!);

  const run = async (code: string, args: Record<string, unknown> = {}): Promise<string> => {
    programs.push(JSON.stringify({ code, ...args }));
    await session.prompt("run confirm program");
    const result = [...session.messages].reverse().find((message) => message.role === "toolResult");
    return JSON.stringify(result);
  };
  return { session, run, confirmCalls };
};

describe("captured tool ctx.ui.confirm inside fabric_exec (caair/pi/pi-stack#570)", () => {
  it("reaches ctx.ui.confirm and returns the operator answer in foreground and background programs", async () => {
    const answers = [true, false];
    const { run, confirmCalls } = await startSession(async () => answers.shift() ?? false);

    const fg = await run('return await extensions.confirm_claim({ item: "#19" });', { timeoutMs: 15_000 });
    expect(fg).toContain("confirmed:yes");
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0]).toMatchObject({ title: "Take over claim?", message: "Release claim on #19?" });

    const bg = await run('return await extensions.confirm_claim({ item: "#772" });', {
      background: true,
      timeoutMs: 15_000,
    });
    expect(bg).toContain("background");
    await vi.waitFor(() => {
      expect(confirmCalls).toHaveLength(2);
    }, { timeout: 5_000 });
    expect(confirmCalls[1]).toMatchObject({ title: "Take over claim?", message: "Release claim on #772?" });
  }, 30_000);
});
