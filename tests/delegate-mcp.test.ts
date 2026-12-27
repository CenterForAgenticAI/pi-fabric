import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { parseFabricCliArgs } from "../src/cli/args.js";
import { stripHerdrEnvironment, createDelegateMcpHandler } from "../src/cli/delegate-mcp.js";
import { FabricDaemonClient } from "../src/daemon/client.js";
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

  return { runtimeDir, stateDir, agentDir, workDir, server };
}

describe("pi-fabric delegate-mcp", () => {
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
