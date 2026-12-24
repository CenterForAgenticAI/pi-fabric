import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonShard } from "../src/daemon/shard.js";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { FabricDaemonServer } from "../src/daemon/server.js";
import type { DaemonQuestionPresentationRequest, DaemonUiPromptRequest } from "../src/daemon/protocol.js";
import { QuestionPresentationClient } from "../src/cli/question-presenter.js";
import { DecisionStore } from "../src/decisions/store.js";
import { MeshStore } from "../src/mesh/store.js";
import {
  FABRIC_QUESTION_RENDERER_REGISTER_EVENT,
  type FabricLocalQuestionPresenterV1,
  type FabricQuestionPresentationResultV1,
  type FabricQuestionRenderInputV1,
} from "../src/protocol.js";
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
  remote?: boolean;
  code?: string;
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
      "const index = args.findIndex((arg) => arg.replaceAll('\\\\', '/').endsWith('/worker.js'));",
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
              code: options.code ?? `const child = await agents.run({ name: "asker", runner: "pi", task: "ASK" });\nreturn child.status;`,
            })],
            { stopReason: "toolUse" },
          )),
  );

  // Capture the real coordinator bridge from shard zero. A JS model would
  // force every shard in-process, so drive spawnAgent directly for shard one.
  const open = vi.spyOn(DaemonShard, "open");
  cleanups.push(() => { open.mockRestore(); });
  if (options.remote) {
    const renderer = path.join(agentDir, "renderer.ts");
    fs.writeFileSync(renderer, `export default function (pi) {
      pi.on("session_start", () => pi.events.emit("${FABRIC_QUESTION_RENDERER_REGISTER_EVENT}", {
        version: 1, name: "decline", render: () => undefined,
      }));
    }`);
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ extensions: [renderer] }));
  }
  const paths = { agentDir, runtimeDir: path.join(root, "run"), stateDir: path.join(root, "state"), buildHash: "childq01" };
  const server = await FabricDaemonServer.start({
    ...paths,
    maxShards: options.remote ? 2 : 1,
    idleExitMs: 0,
    ...(!options.remote ? {
      inProcessShards: true,
      models,
      defaultModel: () => ({ provider: "offline", modelId: "m1" }),
    } : {}),
    ...(options.piExtensionFactories ? { piExtensionFactories: options.piExtensionFactories } : {}),
  });
  cleanups.push(() => server.close());
  const client = await FabricDaemonClient.connectExisting(paths);
  cleanups.push(() => client!.close());
  const bridge = open.mock.calls[0]![0].bridge;
  open.mockRestore();
  const saved = process.execArgv;
  if (options.remote) process.execArgv = ["--import", "jiti/register"];
  try {
    const parent = await client!.createConversation({ cwd: workDir, kind: "session", fullCodeMode: true, shardId: options.remote ? 1 : 0 });
    return { client: client!, parent, workDir, log, paths, bridge };
  } finally {
    process.execArgv = saved;
  }
};

const watchPrompts = async (client: FabricDaemonClient, conversationId: string) => {
  const prompts: string[] = [];
  const cancelled: string[] = [];
  let show!: (prompt: DaemonUiPromptRequest) => void;
  const promise = new Promise<DaemonUiPromptRequest>((resolve) => { show = resolve; });
  await client.watch({ conversationId, interactiveUi: true }, {
    onUiPromptRequest(prompt) { prompts.push(prompt.requestId); show(prompt); },
    onUiPromptCancelled: (id) => cancelled.push(id),
  });
  return { shown: promise, prompts, cancelled };
};

describe("daemon external child questions", () => {
  it.each(["answer", "parent abort", "shard exits"])("routes a forked shard question: %s", async (outcome) => {
    const { client, parent, workDir, log, bridge } = await setup({ questionRenderers: true, remote: true });
    const shard = (await client.status()).shards.find((s) => s.shardId === parent.shardId)!;
    expect(shard.inProcess).toBe(false);
    expect(shard.pid).not.toBe(process.pid);
    const { shown, prompts, cancelled } = await watchPrompts(client, parent.id);
    const child = await bridge.spawnAgent({
      ...parent, externalId: parent.id, recursive: false, approvalMode: "allow",
    }, { name: "asker", runner: "pi", task: "ASK" });
    const prompt = await shown;
    expect(prompt).toMatchObject({ kind: "select", options: ["A", "B"] });
    const store = new DecisionStore(new MeshStore(path.join(workDir, ".pi", "fabric", "mesh"), 256 * 1024, 1_000),
      { id: "test-operator", name: "test-operator", kind: "main" });
    const [decision] = await store.list({ status: "open" });
    expect(decision?.title).toContain("Pick");
    if (outcome === "answer") await client.answerUiPrompt({ requestId: prompt.requestId, value: "B" });
    else if (outcome === "parent abort") {
      await client.abort(parent.id);
      expect(cancelled).toEqual([prompt.requestId]);
      expect(await client.answerUiPrompt({ requestId: prompt.requestId, value: "A" })).toEqual({ accepted: false });
    } else process.kill(shard.pid, "SIGKILL");
    await bridge.waitAgent(child.id, 15_000);
    if (outcome === "shard exits") {
      await vi.waitFor(() => expect(cancelled).toEqual([prompt.requestId]));
      expect(await client.answerUiPrompt({ requestId: prompt.requestId, value: "A" })).toEqual({ accepted: false });
    }
    expect(await store.list()).toEqual([
      expect.objectContaining({ id: decision!.id, status: outcome === "answer" ? "answered" : "cancelled" }),
    ]);
    expect(prompts).toEqual([prompt.requestId]);
    expect(answers(log)).toEqual([expect.objectContaining(outcome === "answer" ? { value: "B" } : { cancelled: true })]);
  }, 45_000);

  it("rejects late TUI answers after parent abort", async () => {
    const { client, parent, log } = await setup({ questionRenderers: false, piExtensionFactories: [{ name: "ui", factory: () => {} }] });
    const { shown, prompts, cancelled } = await watchPrompts(client, parent.id);
    await client.submit({ conversationId: parent.id, content: "ask" });
    const { requestId } = await shown;
    await client.abort(parent.id);
    expect(await client.answerUiPrompt({ requestId, value: "B" })).toEqual({ accepted: false });
    expect(cancelled).toEqual([requestId]);
    expect(prompts).toEqual([requestId]);
    expect(answers(log).some((answer) => answer.value === "B")).toBe(false);
  }, 45_000);

  it("keeps renderer implementation out of the public protocol", async () => {
    const protocol = await import("../src/protocol.js");
    for (const key of ["FabricQuestionRenderers", "registerQuestionRendererFromEvent", "ACTION_POLICY_HOOK_NAME_PATTERN"]) {
      expect(protocol).not.toHaveProperty(key);
    }
  });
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

  it.each(["factory", "session_start"])("answers through a renderer registered at %s", async (when) => {
    const rendered: FabricQuestionRenderInputV1[] = [];
    const registrations: Array<{ ok: boolean }> = [];
    const rendererExt = (pi: any) => {
      const register = () => {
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
      };
      if (when === "factory") register();
      else pi.on("session_start", register);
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

// A question renderer hosted by the daemon has no terminal (ctx.mode "rpc"),
// so it shows its question on the attached client through `input.present`.
describe("daemon question presentation", () => {
  type Presented = { input: FabricQuestionRenderInputV1; result: FabricQuestionPresentationResultV1 };

  /**
   * A renderer that presents the decision's options on the client and answers
   * with the option the person selected; any other outcome declines so Fabric
   * falls back. `afterPresent` runs once the result is known.
   */
  const presentingRenderer = (presented: Presented[], afterPresent?: (result: FabricQuestionPresentationResultV1) => unknown) =>
    (pi: any) => {
      pi.on("session_start", () => {
        pi.events.emit(FABRIC_QUESTION_RENDERER_REGISTER_EVENT, {
          version: 1,
          name: "presenting-renderer",
          render: async (input: FabricQuestionRenderInputV1) => {
            if (!input.present) return undefined;
            const options = input.decision.options ?? [];
            const result = await input.present(
              {
                version: 1,
                questions: [{ id: "pick", question: input.decision.title, options: options.map(({ label }) => ({ label })) }],
              },
              { signal: input.signal },
            );
            presented.push({ input, result });
            const override = await afterPresent?.(result);
            if (override !== undefined) return override;
            if (result.status !== "answered") return undefined;
            const option = options[result.answers[0]!.selected[0]!];
            return { status: "answered", decisionId: input.decision.id, answer: { optionId: option!.id } };
          },
        });
      });
    };

  const decisionStore = (workDir: string) =>
    new DecisionStore(new MeshStore(path.join(workDir, ".pi", "fabric", "mesh"), 256 * 1024, 1_000), {
      id: "test-operator",
      name: "test-operator",
      kind: "main",
    });

  /** Watch as the thin TUI does, with a presenter in place of the terminal. */
  const attachPresenter = async (
    client: FabricDaemonClient,
    conversationId: string,
    presenter: FabricLocalQuestionPresenterV1 | undefined,
    negotiate = true,
  ) => {
    const requests: DaemonQuestionPresentationRequest[] = [];
    const cancelled: string[] = [];
    const replies: unknown[] = [];
    const presentations = new QuestionPresentationClient({
      loadPresenter: async () => presenter,
      answer: async (params) => {
        replies.push(params);
        return client.answerQuestionPresentation(params);
      },
    });
    const watch = await client.watch(
      { conversationId, interactiveUi: true, ...(negotiate ? { questionPresentation: true } : {}) },
      {
        onQuestionPresentationRequest: (request) => {
          requests.push(request as DaemonQuestionPresentationRequest);
          void presentations.request(request);
        },
        onQuestionPresentationCancelled: (attemptId) => {
          cancelled.push(attemptId);
          presentations.cancelled(attemptId);
        },
        onUiPromptRequest: (prompt) => {
          void client.answerUiPrompt({ requestId: prompt.requestId, value: "B" });
        },
      },
    );
    return { requests, cancelled, replies, presentations, watch };
  };

  it("does not grant decisions or let daemon guest mesh writes impersonate a decision", async () => {
    const { client, parent, workDir } = await setup({ questionRenderers: true, code: `
      let denied = false;
      try { await fabric.tools.call({ ref: "decisions.raise", args: { title: "Unlicensed" } }); } catch { denied = true; }
      let reserved = false;
      try { await mesh.put({ key: "decisions/dec_forged0000", value: {} }); } catch { reserved = true; }
      await mesh.put({ key: "result", value: { denied, reserved } });` });
    await client.submit({ conversationId: parent.id, content: "check" });
    expect((await client.wait(parent.id, 30_000)).status).toBe("done");
    const store = decisionStore(workDir);
    expect(store.mesh.get("result")?.value).toEqual({ denied: true, reserved: true });
    expect(store.mesh.listAll("decisions/")).toEqual([]);
  }, 60_000);

  it("recovers an actual detached child on attach and settles the single blocking record", async () => {
    const presented: Presented[] = [];
    const { client, parent, workDir, log } = await setup({ questionRenderers: true,
      code: `return await agents.run({ name: "asker", runner: "pi", task: "ASK", holdQuestions: true });`,
      piExtensionFactories: [{ name: "renderer-ext", factory: presentingRenderer(presented) }],
    });
    await client.submit({ conversationId: parent.id, content: "ask" });
    const store = decisionStore(workDir);
    const open = await waitFor(async () => (await store.list({ status: "open" }))[0]);
    expect(open.deadline! - open.createdAt).toBe(30 * 24 * 60 * 60 * 1000);
    const attached = await attachPresenter(client, parent.id, { present: async () => ({
      status: "answered", answers: [{ id: "pick", status: "answered", selected: [1] }],
    }) });
    await waitFor(() => attached.requests[0], 3000);
    expect((await client.wait(parent.id, 30_000)).status).toBe("done");
    expect(attached.requests.map((r) => r.surface)).toEqual(["child-question"]);
    expect((await store.list()).map((r) => [r.id, r.status])).toEqual([[open.id, "answered"]]);
    expect(answers(log)).toEqual([expect.objectContaining({ value: "B" })]);
  }, 60_000);
  it("reoffers a detached external record without copying it or blocking later prompts on dismissal", async () => {
    const seen: FabricQuestionRenderInputV1[] = [];
    const { client, parent, workDir } = await setup({ questionRenderers: true,
      code: `return await agents.spawn({ name: "asker", runner: "pi", task: "ASK", holdQuestions: true });`,
      piExtensionFactories: [{ name: "external", factory: (pi) => {
        pi.on("session_start", () => pi.events.emit(FABRIC_QUESTION_RENDERER_REGISTER_EVENT, {
          version: 1, name: "external", render: async (input: FabricQuestionRenderInputV1) => {
            seen.push(input);
            const result = await input.present!({ version: 1, questions: [{ id: "pick", question: input.decision.title,
              options: [{ label: "A" }, { label: "B" }] }] }, { signal: input.signal });
            return { status: result.status, decisionId: input.decision.id };
          },
        }));
      } }],
    });
    const previous = process.env.FAKE_PI_MODE;
    cleanups.push(() => { if (previous === undefined) delete process.env.FAKE_PI_MODE; else process.env.FAKE_PI_MODE = previous; });
    process.env.FAKE_PI_MODE = "external";
    process.env.PI_FABRIC_PI_BINARY = path.resolve("tests/fixtures/fake-pi-rpc-question-withdraw.mjs");
    const first = await attachPresenter(client, parent.id, { present: () => new Promise(() => undefined) });
    await client.submit({ conversationId: parent.id, content: "ask" });
    await waitFor(() => first.requests[0], 8000);
    await first.watch.stop();
    const next = await attachPresenter(client, parent.id, { present: async () => ({ status: "dismissed" }) });
    await waitFor(() => next.requests[0], 3000);
    expect(seen.map((input) => input.decision.externalRecord?.id)).toEqual(["dec_ext_001", "dec_ext_001"]);
    const store = decisionStore(workDir);
    expect(await store.list()).toEqual([]);
    const later = await store.raise({ title: "Another?", input: "confirm" }, { sessionId: parent.id });
    await waitFor(() => next.requests[1], 3000);
    expect(seen[2]!.decision.id).toBe(later.id);
    expect(next.requests).toHaveLength(2);
  }, 30_000);
  it("handles lazy escalation, expiry and manual recovery after Esc", async () => {
    const presented: Presented[] = [];
    const { client, parent, workDir } = await setup({ questionRenderers: true,
      piExtensionFactories: [{ name: "renderer-ext", factory: presentingRenderer(presented) }],
    });
    const store = decisionStore(workDir);
    const attached = await attachPresenter(client, parent.id, { present: () => new Promise(() => undefined) });
    const origin = { sessionId: parent.id };
    const record = await store.raise({ title: "Timeout?", input: "confirm", holder: "supervisor:lead",
      deadline: Date.now() + 300, onExpire: "escalate", escalation: { chain: ["supervisor:lead", "user"], hopTimeoutMs: 1000 } }, origin);
    const expired = await waitFor(() => attached.requests[0], 3000);
    expect(Date.now()).toBeGreaterThanOrEqual(record.deadline!);
    expect(await waitFor(() => attached.cancelled[0], 3000)).toBe(expired.attemptId);
    expect((await waitFor(() => presented[0], 3000)).input.decision.holder).toBe("user");
    expect((await store.get(record.id))?.status).toBe("expired");
    const held = await store.raise({ title: "Later?", input: "confirm" }, origin);
    const automatic = await waitFor(() => attached.requests[1], 3000);
    await client.answerQuestionPresentation({ attemptId: automatic.attemptId, result: { status: "dismissed" } });
    await waitFor(() => presented.find((p) => p.result.status === "dismissed"), 3000);
    expect((await store.get(held.id))?.status).toBe("open");
    const manual = client.runCommand({ conversationId: parent.id, name: "fabric", args: `decisions ${held.id}` });
    const fresh = await waitFor(() => attached.requests[2], 3000);
    await client.answerQuestionPresentation({ attemptId: fresh.attemptId, result: { status: "answered",
      answers: [{ id: "pick", status: "answered", selected: [0] }] } });
    expect(await manual).toMatchObject({ handled: true, output: `Answered ${held.id}: Yes` });
    expect((await store.get(held.id))?.answer?.optionId).toBe("yes");
    expect(attached.requests).toHaveLength(3);
  }, 15_000);
  it("takes over an ancestor prompt when the asking conversation attaches", async () => {
    const presented: Presented[] = [];
    const { client, parent, workDir } = await setup({ questionRenderers: true,
      piExtensionFactories: [{ name: "renderer-ext", factory: presentingRenderer(presented) }],
    });
    const child = await client.createConversation({ kind: "agent", cwd: workDir, parentId: parent.id, fullCodeMode: true });
    const ancestor = await attachPresenter(client, parent.id, { present: () => new Promise(() => undefined) });
    const store = decisionStore(workDir);
    const record = await store.raise({ title: "Who?", input: "confirm" }, { sessionId: child.id });
    const first = await waitFor(() => ancestor.requests[0], 3000);
    const own = await attachPresenter(client, child.id, { present: async () => ({
      status: "answered", answers: [{ id: "pick", status: "answered", selected: [1] }],
    }) });
    const fresh = await waitFor(() => own.requests[0], 3000);
    expect(fresh.attemptId).not.toBe(first.attemptId);
    expect(ancestor.cancelled).toEqual([first.attemptId]);
    expect(await store.wait(record.id, { timeoutMs: 2000 })).toMatchObject({ status: "answered", answer: { optionId: "no" } });
  }, 15_000);
  it("keeps detached questions, fences a stale reply, and serializes recovery with remote settlement", async () => {
    const presented: Presented[] = [];
    const { client, parent, workDir, paths } = await setup({ questionRenderers: true,
      piExtensionFactories: [{ name: "renderer-ext", factory: presentingRenderer(presented) }],
    });
    const store = decisionStore(workDir);
    const raise = (title: string) => store.raise({ title, input: "confirm" }, { sessionId: parent.id });
    const first = await raise("Detached?");
    const pending = { present: () => new Promise<never>(() => undefined) };
    const a = await attachPresenter(client, parent.id, pending);
    const original = await waitFor(() => a.requests[0], 3000);
    const other = (await FabricDaemonClient.connectExisting(paths))!;
    cleanups.push(() => other.close());
    const b = await attachPresenter(other, parent.id, pending);
    const second = await raise("Next?");
    const third = await raise("Settled while queued?");
    await store.cancel(third.id, { answeredBy: "cli", via: "cli" });
    expect(await client.runCommand({ conversationId: parent.id, name: "fabric", args: `decisions ${first.id}` }))
      .toMatchObject({ handled: true, output: "Decision already being presented" });
    expect(a.requests).toHaveLength(1);
    expect(b.requests).toEqual([]);
    await a.watch.stop();
    const replacement = await waitFor(() => b.requests[0], 3000);
    expect(replacement.attemptId).not.toBe(original.attemptId);
    expect(replacement.presentation.questions[0]!.question).toBe("Detached?");
    expect(await client.answerQuestionPresentation({ attemptId: original.attemptId, result: { status: "dismissed" } }))
      .toMatchObject({ accepted: false });
    await store.answer(first.id, { optionId: "yes" }, { answeredBy: "cli", via: "cli" });
    const next = await waitFor(() => b.requests[1], 3000);
    expect(b.cancelled).toEqual([replacement.attemptId]);
    expect(next.presentation.questions[0]!.question).toBe("Next?");
    await other.answerQuestionPresentation({ attemptId: next.attemptId, result: { status: "dismissed" } });
    await waitFor(() => presented.find((p) => p.result.status === "dismissed"), 3000);
    const last = await raise("Last?");
    expect((await waitFor(() => b.requests[2], 3000)).presentation.questions[0]!.question).toBe("Last?");
    expect((await store.get(second.id))?.status).toBe("open");
    expect((await store.get(first.id))?.answer?.answeredBy).toBe("cli");
    await store.cancel(last.id, { answeredBy: "cli", via: "cli" });
    await waitFor(() => b.cancelled[1], 3000);
    expect(b.requests).toHaveLength(3);
    a.presentations.close();
    b.presentations.close();
  }, 30_000);
  it("shows the question on the negotiating client and answers with the selected option", async () => {
    const presented: Presented[] = [];
    const { client, parent, workDir, log } = await setup({
      questionRenderers: true,
      piExtensionFactories: [{ name: "renderer-ext", factory: presentingRenderer(presented) }],
    });
    const attached = await attachPresenter(client, parent.id, {
      present: async (request) => ({
        status: "answered",
        answers: [{ id: request.presentation.questions[0]!.id, status: "answered", selected: [1] }],
      }),
    });

    await client.submit({ conversationId: parent.id, content: "ask" });
    expect((await client.wait(parent.id, 30_000)).status).toBe("done");

    expect(attached.requests).toHaveLength(1);
    expect(attached.requests[0]).toMatchObject({
      conversationId: parent.id,
      surface: "child-question",
      presentation: { questions: [{ options: [{ label: "A" }, { label: "B" }] }] },
    });
    expect(presented.map(({ result }) => result)).toEqual([
      { status: "answered", answers: [{ id: "pick", status: "answered", selected: [1] }] },
    ]);
    expect(presented[0]!.input.ui).toBeDefined();
    // The renderer settled the one record Fabric raised; nothing else was recorded.
    const records = await decisionStore(workDir).list({ limit: 50 });
    expect(records).toHaveLength(1);
    const optionB = presented[0]!.input.decision.options!.find((option) => option.label === "B")!;
    expect(records[0]).toMatchObject({ id: presented[0]!.input.decision.id, status: "answered", answer: { optionId: optionB.id } });
    expect(answers(log)).toEqual([expect.objectContaining({ type: "extension_ui_response", id: "ui-1", value: "B" })]);
  }, 60_000);

  it("resolves unavailable when the attached client did not negotiate presentations", async () => {
    const presented: Presented[] = [];
    const { client, parent, log } = await setup({
      questionRenderers: true,
      piExtensionFactories: [{ name: "renderer-ext", factory: presentingRenderer(presented) }],
    });
    // An older client: interactive, but no questionPresentation. Fabric falls
    // back to its own dialog, which this client answers with B.
    const attached = await attachPresenter(client, parent.id, undefined, false);

    await client.submit({ conversationId: parent.id, content: "ask" });
    expect((await client.wait(parent.id, 30_000)).status).toBe("done");

    expect(attached.requests).toEqual([]);
    expect(presented.map(({ result }) => result)).toEqual([{ status: "unavailable", reason: "no interactive client" }]);
    expect(answers(log)).toEqual([expect.objectContaining({ type: "extension_ui_response", id: "ui-1", value: "B" })]);
  }, 60_000);

  it("declines when the negotiating client has no presenter configured", async () => {
    const presented: Presented[] = [];
    const { client, parent, log } = await setup({
      questionRenderers: true,
      piExtensionFactories: [{ name: "renderer-ext", factory: presentingRenderer(presented) }],
    });
    const attached = await attachPresenter(client, parent.id, undefined);

    await client.submit({ conversationId: parent.id, content: "ask" });
    expect((await client.wait(parent.id, 30_000)).status).toBe("done");

    expect(attached.requests).toHaveLength(1);
    expect(presented.map(({ result }) => result)).toEqual([{ status: "declined" }]);
    expect(answers(log)).toEqual([expect.objectContaining({ type: "extension_ui_response", id: "ui-1", value: "B" })]);
  }, 60_000);

  it("withdraws the presentation when the decision settles elsewhere, without a client reply", async () => {
    const presented: Presented[] = [];
    const { client, parent, workDir, log } = await setup({
      questionRenderers: true,
      piExtensionFactories: [{ name: "renderer-ext", factory: presentingRenderer(presented) }],
    });
    let presenterAborted = false;
    const attached = await attachPresenter(client, parent.id, {
      present: (_request, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            presenterAborted = true;
            resolve({ status: "cancelled" });
          }, { once: true });
        }),
    });

    await client.submit({ conversationId: parent.id, content: "ask" });
    await waitFor(() => attached.requests[0]);
    const store = decisionStore(workDir);
    const decision = await waitFor(async () => (await store.list({ status: "open" }))[0]);
    const optionA = decision.options!.find((option) => option.label === "A")!;
    await store.answer(decision.id, { optionId: optionA.id }, { answeredBy: "elsewhere", via: "test" });

    expect((await client.wait(parent.id, 30_000)).status).toBe("done");
    await waitFor(() => (presenterAborted ? true : undefined));
    expect(attached.cancelled).toEqual([attached.requests[0]!.attemptId]);
    expect(attached.replies).toEqual([]);
    expect(presented.map(({ result }) => result)).toEqual([{ status: "cancelled" }]);
    expect(answers(log)).toEqual([expect.objectContaining({ type: "extension_ui_response", id: "ui-1", value: "A" })]);
  }, 60_000);

  it("settles unavailable when the owning client disconnects and refuses other clients' answers", async () => {
    const presented: Presented[] = [];
    // After the disconnect the renderer answers A itself; the record is its to settle.
    const { client, parent, log, paths } = await setup({
      questionRenderers: true,
      piExtensionFactories: [{
        name: "renderer-ext",
        factory: presentingRenderer(presented, (result) => {
          if (result.status !== "unavailable") return undefined;
          const input = presented.at(-1)!.input;
          const option = input.decision.options!.find((candidate) => candidate.label === "A")!;
          return { status: "answered", decisionId: input.decision.id, answer: { optionId: option.id } };
        }),
      }],
    });
    const owner = await FabricDaemonClient.connectExisting(paths);
    cleanups.push(() => owner!.close());
    const attached = await attachPresenter(owner!, parent.id, { present: () => new Promise(() => undefined) });

    await client.submit({ conversationId: parent.id, content: "ask" });
    const request = await waitFor(() => attached.requests[0]);
    // Another client cannot answer the owner's attempt, and a malformed id is refused.
    expect(await client.answerQuestionPresentation({
      attemptId: request.attemptId,
      result: { status: "answered", answers: [{ id: "pick", status: "answered", selected: [1] }] },
    })).toEqual({ accepted: false, error: "question presentation attempt belongs to another client" });
    expect(await client.answerQuestionPresentation({ attemptId: 7 } as never)).toEqual({
      accepted: false,
      error: "invalid question presentation answer",
    });

    owner!.close();
    expect((await client.wait(parent.id, 30_000)).status).toBe("done");
    expect(presented.map(({ result }) => result)).toEqual([{ status: "unavailable", reason: "client disconnected" }]);
    // The attempt is finished: a late answer is stale.
    expect(await client.answerQuestionPresentation({ attemptId: request.attemptId, result: { status: "dismissed" } })).toEqual({
      accepted: false,
      error: "unknown or finished question presentation attempt",
    });
    expect(answers(log)).toEqual([expect.objectContaining({ type: "extension_ui_response", id: "ui-1", value: "A" })]);
  }, 60_000);

  it("settles unavailable when the owning client unwatches the conversation", async () => {
    const presented: Presented[] = [];
    const { client, parent, log, paths } = await setup({
      questionRenderers: true,
      piExtensionFactories: [{ name: "renderer-ext", factory: presentingRenderer(presented) }],
    });
    const owner = await FabricDaemonClient.connectExisting(paths);
    cleanups.push(() => owner!.close());
    const attached = await attachPresenter(owner!, parent.id, { present: () => new Promise(() => undefined) });

    await client.submit({ conversationId: parent.id, content: "ask" });
    await waitFor(() => attached.requests[0]);
    attached.presentations.close();
    await attached.watch.stop();
    // No interactive client remains, so Fabric's fallback dialog is cancelled.
    expect((await client.wait(parent.id, 30_000)).status).toBe("done");
    expect(presented.map(({ result }) => result)).toEqual([
      { status: "unavailable", reason: "client detached from the conversation" },
    ]);
    expect(answers(log)).toEqual([expect.objectContaining({ type: "extension_ui_response", id: "ui-1", cancelled: true })]);
  }, 60_000);
});
