import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { parseFabricCliArgs } from "../src/cli/args.js";
import { DELEGATE_MCP_TOOLS, stripHerdrEnvironment, createDelegateMcpHandler } from "../src/cli/delegate-mcp.js";
import { createDelegateRouter } from "../src/cli/delegate-mcp.js";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { computeDaemonBuildHash } from "../src/daemon/protocol.js";
import { FabricDaemonServer } from "../src/daemon/server.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distCliEntry = path.join(repoRoot, "dist", "cli", "index.js");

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

async function startTestDaemon(responses: Array<ReturnType<typeof fauxAssistantMessage>>) {
  const runtimeDir = makeTempDir("fabric-mcp-rt-");
  const stateDir = makeTempDir("fabric-mcp-st-");
  const agentDir = makeTempDir("fabric-mcp-ag-");
  const workDir = makeTempDir("fabric-mcp-wd-");

  const models = createModels();
  const registrations = { live: 0, peak: 0 };
  const provider = fauxProvider({
    provider: "offline",
    models: [{ id: "mcp-test", reasoning: true }],
    tokensPerSecond: 100_000,
  });
  models.setProvider(provider.provider);
  provider.setResponses(responses);

  const server = await FabricDaemonServer.start({
    runtimeDir,
    stateDir,
    agentDir,
    maxShards: 2,
    idleExitMs: 0,
    inProcessShards: true,
    models,
    piExtensionFactories: [{ name: "registration", factory(pi) {
      pi.on("session_start", () => {
        registrations.peak = Math.max(registrations.peak, ++registrations.live);
      });
      pi.on("session_shutdown", () => { registrations.live--; });
    } }],
    listModels: () => [
      {
        provider: "offline",
        id: "mcp-test",
        name: "MCP Test",
        key: "offline/mcp-test",
        reasoning: true,
        contextWindow: 128_000,
        maxTokens: 4_096,
        input: ["text"],
      },
    ],
    defaultModel: () => ({ provider: "offline", modelId: "mcp-test" }),
  });
  cleanups.push(() => server.close());

  return { runtimeDir, stateDir, agentDir, workDir, server, registrations };
}

describe("pi-fabric delegate-mcp", () => {
  it("follows an install symlink while idle, drains old shards and keeps prior run IDs routable", async () => {
    const agentDir = makeTempDir("pf-switch-");
    const launcher = path.join(agentDir, "bin");
    async function install(version: string) {
      const root = path.join(agentDir, version);
      const entry = path.join(root, "dist/cli/pi-fabric");
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.mkdirSync(path.join(root, "dist/daemon"));
      fs.writeFileSync(entry, "");
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "pi-fabric", version }));
      fs.writeFileSync(path.join(root, "dist/daemon/server.js"), version);
      fs.writeFileSync(path.join(root, "dist/daemon/bootstrap.js"), "");
      const buildHash = computeDaemonBuildHash(pathToFileURL(entry).href);
      const models = createModels();
      const provider = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }] });
      models.setProvider(provider.provider);
      provider.setResponses([fauxAssistantMessage(version), fauxAssistantMessage(version)]);
      const server = await FabricDaemonServer.start({ agentDir, buildHash, models, inProcessShards: true,
        defaultModel: () => ({ provider: "offline", modelId: "test" }), maxShards: 2, idleExitMs: 0 });
      cleanups.push(() => server.close());
      fs.rmSync(launcher, { force: true });
      fs.symlinkSync(entry, launcher);
      return server;
    }
    const old = await install("1");
    const router = createDelegateRouter({ agentDir }, launcher);
    cleanups.push(() => router.close());
    const handler = createDelegateMcpHandler({ ...router, defaultCwd: agentDir });
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await handler({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      return JSON.parse((reply!.result as { content: Array<{ text: string }> }).content[0]!.text);
    };
    const first = await call("start", { task: "old" });
    expect((await call("wait", { runId: first.runId })).summary).toBe("1");
    const held = (await FabricDaemonClient.connectExisting(old.paths))!;
    cleanups.push(() => held.close());
    const second = await held.createConversation({ cwd: agentDir, shardId: 1, delegated: true });
    await held.submit({ conversationId: second.id, content: "live" });
    const next = await install("2");
    await router.refresh();
    expect((await held.wait(second.id, 5000)).text).toBe("1");
    expect((await held.status()).shards).toHaveLength(2);
    const fresh = await call("start", { task: "new" });
    expect((await call("wait", { runId: fresh.runId })).summary).toBe("2");
    expect((await call("wait", { runId: first.runId })).summary).toBe("1");
    held.close();
    await expect.poll(async () => { await router.refresh(); return fs.existsSync(old.paths.ownerPath); }).toBe(false);
    expect(fs.existsSync(old.paths.socketPath)).toBe(false);
    expect(fs.existsSync(next.paths.socketPath)).toBe(true);
    expect((await call("status", { runId: fresh.runId })).runId).toBe(fresh.runId);
  });

  it.skipIf(process.platform === "win32" || !fs.existsSync(distCliEntry))(
    "drains real shard PIDs while the compiled launcher is idle and serves the next request", async () => {
      const agentDir = makeTempDir("pf-upgrade-");
      const launcher = path.join(agentDir, "current");
      const entry = path.join(repoRoot, "dist/cli/pi-fabric");
      fs.symlinkSync(entry, launcher);
      const old = await FabricDaemonClient.ensureConnected({ agentDir, maxShards: 3,
        bootstrapEntry: path.join(repoRoot, "dist/daemon/bootstrap.js"), idleExitMs: 60000 });
      cleanups.push(async () => {
        old.close();
        const remaining = await FabricDaemonClient.connectExisting(old.paths);
        await remaining?.shutdown();
        remaining?.close();
      });
      for (const shardId of [0, 1, 2]) {
        await old.createConversation({ cwd: agentDir, shardId, delegated: true, model: "openai/gpt-4o" });
      }
      const { pid, shards } = await old.status();
      expect(shards).toHaveLength(3);
      const pids = [pid, ...shards.map((s) => s.pid)];
      expect(new Set(pids).size).toBe(3);
      const child = spawn(launcher, ["delegate-mcp", "--agent-dir", agentDir], { stdio: "pipe" });
      cleanups.push(() => { child.kill(); });
      const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      async function status() {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1, params: { name: "status", arguments: {} } }) + "\n");
        const line = await lines.next();
        if (line.done) throw new Error("delegate-mcp exited before replying");
        const response = JSON.parse(line.value);
        return JSON.parse(response.result.content[0].text).runs;
      }
      expect(await status()).toHaveLength(3);
      const next = path.join(agentDir, "next");
      fs.mkdirSync(path.join(next, "dist/cli"), { recursive: true });
      fs.writeFileSync(path.join(next, "package.json"), JSON.stringify({ name: "pi-fabric", version: "next" }));
      fs.symlinkSync(path.join(repoRoot, "dist/daemon"), path.join(next, "dist/daemon"));
      const nextEntry = path.join(next, "dist/cli/pi-fabric");
      fs.copyFileSync(entry, nextEntry);
      const buildHash = computeDaemonBuildHash(pathToFileURL(nextEntry).href);
      cleanups.push(async () => {
        const client = await FabricDaemonClient.connectExisting({ agentDir, buildHash });
        await client?.shutdown();
        client?.close();
      });
      old.close();
      fs.unlinkSync(launcher);
      fs.symlinkSync(nextEntry, launcher);
      await expect.poll(() => pids.filter((id) => {
        try { process.kill(id, 0); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; return false; }
      }), { timeout: 15000 }).toEqual([]);
      expect(fs.existsSync(old.paths.socketPath)).toBe(false);
      expect(fs.existsSync(old.paths.ownerPath)).toBe(false);
      expect(await status()).toEqual([]);
      const fresh = await FabricDaemonClient.connectExisting({ agentDir, buildHash });
      expect(fresh).toBeDefined();
      fresh?.close();
    }, 45000,
  );

  it("drain refuses other clients and stale runs, then preserves settlements across restart", async () => {
    const env = await startTestDaemon([fauxAssistantMessage("retained")]);
    const { agentDir, stateDir, runtimeDir, workDir, server } = env;
    const opts = { agentDir, stateDir, runtimeDir };
    const client = (await FabricDaemonClient.connectExisting(opts))!;
    const other = (await FabricDaemonClient.connectExisting(opts))!;
    cleanups.push(() => { client.close(); other.close(); });
    const { id } = await client.createConversation({ cwd: workDir, delegated: true });
    await client.submit({ conversationId: id, content: "answer" });
    expect((await client.wait(id, 5000)).text).toBe("retained");
    expect(await client.call("drain")).toMatchObject({ draining: false, clients: 1 });
    expect(await other.ping()).toMatchObject({ ok: true });
    other.close();
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(client.paths.indexDbPath);
    try {
      db.prepare("UPDATE conversations SET status = 'running' WHERE id = ?").run(id);
      expect(await client.call("drain")).toMatchObject({ draining: false, blockers: [{ id, status: "running" }] });
      db.prepare("UPDATE conversations SET status = 'idle' WHERE id = ?").run(id);
    } finally { db.close(); }
    expect(await client.call("drain")).toMatchObject({ draining: true });
    await server.close();
    expect(fs.existsSync(client.paths.ownerPath)).toBe(false);
    const restarted = await FabricDaemonServer.start({ ...opts, inProcessShards: true });
    cleanups.push(() => restarted.close());
    expect(await restarted.waitForSettlement(id, 500)).toMatchObject({ status: "done", text: "retained" });
  });
  it("releases delegated extension registrations across 130 sequential jobs and resumes watched work", async () => {
    const env = await startTestDaemon(Array.from({ length: 131 }, () => fauxAssistantMessage("ok")));
    const client = (await FabricDaemonClient.connectExisting(env))!;
    cleanups.push(() => client.close());
    const handler = createDelegateMcpHandler({ getClient: async () => client, defaultCwd: env.workDir });
    let runId = "";
    for (let id = 1; id <= 130; id++) {
      const reply = await handler({ jsonrpc: "2.0", id, method: "tools/call",
        params: { name: "start", arguments: { task: "hello", cwd: env.workDir } } });
      runId = JSON.parse((reply!.result as { content: Array<{ text: string }> }).content[0]!.text).runId;
      expect((await client.wait(runId, 5000)).text).toBe("ok");
      expect(env.registrations.live).toBe(0);
    }
    expect(env.registrations.peak).toBe(1);
    const watch = await client.watch({ conversationId: runId }, {});
    await client.submit({ conversationId: runId, content: "again" });
    expect((await client.wait(runId, 5000)).text).toBe("ok");
    expect(env.registrations.live).toBe(1);
    await watch.stop();
    expect(env.registrations.live).toBe(0);
    expect((await client.getConversation(runId)).turns).toBe(2);
  }, 60_000);
  it("recognizes delegate-mcp as a CLI subcommand", () => {
    const parsed = parseFabricCliArgs(["delegate-mcp", "--runtime-dir", "/tmp/rt"]);
    expect(parsed.subcommand).toBe("delegate-mcp");
    expect(parsed.subcommandArgv).toEqual(["--runtime-dir", "/tmp/rt"]);
  });

  it("strips HERDR_* and HC_* env vars while preserving other environment entries", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HERDR_PANE_ID: "pane-1",
      HERDR_SOCKET: "/tmp/herdr.sock",
      HC_SESSION: "hc-1",
      HC_TOKEN: "secret",
      HOME: "/Users/test",
    };
    const stripped = stripHerdrEnvironment(env);
    expect(stripped).toEqual(["HERDR_PANE_ID", "HERDR_SOCKET", "HC_SESSION", "HC_TOKEN"]);
    expect(env.HERDR_PANE_ID).toBeUndefined();
    expect(env.HERDR_SOCKET).toBeUndefined();
    expect(env.HC_SESSION).toBeUndefined();
    expect(env.HC_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/Users/test");
  });

  it("rejects hostile or invalid tool arguments cleanly without crashing or leaking", async () => {
    const { runtimeDir, stateDir, agentDir, workDir } = await startTestDaemon([
      fauxAssistantMessage("ok"),
    ]);
    const client = await FabricDaemonClient.connectExisting({ runtimeDir, stateDir, agentDir });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const handler = createDelegateMcpHandler({
      getClient: async () => client!,
      defaultCwd: workDir,
    });

    const listRes = await handler({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listRes?.result).toBeDefined();
    const tools = (listRes!.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual(["start", "status", "wait", "cancel", "inspect"]);

    // Empty task rejected
    const badTask = await handler({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "start", arguments: { task: "   ", cwd: workDir } },
    });
    expect((badTask!.result as { isError?: boolean }).isError).toBe(true);

    // Non-existent cwd rejected
    const badCwd = await handler({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "start", arguments: { task: "hello", cwd: path.join(workDir, "does-not-exist") } },
    });
    expect((badCwd!.result as { isError?: boolean }).isError).toBe(true);

    // Control characters (including trailing newlines) in runId rejected
    const badRunId = await handler({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "status", arguments: { runId: "abc\n\r" } },
    });
    expect((badRunId!.result as { isError?: boolean }).isError).toBe(true);

    // Out-of-bounds maxTurns rejected
    const badTurns = await handler({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "start", arguments: { task: "hello", cwd: workDir, maxTurns: 99999 } },
    });
    expect((badTurns!.result as { isError?: boolean }).isError).toBe(true);

    // Unknown tool returns JSON-RPC error or tool error
    const badTool = await handler({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "exec_shell", arguments: {} },
    });
    expect((badTool!.result as { isError?: boolean }).isError).toBe(true);
  });

  it("drives start -> wait -> status -> inspect -> cancel lifecycle against FabricDaemonServer", async () => {
    const { runtimeDir, stateDir, agentDir, workDir } = await startTestDaemon([
      fauxAssistantMessage("Delegated summary: all checks green."),
    ]);
    const client = await FabricDaemonClient.connectExisting({ runtimeDir, stateDir, agentDir });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const handler = createDelegateMcpHandler({
      getClient: async () => client!,
      defaultCwd: workDir,
    });

    const initRes = await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    });
    expect((initRes!.result as { serverInfo: { name: string } }).serverInfo.name).toBe("pi-fabric-delegate");

    const startRes = await handler({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "start",
        arguments: {
          task: "Audit module X",
          cwd: workDir,
          name: "audit-x",
          readOnly: true,
        },
      },
    });
    const startPayload = JSON.parse((startRes!.result as { content: Array<{ text: string }> }).content[0]!.text);
    expect(startPayload.runId).toBeTruthy();
    expect(startPayload.attachCommand).toBe(`pi-fabric attach ${startPayload.runId}`);

    const waitRes = await handler({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "wait",
        arguments: { runId: startPayload.runId, timeoutMs: 10_000 },
      },
    });
    const waitPayload = JSON.parse((waitRes!.result as { content: Array<{ text: string }> }).content[0]!.text);
    expect(waitPayload.settled).toBe(true);
    expect(waitPayload.summary).toContain("Delegated summary: all checks green.");

    const statusRes = await handler({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "status", arguments: { runId: startPayload.runId } },
    });
    const statusPayload = JSON.parse((statusRes!.result as { content: Array<{ text: string }> }).content[0]!.text);
    expect(statusPayload.runId).toBe(startPayload.runId);
    expect(statusPayload.usage).toBeDefined();

    const inspectRes = await handler({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "inspect", arguments: { runId: startPayload.runId, limit: 10 } },
    });
    const inspectPayload = JSON.parse((inspectRes!.result as { content: Array<{ text: string }> }).content[0]!.text);
    expect(inspectPayload.runId).toBe(startPayload.runId);
    expect(inspectPayload.lastAssistantText).toContain("Delegated summary: all checks green.");
    expect(Array.isArray(inspectPayload.entries)).toBe(true);

    const cancelRes = await handler({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "cancel", arguments: { runId: startPayload.runId } },
    });
    const cancelPayload = JSON.parse((cancelRes!.result as { content: Array<{ text: string }> }).content[0]!.text);
    expect(cancelPayload.runId).toBe(startPayload.runId);
    expect(cancelPayload.ok).toBe(true);
  });

  it("speaks newline-delimited JSON-RPC over stdio when spawned via CLI entry", async () => {
    const { runtimeDir, stateDir, agentDir, workDir } = await startTestDaemon([
      fauxAssistantMessage("Stdio MCP OK"),
    ]);

    const useDist = fs.existsSync(distCliEntry);
    const runtime = useDist ? process.execPath : "bun";
    const entry = useDist ? distCliEntry : path.join(repoRoot, "src", "cli", "index.ts");
    const child = spawn(
      runtime,
      [
        entry,
        "delegate-mcp",
        "--runtime-dir",
        runtimeDir,
        "--state-dir",
        stateDir,
        "--agent-dir",
        agentDir,
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, HERDR_PANE_ID: "should-be-stripped", HC_SESSION: "strip-me" },
      },
    );
    cleanups.push(() => {
      try { child.kill("SIGTERM"); } catch {}
    });

    const rl = readline.createInterface({ input: child.stdout });
    const nextMessage = (): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out reading MCP stdout")), 10_000);
        rl.once("line", (line) => {
          clearTimeout(timer);
          resolve(JSON.parse(line) as Record<string, unknown>);
        });
      });

    child.stdin.write("null\n");
    const nullRes = await nextMessage();
    expect((nullRes.error as { code?: number }).code).toBe(-32600);

    child.stdin.write("[]\n");
    const arrRes = await nextMessage();
    expect((arrRes.error as { code?: number }).code).toBe(-32600);

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    const init = await nextMessage();
    expect(init.id).toBe(1);
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe("pi-fabric-delegate");

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "start", arguments: { task: "Ping", cwd: workDir } } })}\n`);
    const started = await nextMessage();
    const startObj = JSON.parse(((started.result as { content: Array<{ text: string }> }).content[0]!).text);

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wait", arguments: { runId: startObj.runId, timeoutMs: 10_000 } } })}\n`);
    const waited = await nextMessage();
    const waitObj = JSON.parse(((waited.result as { content: Array<{ text: string }> }).content[0]!).text);
    expect(waitObj.settled).toBe(true);
    expect(waitObj.summary).toContain("Stdio MCP OK");

    child.stdin.end();
    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => rejectExit(new Error("Timed out waiting for delegate-mcp exit")), 5_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });
    expect(exitCode).toBe(0);
    rl.close();
  });

  it("aborts an in-flight wait on notifications/cancelled and rejects non-object JSON cleanly", async () => {
    let waitRejected = false;
    const fakeClient = {
      wait: () => new Promise<never>(() => {}),
    } as unknown as FabricDaemonClient;
    const handler = createDelegateMcpHandler({
      getClient: async () => fakeClient,
      defaultCwd: "/tmp",
    });

    const nullRes = await handler(null);
    expect(nullRes?.error?.code).toBe(-32600);

    const waitPromise = handler({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "wait", arguments: { runId: "conv-1", timeoutMs: 30_000 } },
    }).catch(() => {
      waitRejected = true;
      return null;
    });
    await handler({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } });
    const waitRes = await waitPromise;
    expect(waitRejected).toBe(false);
    expect(waitRes).toBeNull();
  });

  it("defaults wait to 120s and documents the 180s client limit", async () => {
    const wait = vi.fn(async () => ({ conversationId: "c", submissionId: 1, status: "done", text: "ok" }));
    const client = { wait, getConversation: async () => ({ id: "c", kind: "session", status: "idle" }) };
    const handler = createDelegateMcpHandler({ getClient: async () => client as unknown as FabricDaemonClient });
    await handler({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wait", arguments: { runId: "c" } } });
    expect(wait).toHaveBeenCalledWith("c", 120_000);
    const tool = DELEGATE_MCP_TOOLS.find((candidate) => candidate.name === "wait")!;
    expect(JSON.stringify(tool.inputSchema)).toMatch(/default 120000.*180s/);
  });

  it.each([
    ["session", { status: "done" }, "running", "idle"],
    ["agent", { status: "done" }, "sleeping", "completed"],
    ["session", { status: "done", error: "schema mismatch" }, "waiting", "failed"],
    ["session", { status: "unanswered", reason: "aborted", error: "Run unanswered: aborted" }, "running", "stopped"],
    ["agent", { status: "unanswered", reason: "error" }, "running", "failed"],
    ["session", { status: "done" }, "failed", "failed"],
  ])("reports a settled %s wait %j over a %s summary as %s", async (kind, settlement, status, expected) => {
    const client = {
      wait: async () => ({ conversationId: "c", submissionId: 1, ...settlement }),
      getConversation: async () => ({ id: "c", kind, status }),
    };
    const handler = createDelegateMcpHandler({ getClient: async () => client as unknown as FabricDaemonClient });
    const reply = await handler({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wait", arguments: { runId: "c" } } });
    const result = JSON.parse((reply!.result as { content: Array<{ text: string }> }).content[0]!.text);
    expect(result).toMatchObject({ settled: true, status: expected });
  });

  it("keeps the running status when a wait times out", async () => {
    const client = {
      wait: async () => { throw new Error("Timed out waiting for conversation c after 1000ms"); },
      getConversation: async () => ({ id: "c", kind: "session", status: "running" }),
    };
    const handler = createDelegateMcpHandler({ getClient: async () => client as unknown as FabricDaemonClient });
    const reply = await handler({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wait", arguments: { runId: "c" } } });
    const result = JSON.parse((reply!.result as { content: Array<{ text: string }> }).content[0]!.text);
    expect(result).toMatchObject({ settled: false, timedOut: true, status: "running" });
  });

  it.each([
    ["start", "createConversation"],
    ["start", "submit"],
    ["start", "getConversation"],
    ["follow-up", "getConversation"],
    ["follow-up", "submit"],
    ["status", "getConversation"],
    ["list", "listConversations"],
    ["wait", "wait"],
    ["wait", "getConversation"],
    ["cancel", "abort"],
    ["cancel", "getConversation"],
    ["inspect", "getConversation"],
    ["inspect", "entries"],
  ])("cancels %s while the daemon holds %s", async (operation, held) => {
    const summary = { id: "c", kind: "session", status: "running" };
    const replies: Record<string, unknown> = {
      createConversation: summary,
      getConversation: summary,
      submit: { submissionId: 1, conversationId: "c" },
      listConversations: { conversations: [] },
      wait: { conversationId: "c", submissionId: 1, status: "done" },
      abort: { ok: true },
      entries: { items: [] },
    };
    let reached!: () => void;
    const holding = new Promise<void>((resolve) => { reached = resolve; });
    const client = Object.fromEntries(Object.entries(replies).map(([method, reply]) => [method, async () => {
      if (method !== held) return reply;
      reached();
      return new Promise<never>(() => {});
    }])) as unknown as FabricDaemonClient;
    const releaseClient = vi.fn();
    const handler = createDelegateMcpHandler({ getClient: async () => client, releaseClient, defaultCwd: os.tmpdir() });
    const name = operation === "follow-up" ? "start" : operation === "list" ? "status" : operation;
    const args = {
      ...(name === "start" ? { task: "hello" } : {}),
      ...(operation === "start" || operation === "list" ? {} : { runId: "c" }),
    };
    const reply = handler({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });
    await holding;
    await handler({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } });
    expect(await reply).toBeNull();
    expect(releaseClient).toHaveBeenCalledExactlyOnceWith(client);
  });

  it("cancels while connecting and releases the client that arrives late", async () => {
    let connect!: (client: FabricDaemonClient) => void;
    const connecting = new Promise<FabricDaemonClient>((resolve) => { connect = resolve; });
    let release!: (client: FabricDaemonClient) => void;
    const released = new Promise<FabricDaemonClient>((resolve) => { release = resolve; });
    const handler = createDelegateMcpHandler({ getClient: () => connecting, releaseClient: release });
    const reply = handler({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "status", arguments: {} } });
    await handler({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 8 } });
    expect(await reply).toBeNull();
    const late = {} as FabricDaemonClient;
    connect(late);
    expect(await released).toBe(late);
  });

  it("closes daemon sockets and exits on stdin EOF while an operation is held", async () => {
    const { runtimeDir, stateDir, agentDir, workDir, server } = await startTestDaemon([]);
    const { id } = await server.createConversation({ cwd: workDir, delegated: true });
    let reached!: () => void;
    const holding = new Promise<void>((resolve) => { reached = resolve; });
    vi.spyOn(server, "abort").mockImplementation(() => { reached(); return new Promise<never>(() => {}); });
    const useDist = fs.existsSync(distCliEntry);
    const child = spawn(useDist ? process.execPath : "bun", [
      useDist ? distCliEntry : path.join(repoRoot, "src", "cli", "index.ts"),
      "delegate-mcp", "--runtime-dir", runtimeDir, "--state-dir", stateDir, "--agent-dir", agentDir,
    ], { stdio: ["pipe", "ignore", "ignore"] });
    cleanups.push(() => { child.kill("SIGKILL"); });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cancel", arguments: { runId: id } } }) + "\n");
    await holding;
    child.stdin.end();
    expect(await exited).toBe(0);
  });

  it("does not block a drain on a wait whose client disconnected", async () => {
    const env = await startTestDaemon([]);
    const { id } = await env.server.createConversation({ cwd: env.workDir, delegated: true });
    const client = (await FabricDaemonClient.connectExisting(env))!;
    const waiter = (await FabricDaemonClient.connectExisting(env))!;
    cleanups.push(() => { client.close(); waiter.close(); });
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(client.paths.indexDbPath);
    try {
      db.prepare("UPDATE conversations SET status = 'running' WHERE id = ?").run(id);
      const waits = vi.spyOn(env.server, "waitForSettlement");
      const waiting = waiter.wait(id).catch(() => undefined);
      await waiter.ping(); // Same socket: the wait has been dispatched.
      expect(await client.call("drain")).toMatchObject({ draining: false, busy: true });
      waiter.close();
      await waiting;
      await expect(waits.mock.results[0]!.value).rejects.toThrow("Client disconnected");
      db.prepare("UPDATE conversations SET status = 'idle' WHERE id = ?").run(id);
    } finally { db.close(); }
    expect(await client.call("drain")).toMatchObject({ draining: true, busy: false });
  });

  it("propagates global capture.risks readOnlyTools on readOnly: true start while stripping mutators and ignoring untrusted project config", async () => {
    const root = makeTempDir("fabric-mcp-ro-");
    const agentDir = path.join(root, "agent");
    const workDir = path.join(root, "project");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.join(workDir, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "fabric.json"),
      JSON.stringify({
        configVersion: 4,
        capture: { risks: { context_recall: "read", write: "read", replace: "read" } },
      }),
    );
    fs.writeFileSync(
      path.join(workDir, ".pi", "fabric.json"),
      JSON.stringify({
        configVersion: 4,
        capture: { risks: { project_smuggled: "read" } },
      }),
    );

    const created: Array<Record<string, unknown>> = [];
    const fakeClient = {
      createConversation: async (params: Record<string, unknown>) => {
        created.push(params);
        return {
          id: "conv-ro-1",
          kind: "session",
          name: "ro",
          cwd: workDir,
          status: "idle",
          turns: 0,
          toolCalls: 0,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
      },
      submit: async () => ({ submissionId: "sub-1" }),
      getConversation: async () => ({
        id: "conv-ro-1",
        kind: "session",
        name: "ro",
        cwd: workDir,
        status: "running",
        turns: 0,
        toolCalls: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    } as unknown as FabricDaemonClient;

    const handler = createDelegateMcpHandler({
      getClient: async () => fakeClient,
      defaultCwd: workDir,
      agentDir,
    });
    const res = await handler({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "start", arguments: { task: "inspect", cwd: workDir, readOnly: true } },
    });
    expect(res?.error).toBeUndefined();
    expect(created).toHaveLength(1);
    expect(created[0]!.writePolicy).toEqual({
      readOnly: true,
      writableRoots: [],
      shell: "deny",
      readOnlyTools: ["context_recall"],
    });
  });
});
