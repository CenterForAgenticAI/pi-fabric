import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { FabricDaemonServer } from "../src/daemon/server.js";
import type { DaemonUiPromptRequest } from "../src/daemon/protocol.js";
import { DecisionStore } from "../src/decisions/store.js";
import { MeshStore } from "../src/mesh/store.js";
import { FABRIC_QUESTION_RENDERER_REGISTER_EVENT, type FabricQuestionRenderInputV1 } from "../src/protocol.js";
import { rmTempSync } from "./fixtures/temp-cleanup.js";

// External (AgentManager) children of a daemon conversation with
// agents.childQuestions "route": their dialogs reach the parent conversation's
// interactive client, or become project decisions when no client is attached.

const fakePi = path.resolve("tests/fixtures/fake-pi-rpc-question.mjs");
const roots: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const savedEnv = { bin: process.env.PI_FABRIC_PI_BINARY, log: process.env.FAKE_PI_QUESTION_LOG };

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  for (const root of roots.splice(0)) rmTempSync(root);
  if (savedEnv.bin === undefined) delete process.env.PI_FABRIC_PI_BINARY;
  else process.env.PI_FABRIC_PI_BINARY = savedEnv.bin;
  if (savedEnv.log === undefined) delete process.env.FAKE_PI_QUESTION_LOG;
  else process.env.FAKE_PI_QUESTION_LOG = savedEnv.log;
});

const waitFor = async <T>(probe: () => Promise<T | undefined> | T | undefined, timeoutMs = 20_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

const answers = (log: string): Array<Record<string, unknown>> =>
  fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

const setup = async (options: {
  questionRenderers: boolean;
  piExtensionFactories?: Array<{ name: string; factory: (pi: any) => void }>;
}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-daemon-child-q-"));
  roots.push(root);
  const workDir = path.join(root, "work");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.chmodSync(fakePi, 0o755);
  const log = path.join(root, "answers.jsonl");
  process.env.PI_FABRIC_PI_BINARY = fakePi;
  process.env.FAKE_PI_QUESTION_LOG = log;
  // The daemon resolves the built worker entry; run the source worker under
  // Bun instead (as AgentManager does for a .ts worker) so the test does not
  // depend on dist/.
  const wrapper = path.join(root, "source-worker-wrapper.mjs");
  fs.writeFileSync(
    wrapper,
    [
      "import { spawnSync } from 'node:child_process';",
      "const [cmd, ...args] = process.argv.slice(2);",
      "const index = args.findIndex((arg) => arg.endsWith('/worker.js'));",
      "if (index >= 0) args[index] = " + JSON.stringify(path.resolve("src/worker.ts")) + ";",
      "const res = spawnSync(index >= 0 ? 'bun' : cmd, args, { stdio: 'inherit' });",
      "process.exit(res.status ?? 1);",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(agentDir, "fabric.json"),
    JSON.stringify({
      agents: {
        childQuestions: "route",
        childQuestionTimeoutMs: 30_000,
        launchWrapper: [process.execPath, wrapper],
      },
      ui: { questionRenderers: options.questionRenderers },
    }),
  );

  const models = createModels();
  const faux = fauxProvider({ provider: "offline", models: [{ id: "m1", reasoning: false }], tokensPerSecond: 100_000 });
  models.setProvider(faux.provider);
  faux.setResponses(
    Array.from({ length: 20 }, () => (ctx: { messages: Array<{ role?: string }> }) =>
      ctx.messages.at(-1)?.role === "toolResult"
        ? fauxAssistantMessage("parent-done")
        : fauxAssistantMessage(
            [fauxToolCall("fabric_exec", {
              code: `const child = await agents.run({ name: "asker", runner: "pi", task: "ASK" });\nreturn child.status;`,
            })],
            { stopReason: "toolUse" },
          )),
  );

  const paths = { agentDir, runtimeDir: path.join(root, "run"), stateDir: path.join(root, "state"), buildHash: "childq01" };
  const server = await FabricDaemonServer.start({
    ...paths,
    maxShards: 1,
    idleExitMs: 0,
    inProcessShards: true,
    models,
    defaultModel: () => ({ provider: "offline", modelId: "m1" }),
    ...(options.piExtensionFactories ? { piExtensionFactories: options.piExtensionFactories } : {}),
  });
  cleanups.push(() => server.close());
  const client = await FabricDaemonClient.connectExisting(paths);
  cleanups.push(() => client!.close());
  const parent = await client!.createConversation({ cwd: workDir, kind: "session", fullCodeMode: true });
  return { client: client!, parent, workDir, log };
};

describe("daemon external child questions", () => {
  it("raises a project decision when no interactive client is attached", async () => {
    const { client, parent, workDir, log } = await setup({ questionRenderers: false });
    await client.submit({ conversationId: parent.id, content: "ask" });

    const store = new DecisionStore(
      new MeshStore(path.join(workDir, ".pi", "fabric", "mesh"), 256 * 1024, 1_000),
      { id: "test-operator", name: "test-operator", kind: "main" },
    );
    const decision = await waitFor(async () => (await store.list({ status: "open" }))[0]);
    expect(decision.title).toContain("asker");
    expect(decision.title).toContain("Pick");
    const optionB = decision.options?.find((option) => option.label === "B");
    expect(optionB).toBeDefined();
    await store.answer(decision.id, { optionId: optionB!.id }, { answeredBy: "test", via: "test" });

    const settled = await client.wait(parent.id, 30_000);
    expect(settled.status).toBe("done");
    expect(answers(log)).toEqual([expect.objectContaining({ type: "extension_ui_response", id: "ui-1", value: "B" })]);
  }, 60_000);

  it("answers through the parent conversation's registered question renderer when a TUI is attached", async () => {
    const rendered: FabricQuestionRenderInputV1[] = [];
    const registrations: Array<{ ok: boolean }> = [];
    // Registers per session at session_start, as a question-renderer extension does.
    const rendererExt = (pi: any) => {
      pi.on("session_start", () => {
        pi.events.emit(FABRIC_QUESTION_RENDERER_REGISTER_EVENT, {
          version: 1,
          name: "test-renderer",
          render: (input: FabricQuestionRenderInputV1) => {
            rendered.push(input);
            const option = input.decision.options?.find((candidate) => candidate.label === "A");
            return { status: "answered", decisionId: input.decision.id, answer: { optionId: option!.id } };
          },
          respond: (result: { ok: boolean }) => registrations.push(result),
        });
      });
    };
    const { client, parent, log } = await setup({
      questionRenderers: true,
      piExtensionFactories: [{ name: "renderer-ext", factory: rendererExt }],
    });
    const prompts: DaemonUiPromptRequest[] = [];
    await client.watch({ conversationId: parent.id, interactiveUi: true }, { onUiPromptRequest: (prompt) => prompts.push(prompt) });

    await client.submit({ conversationId: parent.id, content: "ask" });
    const settled = await client.wait(parent.id, 30_000);
    expect(settled.status).toBe("done");
    expect(registrations[0]).toMatchObject({ ok: true });
    expect(rendered).toHaveLength(1);
    expect(rendered[0]!.surface).toBe("child-question");
    expect(rendered[0]!.decision.title).toContain("Pick");
    expect(prompts).toEqual([]);
    expect(answers(log)).toEqual([expect.objectContaining({ type: "extension_ui_response", id: "ui-1", value: "A" })]);
  }, 60_000);

  it("asks the attached TUI directly and skips renderers when ui.questionRenderers is off", async () => {
    let renderCalls = 0;
    const rendererExt = (pi: any) => {
      pi.on("session_start", () => {
        pi.events.emit(FABRIC_QUESTION_RENDERER_REGISTER_EVENT, {
          version: 1,
          name: "test-renderer",
          render: () => {
            renderCalls++;
            return undefined;
          },
        });
      });
    };
    const { client, parent, log } = await setup({
      questionRenderers: false,
      piExtensionFactories: [{ name: "renderer-ext", factory: rendererExt }],
    });
    const prompts: DaemonUiPromptRequest[] = [];
    await client.watch(
      { conversationId: parent.id, interactiveUi: true },
      {
        onUiPromptRequest: (prompt) => {
          prompts.push(prompt);
          void client.answerUiPrompt({ requestId: prompt.requestId, value: "B" });
        },
      },
    );

    await client.submit({ conversationId: parent.id, content: "ask" });
    const settled = await client.wait(parent.id, 30_000);
    expect(settled.status).toBe("done");
    expect(renderCalls).toBe(0);
    expect(prompts).toEqual([expect.objectContaining({ kind: "select", options: ["A", "B"] })]);
    expect(answers(log)).toEqual([expect.objectContaining({ type: "extension_ui_response", id: "ui-1", value: "B" })]);
  }, 60_000);
});
