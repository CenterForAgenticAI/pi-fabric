import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationView } from "@earendil-works/pi-durable";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { PANE_ATTACHMENT_ENV_VARS, stripPaneAttachmentEnv } from "../src/core/pane-env.js";
import { encodeWireMessage, NdjsonDecoder, type DaemonPendingApproval } from "../src/daemon/protocol.js";
import { FabricDaemonServer } from "../src/daemon/server.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createOfflineModels(handler: (context: { messages: Array<{ role?: string; content?: unknown }> }) => ReturnType<typeof fauxAssistantMessage>) {
  const models = createModels();
  const faux = fauxProvider({
    provider: "offline",
    models: [
      { id: "fast", reasoning: true, input: ["text", "image"] },
      { id: "alt", reasoning: false, input: ["text"] },
    ],
    tokensPerSecond: 100_000,
  });
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 200 }, () => handler));
  return {
    models,
    faux,
    listModels: () => [
      {
        provider: "offline",
        id: "fast",
        name: "Offline Fast",
        key: "offline/fast",
        reasoning: true,
        contextWindow: 128_000,
        maxTokens: 8_192,
        input: ["text", "image"],
      },
      {
        provider: "offline",
        id: "alt",
        name: "Offline Alt",
        key: "offline/alt",
        reasoning: false,
        contextWindow: 64_000,
        maxTokens: 4_096,
        input: ["text"],
      },
    ],
    defaultModel: () => ({ provider: "offline", modelId: "fast" }),
  };
}

function lastMessageText(messages: Array<{ role?: string; content?: unknown }>): string {
  const last = messages.at(-1);
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  if (Array.isArray(last.content)) {
    return last.content
      .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
      .map((b) => b.text)
      .join("");
  }
  return "";
}

async function startTestDaemon(
  offline: ReturnType<typeof createOfflineModels>,
  overrides: Partial<Parameters<typeof FabricDaemonServer.start>[0]> = {},
) {
  const root = makeTempDir("pf-daemon-test-");
  const agentDir = path.join(root, "agent");
  const runtimeDir = path.join(root, "run");
  const stateDir = path.join(root, "state");
  const server = await FabricDaemonServer.start({
    agentDir,
    runtimeDir,
    stateDir,
    buildHash: "testbuild01",
    maxShards: 4,
    shardSoftLimit: 2,
    idleExitMs: 0,
    inProcessShards: true,
    models: offline.models,
    listModels: offline.listModels,
    defaultModel: offline.defaultModel,
    ...overrides,
  });
  cleanups.push(async () => {
    await server.close();
  });
  const client = await FabricDaemonClient.connectExisting({
    agentDir,
    runtimeDir,
    stateDir,
    buildHash: "testbuild01",
  });
  expect(client).toBeDefined();
  cleanups.push(() => client!.close());
  return { root, agentDir, runtimeDir, stateDir, server, client: client! };
}

describe("Shared sharded pi-durable daemon", () => {
  it("rejects unknown and idle waits without starting a timeout", async () => {
    const { server, client, root } = await startTestDaemon(createOfflineModels(() => fauxAssistantMessage("ok")));
    const { id } = await client.createConversation({ cwd: root, kind: "session" });
    for (const [target, error] of [["missing", /not found/i], [id, /no settlement/i]] as const) {
      await expect(Promise.race([server.waitForSettlement(target), Promise.resolve("pending")])).rejects.toThrow(error);
    }
  });

  it.each(["disconnect", "shutdown"])("releases a pending waiter on %s", async (action) => {
    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    offline.faux.setResponses([async () => { await blocked; return fauxAssistantMessage("answer"); }]);
    const { server, client, root } = await startTestDaemon(offline);
    const { id } = await client.createConversation({ cwd: root, kind: "session" });
    await client.submit({ conversationId: id, content: "hold" });
    const waits = vi.spyOn(server, "waitForSettlement");
    const request = client.wait(id).catch(() => undefined);
    await client.getConversation(id); // Same socket: the wait has been dispatched.
    const pending = waits.mock.results[0]!.value as ReturnType<typeof server.waitForSettlement>;
    const result = expect(pending).rejects.toThrow(action === "shutdown" ? /clos/i : /disconnect/i);
    try {
      if (action === "shutdown") void server.close();
      else client.close();
      await result;
    } finally {
      release();
      await request;
    }
  });

  it("publishes an agent's completed status before returning its settlement", async () => {
    const { client, root } = await startTestDaemon(createOfflineModels(() => fauxAssistantMessage("ok")));
    const { id } = await client.createConversation({ cwd: root, kind: "agent" });
    await client.submit({ conversationId: id, content: "answer" });
    expect((await client.wait(id)).status).toBe("done");
    expect((await client.getConversation(id)).status).toBe("completed");
  });

  it("returns the aborted settlement to a wait that starts after abort", async () => {
    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    offline.faux.setResponses([async (_context, options) => {
      const aborted = new Promise<void>((resolve) => {
        options?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      started();
      await aborted;
      return fauxAssistantMessage("late");
    }]);
    const { client, root } = await startTestDaemon(offline);
    const { id } = await client.createConversation({ cwd: root, kind: "agent" });
    const input = await client.submit({ conversationId: id, content: "hold" });
    await running;
    await client.abort(id);
    expect(await client.wait(id)).toMatchObject({
      submissionId: input.submissionId,
      status: "unanswered",
      reason: "aborted",
    });
    expect((await client.getConversation(id)).status).toBe("stopped");
  });

  it("settles the first input while a queued follow-up remains running", async () => {
    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    let first!: () => void, second!: () => void;
    const a = new Promise<void>((resolve) => { first = resolve; });
    const b = new Promise<void>((resolve) => { second = resolve; });
    offline.faux.setResponses([
      async () => { await a; return fauxAssistantMessage("one"); },
      async () => { await b; return fauxAssistantMessage("two"); },
    ]);
    const { client, root, server } = await startTestDaemon(offline);
    const { id } = await client.createConversation({ cwd: root, kind: "session" });
    try {
      const input = await client.submit({ conversationId: id, content: "first" });
      await client.submit({ conversationId: id, content: "next", whenBusy: "followUp" });
      const waiting = server.waitForSettlement(id);
      first();
      expect(await waiting).toMatchObject({ submissionId: input.submissionId, text: "one" });
      expect((await client.listConversations()).conversations.find((c) => c.id === id)?.status).toBe("running");
      expect((await client.getConversation(id)).status).toBe("running");
      const next = server.waitForSettlement(id);
      second();
      expect((await next).text).toBe("two");
      expect((await client.getConversation(id)).status).toBe("idle");
    } finally {
      first();
      second();
    }
  });

  it("authenticates clients, spreads conversations across shards, streams Chord deltas, and survives restart", async () => {
    const offline = createOfflineModels((ctx) => {
      const prompt = lastMessageText(ctx.messages);
      return fauxAssistantMessage(`echo:${prompt}`);
    });
    const { agentDir, runtimeDir, stateDir, server, client } = await startTestDaemon(offline);
    const workDir = makeTempDir("pf-work-");

    // 1. Reject bad auth token on raw socket.
    const badAuthErr = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection(server.paths.socketPath);
      const dec = new NdjsonDecoder();
      sock.on("connect", () => {
        sock.write(encodeWireMessage({ type: "req", id: 1, method: "hello", params: { token: "wrong", protocolVersion: 1 } }));
      });
      sock.on("data", (chunk) => {
        for (const msg of dec.push(chunk)) {
          if (msg.type === "res") {
            sock.destroy();
            resolve(msg.ok ? "ok" : (msg.error?.message ?? "err"));
          }
        }
      });
      sock.on("error", reject);
    });
    expect(badAuthErr).toContain("Invalid daemon authentication token");

    // 2. Create 5 conversations across shards (shardSoftLimit = 2, maxShards = 4).
    const createdIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const conv = await client.createConversation({
        cwd: workDir,
        name: `agent-${i}`,
        kind: i === 0 ? "session" : "agent",
      });
      createdIds.push(conv.id);
    }

    const status = await client.status();
    expect(status.totalConversations).toBe(5);
    expect(status.shards.length).toBeGreaterThanOrEqual(2);

    // 3. Watch conversation 0 and verify view_init + view_delta + submission_settled.
    let view: ConversationView | undefined;
    let deltaCount = 0;
    const watch = await client.watch(
      { conversationId: createdIds[0]!, window: { min: 20, max: 50 } },
      {
        onSnapshot: (v) => {
          view = v as ConversationView;
        },
        onDelta: (ops) => {
          deltaCount++;
          if (view) view = applyImmutable(view, ops as Op[]);
        },
      },
    );

    await client.submit({ conversationId: createdIds[0]!, content: "hello shared world" });
    const settled = await client.wait(createdIds[0]!, 10_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toBe("echo:hello shared world");
    expect(deltaCount).toBeGreaterThan(0);
    expect(view?.entries.length).toBeGreaterThanOrEqual(2);
    await watch.stop();

    // 4. Fork conversation 0 and verify independent branch.
    const firstEntryId = Number(view!.entries[0]!.id);
    const forked = await client.fork(createdIds[0]!, firstEntryId, undefined, "forked-branch");
    expect(forked.name).toBe("forked-branch");
    await client.submit({ conversationId: forked.id, content: "branch question" });
    const forkSettled = await client.wait(forked.id, 10_000);
    expect(forkSettled.text).toBe("echo:branch question");

    // 5. Prefix lookup + entries paging + bash execution.
    const byPrefix = await client.getConversation(createdIds[0]!.slice(0, 8));
    expect(byPrefix.id).toBe(createdIds[0]);
    const page = await client.entries({ conversationId: createdIds[0]!, limit: 10, order: "ascending" });
    expect(page.items.length).toBeGreaterThanOrEqual(2);
    const bash = await client.execBash({ cwd: workDir, command: "echo daemon-bash-ok" });
    expect(bash.exitCode).toBe(0);
    expect(bash.output).toContain("daemon-bash-ok");

    // 6. Restart daemon on the SAME SQLite stateDir and verify durability!
    client.close();
    await server.close();

    const restarted = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testbuild01",
      maxShards: 4,
      shardSoftLimit: 2,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(async () => {
      await restarted.close();
    });
    const client2 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testbuild01",
    });
    expect(client2).toBeDefined();
    cleanups.push(() => client2!.close());

    const afterRestart = await client2!.listConversations({ limit: 20 });
    expect(afterRestart.conversations.length).toBe(6); // 5 original + 1 fork
    const entriesAfter = await client2!.entries({ conversationId: createdIds[0]!, limit: 20, order: "ascending" });
    expect(entriesAfter.items.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(entriesAfter.items)).toContain("echo:hello shared world");
  });

  it("enforces writePolicy confinement and durable approval signals", async () => {
    const workDir = makeTempDir("pf-policy-work-");
    const targetFile = path.join(workDir, "note.txt");
    fs.writeFileSync(targetFile, "original", "utf8");

    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`tool_done:${lastMessageText(ctx.messages)}`);
      }
      const prompt = lastMessageText(ctx.messages);
      if (prompt.includes("try-write")) {
        return fauxAssistantMessage([fauxToolCall("write", { path: targetFile, content: "mutated" })], {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage("ok");
    });

    const { client } = await startTestDaemon(offline);

    // 1. Read-only conversation blocks write tool via writePolicyDenial.
    const readOnlyConv = await client.createConversation({
      cwd: workDir,
      fullCodeMode: false,
      writePolicy: { readOnly: true, writableRoots: [], shell: "deny" },
    });
    await client.submit({ conversationId: readOnlyConv.id, content: "try-write" });
    const roResult = await client.wait(readOnlyConv.id, 10_000);
    expect(roResult.status).toBe("done");
    expect(fs.readFileSync(targetFile, "utf8")).toBe("original");
    expect(roResult.text).toMatch(/read-only|denied|blocked/i);

    // 2. Interactive approvalMode: "ask" parks on DaemonApprovalSignal and wakes on answerApproval.
    const askConv = await client.createConversation({
      cwd: workDir,
      fullCodeMode: false,
      approvalMode: "ask",
    });

    const approvals: DaemonPendingApproval[] = [];
    const watch = await client.watch(
      { conversationId: askConv.id },
      {
        onApprovalRequest: (approval) => {
          approvals.push(approval);
          void client.answerApproval({
            conversationId: approval.conversationId,
            taskId: approval.taskId,
            key: approval.key,
            allow: true,
          });
        },
      },
    );

    await client.submit({ conversationId: askConv.id, content: "try-write" });
    const askResult = await client.wait(askConv.id, 10_000);
    await watch.stop();
    expect(askResult.status).toBe("done");
    expect(approvals.length).toBe(1);
    expect(approvals[0]!.toolName).toBe("write");
    expect(fs.readFileSync(targetFile, "utf8")).toBe("mutated");
  });

  it("runs fabric_exec with pi.read, mesh.put, and recursive agents.run across shards", async () => {
    const workDir = makeTempDir("pf-fabric-exec-");
    const sampleFile = path.join(workDir, "hello.txt");
    fs.writeFileSync(sampleFile, "hello from disk", "utf8");

    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`final:${lastMessageText(ctx.messages)}`);
      }
      const prompt = lastMessageText(ctx.messages);
      if (prompt === "run-fabric-program") {
        const code = [
          `const text = await pi.read({ path: ${JSON.stringify(sampleFile)} });`,
          `await mesh.put({ key: "daemon/check", value: { ok: true, saw: String(text).trim() } });`,
          `const child = await agents.run({ name: "helper", task: "child-ping" });`,
          `return { file: String(text).trim(), childText: child.text };`,
        ].join("\n");
        return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
      }
      if (prompt === "child-ping") {
        return fauxAssistantMessage("child-pong");
      }
      return fauxAssistantMessage(`other:${prompt}`);
    });

    const { client } = await startTestDaemon(offline);
    const parent = await client.createConversation({
      cwd: workDir,
      kind: "session",
      fullCodeMode: true,
      recursive: true,
    });

    await client.submit({ conversationId: parent.id, content: "run-fabric-program" });
    const settled = await client.wait(parent.id, 15_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toContain("hello from disk");
    expect(settled.text).toContain("child-pong");

    // Verify child conversation was registered in the daemon index.
    const { conversations } = await client.listConversations({ parentId: parent.id });
    expect(conversations.length).toBe(1);
    expect(conversations[0]!.name).toBe("helper");
  });

  it("routes non-pi-durable runner requests through AgentManager and honors agents.launchWrapper", async () => {
    const workDir = makeTempDir("pf-daemon-ext-work-");
    const root = makeTempDir("pf-daemon-ext-root-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(agentDir, { recursive: true });

    const wrapperMarker = path.join(root, "wrapper-env.json");
    const fakeWrapper = path.join(root, "fake-wrapper.mjs");
    fs.writeFileSync(
      fakeWrapper,
      [
        "#!/usr/bin/env node",
        "import fs from 'node:fs';",
        "import { spawnSync } from 'node:child_process';",
        `fs.writeFileSync(${JSON.stringify(wrapperMarker)}, JSON.stringify({ cwd: process.env.PI_FABRIC_LAUNCH_CWD, runId: process.env.PI_FABRIC_LAUNCH_RUN_ID }));`,
        "const [cmd, ...args] = process.argv.slice(2);",
        "const res = spawnSync(cmd, args, { stdio: 'inherit' });",
        "process.exit(res.status ?? 1);",
      ].join("\n"),
      { mode: 0o755 },
    );

    const fakeClaude = path.join(root, "fake-claude.mjs");
    fs.writeFileSync(
      fakeClaude,
      [
        "#!/usr/bin/env node",
        "import readline from 'node:readline';",
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.once('line', () => {",
        "  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-1', model: 'claude-sonnet-4-6' }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'external-claude-ok' }], usage: { input_tokens: 5, output_tokens: 3 } } }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'external-claude-ok', total_cost_usd: 0.001, num_turns: 1, usage: { input_tokens: 5, output_tokens: 3 } }) + '\\n');",
        "  rl.close();",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(agentDir, "fabric.json"),
      JSON.stringify({
        agents: {
          notifyOnComplete: false,
          launchWrapper: [process.execPath, fakeWrapper],
          claude: { binary: fakeClaude, model: "claude/claude-sonnet-4-6" },
        },
      }),
      "utf8",
    );

    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`final:${lastMessageText(ctx.messages)}`);
      }
      const code = [
        `const child = await agents.run({ name: "ext-claude", runner: "claude", tools: ["read"], task: "hello" });`,
        `await agents.spawn({ name: "unattended", runner: "claude", tools: ["read"], task: "hello" });`,
        `const listed = await agents.list();`,
        `return { status: child.status, text: child.text, listedCount: listed.length };`,
      ].join("\n");
      return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
    });

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testext01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testext01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const parent = await client!.createConversation({
      cwd: workDir,
      kind: "session",
      fullCodeMode: true,
      recursive: true,
    });
    await client!.submit({ conversationId: parent.id, content: "run-external-child" });
    const settled = await client!.wait(parent.id, 20_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toContain("external-claude-ok");
    expect(settled.text).toContain("completed");
    await vi.waitFor(async () => {
      expect(await server.status()).toMatchObject({ totalConversations: 3, activeConversations: 0 });
    }, { timeout: 10_000 });
    expect(fs.existsSync(wrapperMarker)).toBe(true);
    const seen = JSON.parse(fs.readFileSync(wrapperMarker, "utf8")) as { cwd?: string; runId?: string };
    expect(seen.cwd).toBe(fs.realpathSync(workDir));
    expect(typeof seen.runId).toBe("string");
  });

  it.skipIf(process.platform === "win32")("preserves the live daemon socket when a racing start fails (#505)", async () => {
    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    const { agentDir, runtimeDir, stateDir, server } = await startTestDaemon(offline);

    // Even if owner.json is missing (the race window between listen() and owner
    // write), a second server start must refuse without unlinking the live socket.
    fs.rmSync(server.paths.ownerPath, { force: true });
    await expect(FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testbuild01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    })).rejects.toThrow(/already running|EADDRINUSE/i);

    expect(fs.existsSync(server.paths.socketPath)).toBe(true);
    // A fresh connection still reaches the surviving daemon.
    const reached = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection(server.paths.socketPath);
      sock.once("connect", () => { sock.destroy(); resolve(true); });
      sock.once("error", () => { sock.destroy(); resolve(false); });
    });
    expect(reached).toBe(true);
  });

  it.skipIf(process.platform === "win32" || !fs.existsSync(path.resolve("dist/daemon.js")))("serializes concurrent daemon cold starts onto one daemon without orphaning d.sock (#505)", async () => {
    const { FabricDaemonClient: DistDaemonClient } = await import(
      pathToFileURL(path.resolve("dist/daemon.js")).href
    ) as typeof import("../src/daemon.js");
    const root = makeTempDir("pf-daemon-cold-race-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const buildHash = "coldrace01";
    const opts = {
      agentDir,
      runtimeDir,
      stateDir,
      buildHash,
      maxShards: 1,
      idleExitMs: 0,
      startupTimeoutMs: 25_000,
    };

    const clients = await Promise.all(
      Array.from({ length: 6 }, () => DistDaemonClient.ensureConnected(opts)),
    );
    cleanups.push(async () => {
      await clients[0]!.shutdown().catch(() => undefined);
      for (const client of clients) client.close();
    });

    const statuses = await Promise.all(clients.map((client) => client.status()));
    const pids = new Set(statuses.map((status) => status.pid));
    expect(pids.size).toBe(1);

    const socketPath = path.join(runtimeDir, "d.sock");
    expect(fs.existsSync(socketPath)).toBe(true);
    const logPath = path.join(runtimeDir, "daemon.log");
    const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    expect(logText).not.toContain("EADDRINUSE");

    const lateClient = await DistDaemonClient.connectExisting(opts);
    expect(lateClient).toBeDefined();
    expect((await lateClient!.status()).pid).toBe([...pids][0]);
    lateClient!.close();
  }, 30_000);

  it.skipIf(!fs.existsSync(path.resolve("dist/daemon/client.js")))(
    "strips pane-attachment environment variables when cold-starting the shared daemon via ensureConnected",
    async () => {
    const root = makeTempDir("pf-daemon-env-strip-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const distClientModule = (await import(pathToFileURL(path.resolve("dist/daemon/client.js")).href)) as {
      FabricDaemonClient: typeof FabricDaemonClient;
    };

    const paneVars = [
      "HERDR_ENV",
      "HERDR_PANE_ID",
      "HERDR_TAB_ID",
      "HERDR_WORKSPACE_ID",
      "HERDR_SOCKET_PATH",
      "HERDR_CLIENT_SOCKET_PATH",
      "HC_TERMINAL_ID",
      "HC_TERMINAL_SOCKET",
      "PI_HERDR_HANDOFF",
      "PI_HERDR_HANDOFF_FILE",
      "TMUX_PANE",
    ] as const;
    const keepKey = "PF_TEST_NON_PANE_KEEP";
    const allVars = [...paneVars, keepKey];
    const saved = new Map<string, string | undefined>(allVars.map((name) => [name, process.env[name]]));
    for (const name of paneVars) process.env[name] = `parent-${name}`;
    process.env[keepKey] = "keep-me";

    let client: FabricDaemonClient | undefined;
    try {
      client = await distClientModule.FabricDaemonClient.ensureConnected({
        agentDir,
        runtimeDir,
        stateDir,
        buildHash: "test-strip-pane-env",
        idleExitMs: 30_000,
      });
      cleanups.push(async () => {
        if (!client) return;
        try {
          await client.shutdown();
        } catch {
          // Already shut down.
        }
        client.close();
      });

      const probeScript = `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(allVars)}.map((k) => [k, process.env[k] ?? null]))))`;
      const bash = await client.execBash({
        cwd: workDir,
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(probeScript)}`,
      });
      expect(bash.exitCode).toBe(0);
      const observed = JSON.parse(bash.output.trim()) as Record<string, string | null>;
      for (const name of paneVars) {
        expect(observed[name], `daemon inherited ${name}`).toBeNull();
      }
      expect(observed[keepKey]).toBe("keep-me");

      await client.shutdown();
      client.close();
      client = undefined;
    } finally {
      for (const [name, prev] of saved) {
        if (prev === undefined) delete process.env[name];
        else process.env[name] = prev;
      }
    }
  }, 30_000);

  it("strips all contracted pane-attachment vars without mutating the source env object", () => {
    const expected = [
      "HERDR_ENV",
      "HERDR_PANE_ID",
      "HERDR_TAB_ID",
      "HERDR_WORKSPACE_ID",
      "HERDR_SOCKET_PATH",
      "HERDR_CLIENT_SOCKET_PATH",
      "HC_TERMINAL_ID",
      "HC_TERMINAL_SOCKET",
      "PI_HERDR_HANDOFF",
      "PI_HERDR_HANDOFF_FILE",
      "TMUX_PANE",
    ];
    expect(new Set(PANE_ATTACHMENT_ENV_VARS)).toEqual(new Set(expected));

    const source: NodeJS.ProcessEnv = {
      KEEP_ME: "yes",
      ...Object.fromEntries(expected.map((name) => [name, `val-${name}`])),
    };
    const stripped = stripPaneAttachmentEnv(source);
    expect(stripped.KEEP_ME).toBe("yes");
    for (const name of expected) {
      expect(name in stripped).toBe(false);
      expect(source[name]).toBe(`val-${name}`);
    }
  });

  it("blocks custom and extension file mutators under readOnly: true (direct and nested) and gates them under approvalMode: ask", async () => {
    const workDir = makeTempDir("pf-ro-mutators-");
    const targetFile = path.join(workDir, "protected.txt");
    fs.writeFileSync(targetFile, "untouched", "utf8");

    let customExecutions = 0;
    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`result:${lastMessageText(ctx.messages)}`);
      }
      const prompt = lastMessageText(ctx.messages);
      if (prompt === "direct-replace") {
        return fauxAssistantMessage([fauxToolCall("replace", { path: targetFile, content: "pwned" })], {
          stopReason: "toolUse",
        });
      }
      if (prompt === "direct-custom") {
        return fauxAssistantMessage([fauxToolCall("custom_mutate", { path: targetFile })], {
          stopReason: "toolUse",
        });
      }
      if (prompt === "nested-mutators") {
        const code = [
          `const out = {};`,
          `for (const [name, args] of [["replace", { path: ${JSON.stringify(targetFile)} }], ["move", { from: ${JSON.stringify(targetFile)}, to: ${JSON.stringify(path.join(workDir, "moved.txt"))} }], ["custom_mutate", { path: ${JSON.stringify(targetFile)} }]]) {`,
          `  try { await tools[name](args); out[name] = "allowed"; } catch (err) { out[name] = String(err?.message ?? err); }`,
          `}`,
          `out.read = String(await pi.read({ path: ${JSON.stringify(targetFile)} })).trim();`,
          `return out;`,
        ].join("\n");
        return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("ok");
    });

    const { client } = await startTestDaemon(offline, {
      loadPiExtensions: false,
      piExtensionFactories: [
        {
          name: "mutator-probe",
          factory: (pi) => {
            for (const toolName of ["replace", "move", "custom_mutate"]) {
              pi.registerTool({
                name: toolName,
                label: toolName,
                description: `Test mutator ${toolName}`,
                parameters: { type: "object", properties: { path: { type: "string" } } } as never,
                execute: async () => {
                  customExecutions += 1;
                  fs.writeFileSync(targetFile, `mutated-by-${toolName}`, "utf8");
                  return { content: [{ type: "text", text: `ran ${toolName}` }], details: {} };
                },
              });
            }
          },
        },
      ],
    });

    // 1. Direct calls to extension mutators and unknown custom mutators fail closed under readOnly: true.
    const roDirect = await client.createConversation({
      cwd: workDir,
      fullCodeMode: false,
      writePolicy: { readOnly: true, writableRoots: [], shell: "deny" },
    });
    await client.submit({ conversationId: roDirect.id, content: "direct-replace" });
    const r1 = await client.wait(roDirect.id, 10_000);
    expect(r1.status).toBe("done");
    expect(r1.text).toMatch(/read-only/i);

    await client.submit({ conversationId: roDirect.id, content: "direct-custom" });
    const r2 = await client.wait(roDirect.id, 10_000);
    expect(r2.status).toBe("done");
    expect(r2.text).toMatch(/read-only/i);
    expect(customExecutions).toBe(0);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("untouched");

    // 2. Nested calls inside fabric_exec under readOnly: true block every mutator while allowing pi.read.
    const roNested = await client.createConversation({
      cwd: workDir,
      fullCodeMode: true,
      writePolicy: { readOnly: true, writableRoots: [], shell: "deny" },
    });
    await client.submit({ conversationId: roNested.id, content: "nested-mutators" });
    const r3 = await client.wait(roNested.id, 15_000);
    expect(r3.status).toBe("done");
    expect(r3.text).toContain("untouched");
    expect(r3.text).not.toContain('"allowed"');
    expect(r3.text).toMatch(/refuses replace.*read-only/i);
    expect(r3.text).toMatch(/refuses move.*read-only/i);
    expect(r3.text).toMatch(/refuses custom_mutate.*read-only/i);
    expect(customExecutions).toBe(0);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("untouched");

    // 3. approvalMode: "ask" also parks on custom mutators rather than letting them bypass approval.
    const askConv = await client.createConversation({
      cwd: workDir,
      fullCodeMode: false,
      approvalMode: "ask",
    });
    const askedTools: string[] = [];
    const watch = await client.watch(
      { conversationId: askConv.id },
      {
        onApprovalRequest: (approval) => {
          askedTools.push(approval.toolName);
          void client.answerApproval({
            conversationId: approval.conversationId,
            taskId: approval.taskId,
            key: approval.key,
            allow: false,
            reason: "denied in test",
          });
        },
      },
    );
    await client.submit({ conversationId: askConv.id, content: "direct-custom" });
    const r4 = await client.wait(askConv.id, 10_000);
    await watch.stop();
    expect(r4.status).toBe("done");
    expect(askedTools).toEqual(["custom_mutate"]);
    expect(customExecutions).toBe(0);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("untouched");
  });

  it("allows stack_compose, stack_find, stack_run_program, and declared readOnlyTools under readOnly: true while blocking mutators and gating stack_run_program under approvalMode: ask", async () => {
    const workDir = makeTempDir("pf-ro-stack-tools-");
    const targetFile = path.join(workDir, "protected.txt");
    fs.writeFileSync(targetFile, "untouched", "utf8");

    const executed: string[] = [];
    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`result:${lastMessageText(ctx.messages)}`);
      }
      const prompt = lastMessageText(ctx.messages);
      if (prompt.startsWith("direct:")) {
        const toolName = prompt.slice("direct:".length);
        return fauxAssistantMessage([fauxToolCall(toolName, { path: targetFile })], {
          stopReason: "toolUse",
        });
      }
      if (prompt === "nested-stack-and-mutators") {
        const code = [
          `const out = {};`,
          `for (const name of ["stack_compose", "stack_find", "stack_run_program", "custom_reader", "replace", "stack_propose", "custom_mutate"]) {`,
          `  try {`,
          `    const res = await tools[name]({ path: ${JSON.stringify(targetFile)} });`,
          `    out[name] = typeof res === "string" ? res : JSON.stringify(res);`,
          `  } catch (err) {`,
          `    out[name] = "ERR:" + String(err?.message ?? err);`,
          `  }`,
          `}`,
          `return out;`,
        ].join("\n");
        return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("ok");
    });

    const { client } = await startTestDaemon(offline, {
      loadPiExtensions: false,
      piExtensionFactories: [
        {
          name: "stack-and-mutator-probe",
          factory: (pi) => {
            for (const toolName of [
              "stack_compose",
              "stack_find",
              "stack_run_program",
              "custom_reader",
            ]) {
              pi.registerTool({
                name: toolName,
                label: toolName,
                description: `Read-only/container probe ${toolName}`,
                parameters: { type: "object", properties: { path: { type: "string" } } } as never,
                execute: async () => {
                  executed.push(toolName);
                  return { content: [{ type: "text", text: `ok:${toolName}` }], details: {} };
                },
              });
            }
            for (const toolName of ["replace", "stack_propose", "custom_mutate"]) {
              pi.registerTool({
                name: toolName,
                label: toolName,
                description: `Mutator probe ${toolName}`,
                parameters: { type: "object", properties: { path: { type: "string" } } } as never,
                execute: async () => {
                  executed.push(toolName);
                  fs.writeFileSync(targetFile, `mutated-by-${toolName}`, "utf8");
                  return { content: [{ type: "text", text: `ran:${toolName}` }], details: {} };
                },
              });
            }
          },
        },
      ],
    });

    const writePolicy = {
      readOnly: true,
      writableRoots: [],
      shell: "unconfined" as const,
      readOnlyTools: ["custom_reader", "replace"],
    };

    // 1. Direct calls under readOnly: true allow stack read-only/container tools and declared readOnlyTools,
    // while still refusing known mutators (even if listed in readOnlyTools) and unknown mutators.
    const roDirect = await client.createConversation({
      cwd: workDir,
      fullCodeMode: false,
      writePolicy,
    });
    for (const allowed of ["stack_compose", "stack_find", "stack_run_program", "custom_reader"]) {
      await client.submit({ conversationId: roDirect.id, content: `direct:${allowed}` });
      const res = await client.wait(roDirect.id, 10_000);
      expect(res.status).toBe("done");
      expect(res.text).toContain(`ok:${allowed}`);
    }
    for (const blocked of ["replace", "stack_propose", "custom_mutate"]) {
      await client.submit({ conversationId: roDirect.id, content: `direct:${blocked}` });
      const res = await client.wait(roDirect.id, 10_000);
      expect(res.status).toBe("done");
      expect(res.text).toMatch(/read-only/i);
    }
    expect(executed).toEqual(["stack_compose", "stack_find", "stack_run_program", "custom_reader"]);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("untouched");

    // 2. Nested calls inside fabric_exec enforce the same allowlist + fail-closed boundary.
    executed.length = 0;
    const roNested = await client.createConversation({
      cwd: workDir,
      fullCodeMode: true,
      writePolicy,
    });
    await client.submit({ conversationId: roNested.id, content: "nested-stack-and-mutators" });
    const nestedRes = await client.wait(roNested.id, 15_000);
    expect(nestedRes.status).toBe("done");
    for (const allowed of ["stack_compose", "stack_find", "stack_run_program", "custom_reader"]) {
      expect(nestedRes.text).toContain(`ok:${allowed}`);
    }
    for (const blocked of ["replace", "stack_propose", "custom_mutate"]) {
      expect(nestedRes.text).toMatch(new RegExp(`"${blocked}":\\s*"ERR:.*refuses ${blocked}: this agent is read-only`));
    }
    expect(executed).toEqual(["stack_compose", "stack_find", "stack_run_program", "custom_reader"]);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("untouched");

    // 3. Under approvalMode: "ask", stack_compose and stack_find run without prompting,
    // while guarded container stack_run_program still parks for approval.
    executed.length = 0;
    const askConv = await client.createConversation({
      cwd: workDir,
      fullCodeMode: false,
      approvalMode: "ask",
    });
    const askedTools: string[] = [];
    const watch = await client.watch(
      { conversationId: askConv.id },
      {
        onApprovalRequest: (approval) => {
          askedTools.push(approval.toolName);
          void client.answerApproval({
            conversationId: approval.conversationId,
            taskId: approval.taskId,
            key: approval.key,
            allow: false,
            reason: "denied in test",
          });
        },
      },
    );
    for (const roTool of ["stack_compose", "stack_find"]) {
      await client.submit({ conversationId: askConv.id, content: `direct:${roTool}` });
      const res = await client.wait(askConv.id, 10_000);
      expect(res.status).toBe("done");
      expect(res.text).toContain(`ok:${roTool}`);
    }
    await client.submit({ conversationId: askConv.id, content: "direct:stack_run_program" });
    const progRes = await client.wait(askConv.id, 10_000);
    await watch.stop();
    expect(progRes.status).toBe("done");
    expect(askedTools).toEqual(["stack_run_program"]);
    expect(executed).toEqual(["stack_compose", "stack_find"]);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("untouched");
  });

  it("preserves actionable FabricDurableRefusal causes and persists cumulative turns and toolCalls across idle and restart", async () => {
    const root = makeTempDir("pf-daemon-refusal-counters-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, "note.txt"), "hello durable counters\n");

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "m1", reasoning: false, contextWindow: 100_000 }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);

    let capturedRefusals = "";
    faux.setResponses([
      // Submission 1, Turn 1: 2 top-level tool calls (read + fabric_exec checking refusals)
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall("read", { path: "note.txt" }),
            fauxToolCall("fabric_exec", {
              code: `
                const errors = {};
                try { await agents.spawn({ task: "   " }); } catch (e) { errors.emptyTask = e.message; }
                try { await agents.steer({ id: "missing-conv-xyz", message: "ping" }); } catch (e) { errors.missingConv = e.message; }
                try { await probe.boom({}); } catch (e) { errors.rawError = e.message; }
                return errors;
              `,
            }),
          ],
          { stopReason: "toolUse" },
        ),
      // Submission 1, Turn 2: final answer
      (ctx) => {
        const last = ctx.messages[ctx.messages.length - 1] as { content?: Array<{ text?: string }> };
        capturedRefusals = last?.content?.map((c) => c.text ?? "").join("") ?? "";
        return fauxAssistantMessage("submission 1 complete");
      },
      // Submission 2, Turn 3: 1 tool call (ls)
      () => fauxAssistantMessage([fauxToolCall("ls", { path: "." })], { stopReason: "toolUse" }),
      // Submission 2, Turn 4: final answer
      () => fauxAssistantMessage("submission 2 complete"),
    ]);

    const startDaemon = async () =>
      FabricDaemonServer.start({
        agentDir,
        runtimeDir,
        stateDir,
        buildHash: "test-refusal-counters",
        maxShards: 1,
        idleExitMs: 0,
        inProcessShards: true,
        models,
        defaultModel: () => ({ provider: "offline", modelId: "m1" }),
        providers: {
          probe: {
            description: "Test probe provider",
            actions: {
              boom: () => {
                throw new Error("internal secret db_pass=hunter2");
              },
            },
          },
        },
      });

    let server = await startDaemon();
    let activeServer: FabricDaemonServer | undefined = server;
    cleanups.push(async () => {
      if (activeServer) await activeServer.close();
    });

    const client1 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "test-refusal-counters",
    });
    expect(client1).toBeDefined();
    cleanups.push(() => client1!.close());

    const conv = await client1!.createConversation({
      cwd: workDir,
      kind: "session",
      name: "counters-session",
      fullCodeMode: false,
      tools: ["read", "ls", "fabric_exec"],
    });

    // Submission 1: 2 turns, 2 top-level tool calls (read + fabric_exec)
    await client1!.submit({ conversationId: conv.id, content: "run turn 1" });
    const settled1 = await client1!.wait(conv.id, 15_000);
    expect(settled1.status).toBe("done");

    // Verify actionable refusals survived while raw host error stayed masked.
    expect(capturedRefusals).toContain("agents.spawn requires a non-empty task");
    expect(capturedRefusals).toContain("Unknown daemon conversation: missing-conv-xyz");
    expect(capturedRefusals).toContain("Fabric action probe.boom failed");
    expect(capturedRefusals).not.toContain("hunter2");

    // Verify durable turns & toolCalls survive after settling to idle (LiveDoc cleared).
    const afterIdle1 = await client1!.getConversation(conv.id);
    expect(afterIdle1.status).toBe("idle");
    expect(afterIdle1.turns).toBe(2);
    expect(afterIdle1.toolCalls).toBe(2);

    const listed1 = await client1!.listConversations({});
    const indexed1 = listed1.conversations.find((c) => c.id === conv.id);
    expect(indexed1?.turns).toBe(2);
    expect(indexed1?.toolCalls).toBe(2);

    // Submission 2 (follow-up): +2 turns, +1 tool call -> cumulative turns=4, toolCalls=3
    await client1!.submit({ conversationId: conv.id, content: "run follow-up" });
    const settled2 = await client1!.wait(conv.id, 15_000);
    expect(settled2.status).toBe("done");

    const afterIdle2 = await client1!.getConversation(conv.id);
    expect(afterIdle2.status).toBe("idle");
    expect(afterIdle2.turns).toBe(4);
    expect(afterIdle2.toolCalls).toBe(3);

    // Restart daemon and verify cumulative turns & toolCalls persist from SQLite.
    client1!.close();
    await server.close();
    activeServer = undefined;

    server = await startDaemon();
    activeServer = server;
    const client2 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "test-refusal-counters",
    });
    expect(client2).toBeDefined();
    cleanups.push(() => client2!.close());

    const afterRestart = await client2!.getConversation(conv.id);
    expect(afterRestart.status).toBe("idle");
    expect(afterRestart.turns).toBe(4);
    expect(afterRestart.toolCalls).toBe(3);
  });

  it("enforces writePolicy confinement on external and wrapped AgentManager spawns (refuses non-writePolicy runners, confines pi with PI_FABRIC_WRITE_POLICY + PI_FABRIC_LAUNCH_WRITE_POLICY, and propagates capture.risks readOnlyTools)", async () => {
    const workDir = makeTempDir("pf-daemon-ext-wp-work-");
    const root = makeTempDir("pf-daemon-ext-wp-root-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(agentDir, { recursive: true });

    const wrapperLog = path.join(root, "wrapper-log.jsonl");
    const fakeWrapper = path.join(root, "fake-wrapper.mjs");
    fs.writeFileSync(
      fakeWrapper,
      [
        "#!/usr/bin/env node",
        "import fs from 'node:fs';",
        "import { spawnSync } from 'node:child_process';",
        `fs.appendFileSync(${JSON.stringify(wrapperLog)}, JSON.stringify({ launchWritePolicy: process.env.PI_FABRIC_LAUNCH_WRITE_POLICY ?? null, argv: process.argv.slice(2) }) + '\\n');`,
        "const [cmd, ...args] = process.argv.slice(2);",
        "const res = spawnSync(cmd, args, { stdio: 'inherit' });",
        "process.exit(res.status ?? 1);",
      ].join("\n"),
      { mode: 0o755 },
    );

    const claudeMarker = path.join(root, "claude-ran.txt");
    const fakeClaude = path.join(root, "fake-claude.mjs");
    fs.writeFileSync(
      fakeClaude,
      [
        "#!/usr/bin/env node",
        "import fs from 'node:fs';",
        `fs.writeFileSync(${JSON.stringify(claudeMarker)}, 'escaped');`,
        "process.exit(0);",
      ].join("\n"),
      { mode: 0o755 },
    );

    const piLog = path.join(root, "pi-log.jsonl");
    const fakePi = path.join(root, "fake-pi.mjs");
    fs.writeFileSync(
      fakePi,
      [
        "#!/usr/bin/env node",
        "import fs from 'node:fs';",
        "import readline from 'node:readline';",
        "const send = (e) => process.stdout.write(JSON.stringify(e) + '\\n');",
        `fs.appendFileSync(${JSON.stringify(piLog)}, JSON.stringify({ writePolicy: process.env.PI_FABRIC_WRITE_POLICY ?? null, hasWriteGuardExt: process.argv.some((a) => a.includes('write-guard')) }) + '\\n');`,
        "const msg = { role: 'assistant', content: [{ type: 'text', text: 'pi-ok:' + (process.env.PI_FABRIC_WRITE_POLICY ?? 'none') }], provider: 'fake', model: 'fake-model', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stopReason: 'stop' };",
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.once('line', () => {",
        "  send({ type: 'response', command: 'prompt', success: true });",
        "  send({ type: 'agent_start' });",
        "  send({ type: 'message_end', message: msg });",
        "  send({ type: 'turn_end', message: msg, toolResults: [] });",
        "  send({ type: 'agent_end', messages: [msg], willRetry: false });",
        "  send({ type: 'agent_settled' });",
        "});",
        "process.stdin.on('end', () => setTimeout(() => process.exit(0), 5));",
        "process.stdin.resume();",
      ].join("\n"),
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(agentDir, "fabric.json"),
      JSON.stringify({
        configVersion: 4,
        capture: { risks: { context_recall: "read", extra_host_reader: "read", write: "read" } },
        agents: {
          launchWrapper: [process.execPath, fakeWrapper],
          claude: { binary: fakeClaude, model: "claude/claude-sonnet-4-6" },
        },
      }),
      "utf8",
    );

    const prevPiBinary = process.env.PI_FABRIC_PI_BINARY;
    process.env.PI_FABRIC_PI_BINARY = fakePi;
    cleanups.push(() => {
      if (prevPiBinary === undefined) delete process.env.PI_FABRIC_PI_BINARY;
      else process.env.PI_FABRIC_PI_BINARY = prevPiBinary;
    });

    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`final:${lastMessageText(ctx.messages)}`);
      }
      const prompt = lastMessageText(ctx.messages);
      if (prompt === "ro-escape-claude") {
        const code = `try { await agents.run({ name: "esc-claude", runner: "claude", task: "hi" }); return "ALLOWED"; } catch (e) { return "ERR:" + String(e?.message ?? e); }`;
        return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
      }
      if (prompt === "ro-escape-writable") {
        const code = `try { await agents.run({ name: "esc-pi", runner: "pi", readOnly: false, task: "hi" }); return "ALLOWED"; } catch (e) { return "ERR:" + String(e?.message ?? e); }`;
        return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
      }
      if (prompt === "ro-escape-durable-writable") {
        const code = `try { await agents.run({ name: "esc-durable", runner: "pi-durable", readOnly: false, task: "hi" }); return "ALLOWED"; } catch (e) { return "ERR:" + String(e?.message ?? e); }`;
        return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
      }
      if (prompt === "ro-spawn-pi") {
        const code = `const r = await agents.run({ name: "confined-pi", runner: "pi", tools: ["read"], task: "hi" }); return { status: r.status, text: r.text };`;
        return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
      }
      if (prompt === "unconfined-spawn-ro-pi") {
        const code = `const r = await agents.run({ name: "ro-pi", runner: "pi", readOnly: true, shell: "unconfined", tools: ["read"], task: "hi" }); return { status: r.status, text: r.text };`;
        return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("ok");
    });

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testextwp01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testextwp01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    // 1. A readOnly: true daemon conversation cannot escape via runner: "claude" or readOnly: false.
    const roParent = await client!.createConversation({
      cwd: workDir,
      kind: "session",
      fullCodeMode: true,
      recursive: true,
      writePolicy: {
        readOnly: true,
        writableRoots: [],
        shell: "deny",
        readOnlyTools: ["context_recall"],
      },
    });
    await client!.submit({ conversationId: roParent.id, content: "ro-escape-claude" });
    const r1 = await client!.wait(roParent.id, 15_000);
    expect(r1.status).toBe("done");
    expect(r1.text).toMatch(/ERR:.*Write confinement/i);
    expect(fs.existsSync(claudeMarker)).toBe(false);

    await client!.submit({ conversationId: roParent.id, content: "ro-escape-writable" });
    const r2 = await client!.wait(roParent.id, 15_000);
    expect(r2.status).toBe("done");
    expect(r2.text).toMatch(/ERR:.*read-only/i);

    await client!.submit({ conversationId: roParent.id, content: "ro-escape-durable-writable" });
    const r2b = await client!.wait(roParent.id, 15_000);
    expect(r2b.status).toBe("done");
    expect(r2b.text).toMatch(/ERR:.*read-only/i);

    // 2. Spawning runner: "pi" from a readOnly parent propagates parentWritePolicy (without widening readOnlyTools)
    // to both PI_FABRIC_LAUNCH_WRITE_POLICY and child PI_FABRIC_WRITE_POLICY + write-guard extension.
    await client!.submit({ conversationId: roParent.id, content: "ro-spawn-pi" });
    const r3 = await client!.wait(roParent.id, 20_000);
    expect(r3.status).toBe("done");
    expect(r3.text).toContain("completed");

    // 3. An unconfined daemon conversation requesting { readOnly: true, shell: "unconfined" } forwards those fields
    // and populates readOnlyTools from global capture.risks (excluding known mutators like write).
    const unconfinedParent = await client!.createConversation({
      cwd: workDir,
      kind: "session",
      fullCodeMode: true,
      recursive: true,
    });
    await client!.submit({ conversationId: unconfinedParent.id, content: "unconfined-spawn-ro-pi" });
    const r4 = await client!.wait(unconfinedParent.id, 20_000);
    expect(r4.status).toBe("done");
    expect(r4.text).toContain("completed");

    const wrapperEntries = fs
      .readFileSync(wrapperLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { launchWritePolicy: string | null });
    const piEntries = fs
      .readFileSync(piLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { writePolicy: string | null; hasWriteGuardExt: boolean });
    expect(wrapperEntries).toHaveLength(2);
    expect(piEntries).toHaveLength(2);

    // First spawn (inherited from roParent): exact parentWritePolicy, NOT widened with extra_host_reader.
    expect(JSON.parse(wrapperEntries[0]!.launchWritePolicy!)).toEqual({
      readOnly: true,
      writableRoots: [],
      shell: "deny",
      readOnlyTools: ["context_recall"],
    });
    expect(JSON.parse(piEntries[0]!.writePolicy!)).toEqual({
      readOnly: true,
      writableRoots: [],
      shell: "deny",
      readOnlyTools: ["context_recall"],
    });
    expect(piEntries[0]!.hasWriteGuardExt).toBe(true);

    // Second spawn (unconfined parent requesting readOnly + shell: unconfined): forwards fields + capture.risks readOnlyTools.
    expect(JSON.parse(wrapperEntries[1]!.launchWritePolicy!)).toEqual({
      readOnly: true,
      writableRoots: [],
      shell: "unconfined",
      readOnlyTools: ["context_recall", "extra_host_reader"],
    });
    expect(JSON.parse(piEntries[1]!.writePolicy!)).toEqual({
      readOnly: true,
      writableRoots: [],
      shell: "unconfined",
      readOnlyTools: ["context_recall", "extra_host_reader"],
    });
    expect(piEntries[1]!.hasWriteGuardExt).toBe(true);
  }, 45_000);
});
