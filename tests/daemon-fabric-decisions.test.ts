import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createPiExtensionBridge, type PiExtensionBridgeOptions } from "../src/daemon/pi-extension-bridge.js";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { FabricDaemonServer } from "../src/daemon/server.js";
import type { DaemonQuestionPresentationRequest, DaemonUiPromptRequest } from "../src/daemon/protocol.js";
import { QuestionPresentationClient } from "../src/cli/question-presenter.js";
import { DecisionStore } from "../src/decisions/store.js";
import { MeshStore } from "../src/mesh/store.js";
import {
  FABRIC_DECISION_REQUEST_EVENT,
  FABRIC_QUESTION_RENDERER_REGISTER_EVENT,
  type FabricQuestionPresentationResultV1,
  type FabricQuestionRenderInputV1,
} from "../src/protocol.js";
import { rmTempSync } from "./fixtures/temp-cleanup.js";

// `/fabric decisions [id]` typed in the attached thin TUI reaches the daemon
// through `conversation.command`. The selected record goes through the
// conversation's question renderers, which present it on the client, as a
// routed child question does.

const roots: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  for (const root of roots.splice(0)) rmTempSync(root);
});

type Presented = { input: FabricQuestionRenderInputV1; result: FabricQuestionPresentationResultV1 };

/** Presents the decision's options on the client and answers with the selection; otherwise declines. */
const presentingRenderer = (presented: Presented[]) => (pi: any) => {
  pi.on("session_start", () => {
    pi.events.emit(FABRIC_QUESTION_RENDERER_REGISTER_EVENT, {
      version: 1,
      name: "presenting-renderer",
      render: async (input: FabricQuestionRenderInputV1) => {
        if (!input.present) return undefined;
        const options = input.decision.options ?? [];
        const result = await input.present(
          { version: 1, questions: [{ id: "pick", question: input.decision.title, options: options.map(({ label }) => ({ label })) }] },
          { signal: input.signal },
        );
        presented.push({ input, result });
        if (result.status !== "answered") return undefined;
        const option = options[result.answers[0]!.selected[0]!];
        return { status: "answered", decisionId: input.decision.id, answer: { optionId: option!.id } };
      },
    });
  });
};

const setup = async (options: {
  questionRenderers: boolean;
  presented: Presented[];
  extensions?: Array<{ name: string; factory: (pi: any) => void }>;
}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-daemon-decisions-"));
  roots.push(root);
  const workDir = path.join(root, "work");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "fabric.json"), JSON.stringify({ ui: { questionRenderers: options.questionRenderers } }));
  const models = createModels();
  const faux = fauxProvider({ provider: "offline", models: [{ id: "m1", reasoning: false }] });
  models.setProvider(faux.provider);
  const paths = { agentDir, runtimeDir: path.join(root, "run"), stateDir: path.join(root, "state"), buildHash: "decide01" };
  const server = await FabricDaemonServer.start({
    ...paths,
    maxShards: 1,
    idleExitMs: 0,
    inProcessShards: true,
    models,
    defaultModel: () => ({ provider: "offline", modelId: "m1" }),
    piExtensionFactories: [
      { name: "renderer-ext", factory: presentingRenderer(options.presented) },
      ...(options.extensions ?? []),
    ],
  });
  cleanups.push(() => server.close());
  const client = (await FabricDaemonClient.connectExisting(paths))!;
  cleanups.push(() => client.close());
  const conversation = await client.createConversation({ cwd: workDir, kind: "session", fullCodeMode: true });
  const store = new DecisionStore(new MeshStore(path.join(workDir, ".pi", "fabric", "mesh"), 256 * 1024, 1_000), {
    id: "test-agent",
    name: "test-agent",
    kind: "agent",
  });
  const record = await store.raise({
    title: "Ship it?",
    holder: "user",
    options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
  });
  return { client, conversation, store, record, paths };
};

/** Watch as the thin TUI does; the presenter picks option index 1, dialogs pick "No". */
const attachClient = async (client: FabricDaemonClient, conversationId: string, answerAfterMs = 0) => {
  const requests: DaemonQuestionPresentationRequest[] = [];
  const prompts: DaemonUiPromptRequest[] = [];
  const presentations = new QuestionPresentationClient({
    loadPresenter: async () => ({
      present: async (request) => {
        await new Promise((resolve) => setTimeout(resolve, answerAfterMs));
        return {
        status: "answered",
          answers: [{ id: request.presentation.questions[0]!.id, status: "answered", selected: [1] }],
        };
      },
    }),
    answer: (params) => client.answerQuestionPresentation(params),
  });
  await client.watch(
    { conversationId, interactiveUi: true, questionPresentation: true },
    {
      onQuestionPresentationRequest: (request) => {
        requests.push(request as DaemonQuestionPresentationRequest);
        void presentations.request(request);
      },
      onQuestionPresentationCancelled: (attemptId) => presentations.cancelled(attemptId),
      onUiPromptRequest: (prompt) => {
        prompts.push(prompt);
        void client.answerUiPrompt({ requestId: prompt.requestId, value: "No" });
      },
    },
  );
  return { requests, prompts };
};

describe("bridge question delivery", () => {
  const setupBridge = async (deliver: NonNullable<PiExtensionBridgeOptions["onQuestionPresentation"]>) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pf-bridge-questions-"));
    roots.push(cwd);
    fs.writeFileSync(path.join(cwd, "fabric.json"), JSON.stringify({ ui: { questionRenderers: true } }));
    const store = new DecisionStore(new MeshStore(path.join(cwd, "mesh"), 256 * 1024, 1_000), {
      id: "test-agent", name: "test-agent", kind: "agent",
    });
    const presented: Presented[] = [];
    const bridge = await createPiExtensionBridge({
      agentDir: cwd, defaultCwd: cwd, models: createModels(), builtInTools: new Map(), discoverFromSettings: false,
      hasInteractiveUi: () => true, resolveDecisionStore: () => store, onQuestionPresentation: deliver,
      piExtensionFactories: [
        { name: "renderer", factory: presentingRenderer(presented) },
        {
          name: "abort",
          factory: (pi) => {
            pi.registerCommand("stop", { description: "Abort turn", handler: async (_, ctx) => ctx.abort() });
          },
        },
      ],
    });
    cleanups.push(() => bridge.close());
    const id = 1 as ConversationId;
    const meta = {
      externalId: "live", kind: "session", name: "live", cwd, fullCodeMode: true,
      recursive: false, approvalMode: "allow", createdAt: Date.now(),
    } as const;
    const offer = async () => {
      const record = await store.raise({ title: "Ship?", holder: "user", options: [{ id: "yes", label: "Yes" }] });
      await bridge.presentDecision(id, meta, record.id, "user", new AbortController().signal, BACKGROUND_CONTEXT);
    };
    return {
      presented, offer,
      stop: () => bridge.runCommand(id, meta, "stop", "", BACKGROUND_CONTEXT),
      evict: () => bridge.evictConversation(id),
    };
  };

  it("withdraws an interrupted delivery as unavailable and presents the next question after ctx.abort()", async () => {
    const signals: AbortSignal[] = [];
    const { offer, stop, presented } = await setupBridge(async (_, __, ___, signal) => {
      signals.push(signal);
      if (signals.length === 1) {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return { status: "cancelled" };
      }
      return { status: "dismissed" };
    });
    const pending = offer();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    await stop();
    await pending;
    expect(signals[0]!.aborted).toBe(true);
    await offer();
    expect(presented.map(({ result }) => result.status)).toEqual(["unavailable", "dismissed"]);
  });

  it("rejects invalid data and copies only wire fields before delivery to a process shard", async () => {
    const deliveries: string[] = [];
    const { offer, presented } = await setupBridge(async (_, __, presentation) => {
      deliveries.push(JSON.stringify(presentation));
      return { status: "dismissed" };
    });
    await offer();
    const present = presented[0]!.input.present!;
    const signal = new AbortController().signal;
    const question = { id: "q", question: "Ship?", options: [{ label: "Yes" }] };
    const invalid = { ...question, options: [{ label: "bad\nlabel" }] };
    await expect(present({ version: 1, questions: [invalid] }, { signal })).resolves.toMatchObject({ status: "unavailable" });
    expect(deliveries).toHaveLength(1);
    const circular = { ...question, extension: {} };
    circular.extension = circular;
    await expect(present({ version: 1, questions: [circular] }, { signal })).resolves.toEqual({ status: "dismissed" });
    expect(JSON.parse(deliveries[1]!)).toEqual({ version: 1, questions: [question] });
  });

  it("distinguishes renderer cancellation from eviction before and during delivery", async () => {
    const signals: AbortSignal[] = [];
    const { offer, presented, evict } = await setupBridge(async (_, __, ___, signal) => {
      signals.push(signal);
      if (signals.length > 1) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { status: "dismissed" };
    });
    await offer();
    const present = presented[0]!.input.present!;
    const show = (signal: AbortSignal) => present(
      { version: 1, questions: [{ id: "q", question: "Ship?", options: [{ label: "Yes" }] }] },
      { signal },
    );
    const renderer = new AbortController();
    const cancelled = show(renderer.signal);
    renderer.abort();
    await expect(cancelled).resolves.toEqual({ status: "cancelled" });
    await expect(show(renderer.signal)).resolves.toEqual({ status: "cancelled" });
    const live = new AbortController().signal;
    const interrupted = show(live);
    await evict();
    await expect(interrupted).resolves.toMatchObject({ status: "unavailable" });
    await expect(show(live)).resolves.toMatchObject({ status: "unavailable" });
    expect(signals).toHaveLength(3);
  });
});

describe("/fabric decisions in a daemon conversation", () => {
  it("routes a nested extension request to the nearest attached ancestor, never a project peer", async () => {
    const presented: Presented[] = [];
    const { client, conversation, store, record } = await setup({
      questionRenderers: true, presented,
      extensions: [{ name: "ask", factory: (pi) => {
        pi.registerCommand("raise", { handler: async (_args: string, context: unknown) => {
          await new Promise<void>((resolve) => pi.events.emit(FABRIC_DECISION_REQUEST_EVENT, {
            version: 1, context, source: "ask", claim: () => true,
            question: { title: "Nested?", options: record.options }, onRaised: () => resolve(), respond: () => resolve(),
          }));
        } });
      } }],
    });
    const child = (parentId: string) => client.createConversation({
      cwd: conversation.cwd, kind: "agent", parentId, rootId: conversation.id, fullCodeMode: true,
    });
    const middle = await child(conversation.id);
    const leaf = await child(middle.id);
    const peer = await client.createConversation({ cwd: conversation.cwd, kind: "session", fullCodeMode: true });
    const rootUi = await attachClient(client, conversation.id);
    const middleUi = await attachClient(client, middle.id);
    const peerUi = await attachClient(client, peer.id);
    await client.runCommand({ conversationId: leaf.id, name: "raise" });
    await vi.waitFor(() => expect(presented).toHaveLength(1), { timeout: 3000 });
    expect(middleUi.requests.map((r) => r.presentation.questions[0]!.question)).toEqual(["Nested?"]);
    expect([...rootUi.requests, ...peerUi.requests]).toEqual([]);
    expect(await store.get(presented[0]!.input.decision.id)).toMatchObject({
      raisedBy: { participantId: "extension:ask", sessionId: leaf.id }, status: "answered", answer: { optionId: "no" },
    });
    expect((await store.get(record.id))?.status).toBe("open");
  }, 60_000);
  it("renders the selected record through the conversation's question renderer on the attached client", async () => {
    const presented: Presented[] = [];
    const { client, conversation, store, record } = await setup({ questionRenderers: true, presented });
    const attached = await attachClient(client, conversation.id);

    const result = await client.runCommand({ conversationId: conversation.id, name: "fabric", args: `decisions ${record.id}` });

    expect(result).toMatchObject({ handled: true, output: `Answered ${record.id}: No` });
    expect(attached.requests).toHaveLength(1);
    expect(attached.requests[0]).toMatchObject({
      conversationId: conversation.id,
      surface: "decisions-command",
      presentation: { questions: [{ question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }] },
    });
    expect(presented).toHaveLength(1);
    expect(presented[0]!.input.surface).toBe("decisions-command");
    expect(presented[0]!.input.decision.id).toBe(record.id);
    expect(attached.prompts).toEqual([]);
    expect(await store.get(record.id)).toMatchObject({ status: "answered", answer: { optionId: "no" } });
  }, 60_000);

  it("waits for the person past the client's default request timeout", async () => {
    const presented: Presented[] = [];
    const { conversation, store, record, paths } = await setup({ questionRenderers: true, presented });
    const impatient = (await FabricDaemonClient.connectExisting({ ...paths, requestTimeoutMs: 200 }))!;
    cleanups.push(() => impatient.close());
    await attachClient(impatient, conversation.id, 600);

    const result = await impatient.runCommand({ conversationId: conversation.id, name: "fabric", args: `decisions ${record.id}` }, "interactive");

    expect(result).toMatchObject({ handled: true, output: `Answered ${record.id}: No` });
    expect(await store.get(record.id)).toMatchObject({ status: "answered", answer: { optionId: "no" } });
  }, 60_000);

  it("waits on a shortcut's dialog past the client's default request timeout", async () => {
    const dialogShortcut = (pi: any) => {
      pi.registerShortcut("ctrl+shift+d", {
        handler: async (ctx: any) => {
          ctx.ui.notify(`picked ${await ctx.ui.select("Pick", ["Yes", "No"])}`);
        },
      });
    };
    const { conversation, paths } = await setup({
      questionRenderers: false,
      presented: [],
      extensions: [{ name: "shortcut-ext", factory: dialogShortcut }],
    });
    const impatient = (await FabricDaemonClient.connectExisting({ ...paths, requestTimeoutMs: 200 }))!;
    cleanups.push(() => impatient.close());
    await impatient.watch(
      { conversationId: conversation.id, interactiveUi: true },
      {
        onUiPromptRequest: (prompt) => {
          setTimeout(() => void impatient.answerUiPrompt({ requestId: prompt.requestId, value: "No" }), 600);
        },
      },
    );

    expect(await impatient.runShortcut({ conversationId: conversation.id, shortcut: "ctrl+shift+d" }, "interactive")).toEqual({
      handled: true,
      output: "picked No",
    });
  }, 60_000);

  it("asks with the attached client's own dialog when ui.questionRenderers is off", async () => {
    const presented: Presented[] = [];
    const { client, conversation, store, record } = await setup({ questionRenderers: false, presented });
    const attached = await attachClient(client, conversation.id);

    const result = await client.runCommand({ conversationId: conversation.id, name: "fabric", args: `decisions ${record.id}` });

    expect(result).toMatchObject({ handled: true, output: `Answered ${record.id}: No` });
    expect(presented).toEqual([]);
    expect(attached.requests).toEqual([]);
    expect(attached.prompts).toEqual([expect.objectContaining({ kind: "select", options: ["Yes", "No", "Cancel this decision"] })]);
    expect(await store.get(record.id)).toMatchObject({ status: "answered", answer: { optionId: "no" } });
  }, 60_000);

  it("lists open decisions without answering when no interactive client is attached", async () => {
    const presented: Presented[] = [];
    const { client, conversation, store, record } = await setup({ questionRenderers: true, presented });

    const result = await client.runCommand({ conversationId: conversation.id, name: "fabric", args: "decisions" });

    expect(result.handled).toBe(true);
    expect(result.output).toContain("Ship it?");
    expect(result.output).toContain(record.id.slice(-6));
    expect(presented).toEqual([]);
    expect(await store.get(record.id)).toMatchObject({ status: "open" });
  }, 60_000);

  it("lists /fabric among the daemon's commands and leaves other subcommands unhandled", async () => {
    const { client, conversation } = await setup({ questionRenderers: true, presented: [] });
    expect((await client.listCommands()).commands).toContainEqual(expect.objectContaining({ name: "fabric", source: "pi-fabric" }));
    expect(await client.runCommand({ conversationId: conversation.id, name: "fabric", args: "tasks" })).toEqual({ handled: false });
  }, 60_000);
});
