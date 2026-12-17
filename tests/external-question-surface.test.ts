import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agents/manager.js";
import type { AgentRunRecord } from "../src/agents/types.js";
import { CapturedToolCatalog } from "../src/capture/catalog.js";
import { DEFAULT_FABRIC_CONFIG, normalizeFabricConfig } from "../src/config.js";
import { FabricRuntimeState } from "../src/fabric-runtime-state.js";
import { externalQuestionDecisions } from "../src/decisions/external.js";
import { routeChildQuestion } from "../src/decisions/host.js";
import { DecisionStore } from "../src/decisions/store.js";
import type { FabricQuestionRenderers } from "../src/fabric-state.js";
import { MeshStore, type MeshIdentity } from "../src/mesh/store.js";
import type { FabricInvocationContext, FabricQuestionRenderInputV1 } from "../src/protocol.js";
import { DecisionsProvider } from "../src/providers/decisions-provider.js";
import { CHILD_QUESTION_STATUS_KEY, ChildQuestionRelay, type ChildQuestionExternalStatus } from "../src/worker/questions.js";
import { rmTempSync } from "./fixtures/temp-cleanup.js";

// An external-record child ask (for example pi-decision) raises no Fabric
// decision. The run record names it in blockedOn.externalQuestion while it is
// open, and decisions.list({ includeExternal }) lists it without storing it.

const fakePi = path.resolve("tests/fixtures/fake-pi-rpc-question-withdraw.mjs");
const identity: MeshIdentity = { id: "session:main", name: "main", kind: "main", sessionId: "main-sess" };
const roots: string[] = [];
const managers: AgentManager[] = [];

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
  for (const root of roots.splice(0)) rmTempSync(root);
  delete process.env.FAKE_PI_MODE;
  delete process.env.FAKE_PI_SESSION_ID;
  delete process.env.FAKE_PI_EXTERNAL_ID;
  vi.unstubAllEnvs();
});

const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

const frame = (payload: Record<string, unknown>): Record<string, unknown> => ({
  method: "setStatus",
  statusKey: CHILD_QUESTION_STATUS_KEY,
  statusText: JSON.stringify({ v: 1, ...payload }),
});

const openFrame = (requestId: string, id: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  frame({ action: "open", requestId, title: "Pick", externalRecord: { system: "pi-decision", id }, ...extra });

describe("ChildQuestionRelay reports the oldest external-record question", () => {
  const relay = (hold = true) => {
    const blocked = vi.fn();
    const io = { emit: vi.fn(), cancel: vi.fn(), send: vi.fn(), blocked };
    let clock = 1_000;
    return { blocked, relay: new ChildQuestionRelay(60_000, io, () => (clock += 10), { hold }) };
  };
  const lastExternal = (blocked: ReturnType<typeof vi.fn>): ChildQuestionExternalStatus | undefined =>
    blocked.mock.calls.at(-1)?.[2] as ChildQuestionExternalStatus | undefined;

  it("carries a sanitized, capped question on open and clears it on withdraw", () => {
    const { blocked, relay: r } = relay();
    r.controlStatus(openFrame("ext-1", "dec_1", {
      title: "Pick\u001b[31m DB\nnow " + "x".repeat(400),
      hold: true,
      options: ["a\nb", 7, "c", ...Array.from({ length: 80 }, () => "z")],
    }));
    const [since, decisionId, external] = blocked.mock.calls.at(-1)!;
    expect(since).toBe(1_010);
    expect(decisionId).toBeUndefined();
    expect(external).toMatchObject({
      requestId: "ext-1",
      externalRecord: { system: "pi-decision", id: "dec_1" },
      hold: true,
      openedAt: 1_010,
    });
    expect(external.title).toHaveLength(200);
    expect(external.title.startsWith("Pick [31m DB now xxx")).toBe(true);
    expect(external).not.toHaveProperty("deadline");
    expect(external.options).toHaveLength(64);
    expect(external.options.slice(0, 2)).toEqual(["a b", "c"]);

    r.withdraw("ext-1");
    expect(blocked).toHaveBeenLastCalledWith(undefined);
  });

  it("gives an unheld question a deadline, and moves on to the next external ask when the oldest settles", () => {
    const { blocked, relay: r } = relay(false);
    r.controlStatus(openFrame("ext-1", "dec_1"));
    expect(lastExternal(blocked)).toMatchObject({ requestId: "ext-1", hold: false, openedAt: 1_010, deadline: 61_010 });
    r.controlStatus(openFrame("ext-2", "dec_2"));
    expect(lastExternal(blocked)?.requestId).toBe("ext-1");
    // A regular dialog never becomes an external question.
    r.request({ id: "rpc-1", method: "confirm", title: "Proceed?" });
    expect(lastExternal(blocked)?.requestId).toBe("ext-1");

    r.respond({ requestId: "ext-1", cancelled: true });
    expect(lastExternal(blocked)).toMatchObject({ requestId: "ext-2", externalRecord: { id: "dec_2" } });
    r.withdraw("ext-2");
    expect(lastExternal(blocked)).toBeUndefined();
    expect(blocked.mock.calls.at(-1)![0]).toBe(1_010);
    r.close();
  });
});

describe("decisions.list includeExternal", () => {
  const setup = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-ext-list-"));
    roots.push(root);
    const store = new DecisionStore(new MeshStore(path.join(root, "mesh"), 64 * 1024, 500), identity);
    let runs: AgentRunRecord[] = [];
    const provider = new DecisionsProvider(store, identity, undefined, () => externalQuestionDecisions(runs));
    const list = (args: Record<string, unknown>): Promise<Array<Record<string, unknown>>> =>
      provider.invoke("list", args, { parentToolCallId: "call" } as FabricInvocationContext) as Promise<Array<Record<string, unknown>>>;
    return { store, provider, list, setRuns: (next: AgentRunRecord[]) => { runs = next; } };
  };
  const run = (id: string, openedAt: number, extra: Partial<AgentRunRecord["blockedOn"] & object> = {}): AgentRunRecord => ({
    id,
    name: "worker",
    task: "t",
    status: "running",
    runner: "pi",
    transport: "process",
    cwd: "/x",
    startedAt: 1,
    updatedAt: 2,
    turns: 0,
    toolCalls: 0,
    text: "",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    runnerSessionId: "child-sess",
    blockedOn: {
      since: openedAt,
      externalQuestion: {
        requestId: "ext-1",
        title: "Pick a database",
        externalRecord: { system: "pi-decision", id: "dec_" + id },
        hold: true,
        openedAt,
      },
      ...extra,
    },
  });

  it("is unchanged by default and merges open external questions, newest first, without storing them", async () => {
    const { store, provider, list, setRuns } = setup();
    const native = await store.raise({ title: "Native", holder: "root", input: "text" }, {});
    setRuns([run("a", native.createdAt - 5_000), run("b", native.createdAt + 5_000)]);

    expect((await list({ status: "open", holder: "root" })).map((record) => record.id)).toEqual([native.id]);
    expect((await list({ includeExternal: false })).map((record) => record.id)).toEqual([native.id]);

    const merged = await list({ status: "open", holder: "root", includeExternal: true });
    expect(merged.map((record) => record.id)).toEqual(["ext:pi-decision:dec_b", native.id, "ext:pi-decision:dec_a"]);
    expect(merged[0]).toMatchObject({
      kind: "question",
      title: "worker: Pick a database",
      input: "text",
      holder: "root",
      status: "open",
      onExpire: "cancel",
      external: true,
      externalRecord: { system: "pi-decision", id: "dec_b" },
      raisedBy: { participantId: "b", runId: "b", sessionId: "child-sess" },
    });
    expect(merged[0]).not.toHaveProperty("deadline");
    expect(merged[1]).not.toHaveProperty("external");

    // Never stored: only the native decision exists, and an external id is not answerable.
    expect((await store.list()).map((record) => record.id)).toEqual([native.id]);
    await expect(provider.invoke("answer", { id: "ext:pi-decision:dec_a", text: "x" }, { parentToolCallId: "call" } as FabricInvocationContext))
      .rejects.toThrow(/Invalid decision id/);

    // Filters that cannot match an open, root-held question exclude them; limit applies to the union.
    expect(await list({ status: "answered", includeExternal: true })).toEqual([]);
    expect((await list({ holder: "user", includeExternal: true }))).toEqual([]);
    expect((await list({ includeExternal: true, limit: 2 })).map((record) => record.id))
      .toEqual(["ext:pi-decision:dec_b", native.id]);
  });

  it("lists a deadline for an unheld question and ignores runs without one", async () => {
    const { list, setRuns } = setup();
    const unheld = run("c", 10_000);
    unheld.blockedOn!.externalQuestion!.hold = false;
    unheld.blockedOn!.externalQuestion!.deadline = 70_000;
    const plain = { ...run("d", 20_000), blockedOn: { since: 20_000 } };
    setRuns([unheld, plain]);
    const [only, ...rest] = await list({ includeExternal: true });
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ id: "ext:pi-decision:dec_c", createdAt: 10_000, deadline: 70_000 });
  });

  it("rejects includeExternal that is not a boolean", async () => {
    const { list } = setup();
    await expect(list({ includeExternal: "yes" })).rejects.toThrow(/includeExternal/);
  });
});

const registry = (
  render: (input: FabricQuestionRenderInputV1) => unknown,
): { renderers: FabricQuestionRenderers; seen: FabricQuestionRenderInputV1[] } => {
  const seen: FabricQuestionRenderInputV1[] = [];
  const renderers = {
    size: 1,
    list: () => [{ name: "test-renderer", render: (input: FabricQuestionRenderInputV1) => { seen.push(input); return render(input); } }],
  } as unknown as FabricQuestionRenderers;
  return { renderers, seen };
};

describe("external-record question lifecycle in the agent manager", () => {
  const start = (render: (input: FabricQuestionRenderInputV1) => unknown) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-ext-surface-"));
    roots.push(root);
    process.env.FAKE_PI_MODE = "external";
    process.env.FAKE_PI_SESSION_ID = "child-pi-sess-7";
    process.env.FAKE_PI_EXTERNAL_ID = "pi-dec-surface";
    const store = new DecisionStore(new MeshStore(path.join(root, "mesh"), 64 * 1024, 500), identity);
    const context = { hasUI: true, ui: { notify: vi.fn() } } as unknown as ExtensionContext;
    const { renderers, seen } = registry(render);
    const manager = new AgentManager(
      process.cwd(),
      { ...DEFAULT_FABRIC_CONFIG.agents, runner: "pi", childQuestions: "route", childQuestionTimeoutMs: 30_000 },
      {
        workerPath: path.resolve("src/worker.ts"),
        piBinary: fakePi,
        runRoot: path.join(root, "runs"),
        fullCodeMode: false,
        onChildQuestion: (request) => routeChildQuestion(request, { context, store, renderers }),
      },
    );
    managers.push(manager);
    const provider = new DecisionsProvider(store, identity, undefined, () => externalQuestionDecisions(manager.list()));
    const external = async (): Promise<Array<Record<string, unknown>>> =>
      (await provider.invoke(
        "list",
        { status: "open", holder: "root", includeExternal: true },
        { parentToolCallId: "call" } as FabricInvocationContext,
      )) as Array<Record<string, unknown>>;
    const status = (id: string): AgentRunRecord => manager.status(id) as AgentRunRecord;
    return { manager, store, seen, external, status };
  };

  /** Every step: the store holds no decision, whatever the surfaces say. */
  const expectNoStoredDecision = async (store: DecisionStore): Promise<void> => {
    expect(await store.list()).toEqual([]);
  };

  const expectOpen = async (h: ReturnType<typeof start>, id: string): Promise<void> => {
    await waitFor(() => h.status(id).blockedOn?.externalQuestion !== undefined && h.seen.length === 1);
    expect(h.status(id).blockedOn).toEqual({
      since: expect.any(Number),
      externalQuestion: {
        requestId: "ext-1",
        title: "Pick DB",
        externalRecord: { system: "pi-decision", id: "pi-dec-surface" },
        hold: true,
        openedAt: expect.any(Number),
      },
    });
    expect(h.manager.list().find((run) => run.id === id)).toMatchObject({
      blockedOn: { externalQuestion: { externalRecord: { id: "pi-dec-surface" } } },
    });
    const [listed, ...rest] = await h.external();
    expect(rest).toEqual([]);
    expect(listed).toMatchObject({
      id: "ext:pi-decision:pi-dec-surface",
      kind: "question",
      holder: "root",
      status: "open",
      external: true,
      externalRecord: { system: "pi-decision", id: "pi-dec-surface" },
      raisedBy: { runId: id, sessionId: "child-pi-sess-7" },
    });
    expect(String(listed!.title)).toBe("worker: Pick DB");
    await expectNoStoredDecision(h.store);
  };

  const expectCleared = async (h: ReturnType<typeof start>, id: string): Promise<void> => {
    await waitFor(async () => h.status(id).blockedOn === undefined && (await h.external()).length === 0);
    expect(h.manager.list().find((run) => run.id === id)).not.toHaveProperty("blockedOn");
    await expectNoStoredDecision(h.store);
  };

  it("clears when the parent settles the question", async () => {
    let settle: ((result: unknown) => void) | undefined;
    const h = start(() => new Promise((resolve) => { settle = resolve; }));
    const handle = await h.manager.spawn({ name: "worker", task: "ASK", transport: "process", holdQuestions: true });
    await expectOpen(h, handle.id);

    settle!({ status: "answered", decisionId: h.seen[0]!.decision.id, answer: { text: "done" } });
    await expectCleared(h, handle.id);

    await h.manager.steer(handle.id, "FINISH");
    expect((await h.manager.wait(handle.id)).status).toBe("completed");
  }, 30_000);

  it("clears when the child withdraws the question", async () => {
    const h = start((input) => ({ status: "dismissed", decisionId: input.decision.id }));
    const handle = await h.manager.spawn({ name: "worker", task: "ASK", transport: "process", holdQuestions: true });
    await expectOpen(h, handle.id);

    await h.manager.steer(handle.id, "WITHDRAW");
    await expectCleared(h, handle.id);

    await h.manager.steer(handle.id, "FINISH");
    expect((await h.manager.wait(handle.id)).status).toBe("completed");
  }, 30_000);

  it("clears when the run is stopped", async () => {
    const h = start((input) => ({ status: "dismissed", decisionId: input.decision.id }));
    const handle = await h.manager.spawn({ name: "worker", task: "ASK", transport: "process", holdQuestions: true });
    await expectOpen(h, handle.id);

    await h.manager.stop(handle.id);
    await expectCleared(h, handle.id);
    expect(h.status(handle.id).status).toBe("stopped");
  }, 30_000);
});

describe("external-record question through the session runtime", () => {
  it("shows the ask in agents.status and decisions.list includeExternal, and clears it on withdraw", async () => {
    const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-ext-runtime-")));
    roots.push(cwd);
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(cwd, "agent"));
    vi.stubEnv("PI_FABRIC_PROJECT_ROOT", cwd);
    vi.stubEnv("PI_FABRIC_PI_BINARY", path.resolve("tests/fixtures/fake-pi-rpc-question-external-admitted.mjs"));
    const models = [{ provider: "provider", id: "visible", name: "Visible" }];
    process.env.FAKE_PI_MODE = "external";
    process.env.FAKE_PI_EXTERNAL_ID = "pi-dec-runtime";
    const pi = {
      events: { emit: vi.fn() },
      getThinkingLevel: vi.fn(() => "off"),
      sendMessage: vi.fn(),
    } as unknown as ExtensionAPI;
    const context = {
      cwd,
      hasUI: false,
      isProjectTrusted: () => true,
      isIdle: () => true,
      hasPendingMessages: () => false,
      model: models[0],
      modelRegistry: { getAvailable: () => models, find: () => models[0], getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }) },
      sessionManager: {
        getSessionId: () => "ext-runtime-session",
        getSessionFile: () => undefined,
        getBranch: () => [],
        getLeafId: () => undefined,
      },
      ui: { setStatus: vi.fn(), notify: vi.fn() },
    } as unknown as ExtensionContext;
    const config = normalizeFabricConfig({
      mcp: { enabled: false, cache: { enabled: false } },
      mesh: { enabled: true },
      agents: { enabled: true, runner: "pi", childQuestions: "route", childQuestionTimeoutMs: 30_000 },
      residency: { enabled: false },
      prewalk: { enabled: false, alwaysRearm: false },
      approvals: { read: "allow", write: "allow" },
    });
    const fixture = path.join(cwd, "unused.mjs");
    fs.writeFileSync(fixture, "export default {};");
    const runtime = new FabricRuntimeState(pi, new CapturedToolCatalog(), {
      paths: { extension: fixture, worker: path.resolve("src/worker.ts"), residentHost: fixture, skills: cwd },
    });
    try {
      await runtime.initialize(context, config);
      const invocation = {
        cwd,
        signal: undefined,
        parentToolCallId: "ext-surface",
        nestedToolCallId: "ext-surface-nested",
        extensionContext: context,
        update() {},
        approve: async () => {},
        audits: [],
        maxResultChars: 100_000,
      };
      const call = (ref: string, args: Record<string, unknown>): Promise<any> =>
        runtime.registry.invoke(ref, args, invocation as never);
      const handle = await call("agents.spawn", { name: "worker", task: "ASK", transport: "process", holdQuestions: true });
      const listArgs = { status: "open", holder: "root", includeExternal: true };

      await waitFor(async () => (await call("agents.status", { id: handle.id })).blockedOn?.externalQuestion !== undefined);
      expect((await call("agents.status", { id: handle.id })).blockedOn.externalQuestion).toMatchObject({
        requestId: "ext-1",
        externalRecord: { system: "pi-decision", id: "pi-dec-runtime" },
        hold: true,
      });
      expect(await call("decisions.list", { status: "open", holder: "root" })).toEqual([]);
      expect((await call("decisions.list", listArgs)).map((record: { id: string }) => record.id))
        .toEqual(["ext:pi-decision:pi-dec-runtime"]);
      expect(await runtime.decisionStore()!.list()).toEqual([]);

      await runtime.agents.steer(handle.id, "WITHDRAW");
      await waitFor(async () =>
        (await call("agents.status", { id: handle.id })).blockedOn === undefined &&
        (await call("decisions.list", listArgs)).length === 0);
      expect(await runtime.decisionStore()!.list()).toEqual([]);
      await runtime.agents.stop(handle.id);
    } finally {
      await runtime.shutdown();
    }
  }, 30_000);
});

