import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";
import { AgentManager } from "../src/agents/manager.js";
import { ActorManager } from "../src/actors/manager.js";
import { GlobalActorRegistry } from "../src/actors/global-registry.js";
import { MeshStore, type MeshIdentity } from "../src/mesh/store.js";
import {
  registerAgentRunner,
  type FabricHostedRunner,
  type FabricRunnerCapabilities,
  type FabricWorkerLaunchContext,
  type FabricWorkerRunner,
} from "../src/runners.js";
import { collectAgentToolPreviewNodes } from "../src/providers/agents-progress.js";
import { ResidencyClient } from "../src/residency/client.js";
import { ParticipantDirectory } from "../src/topology/participant-directory.js";
import type { AgentRunRecord } from "../src/agents/types.js";

const NONE: FabricRunnerCapabilities = {
  recursiveFabric: false,
  steer: false,
  followUp: false,
  persistentSessions: false,
  kernels: false,
  handoff: false,
  modelDiscovery: false,
  imageInput: false,
  compaction: false,
  questions: false,
  sleep: false,
  writePolicy: false,
};

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const tempRoot = (prefix = "pi-fabric-custom-actor-"): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};

const register = (adapter: FabricWorkerRunner | FabricHostedRunner): void => {
  cleanups.push(registerAgentRunner(adapter));
};

const waitFor = async (check: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const writeEchoWorker = (root: string, runnerId: string): string => {
  const scriptPath = path.join(root, `${runnerId}-worker.mjs`);
  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs";
const ctx = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const { files } = ctx;
const sessionId = ctx.runnerSessionId || "sess-" + ctx.id.slice(0, 8);
const now = Date.now();
const base = {
  id: ctx.id,
  name: ctx.name,
  task: ctx.task,
  status: "running",
  runner: ${JSON.stringify(runnerId)},
  transport: "process",
  cwd: ctx.cwd,
  startedAt: now,
  updatedAt: now,
  turns: 0,
  toolCalls: 0,
  text: "",
  runnerSessionId: sessionId,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
};
const write = (v) => {
  fs.writeFileSync(files.statusFile + ".tmp", JSON.stringify(v));
  fs.renameSync(files.statusFile + ".tmp", files.statusFile);
};
write(base);
fs.appendFileSync(files.logFile, JSON.stringify({
  type: "message_end",
  message: { role: "assistant", content: "session=" + sessionId + " resumed=" + Boolean(ctx.runnerSessionId) },
}) + "\\n");
write({
  ...base,
  status: "completed",
  turns: 1,
  text: "session=" + sessionId + " resumed=" + Boolean(ctx.runnerSessionId),
  usage: { input: 12, output: 6, cacheRead: 0, cacheWrite: 0, cost: 0 },
  updatedAt: Date.now(),
  finishedAt: Date.now(),
});
`,
    "utf8",
  );
  return scriptPath;
};

describe("custom runner launch context & persistSession", () => {
  it("forwards runnerSessionId, extensions, and persistSession to custom persistent worker runners", async () => {
    const root = tempRoot();
    const workerPath = writeEchoWorker(root, "custom-acp");
    const launches: FabricWorkerLaunchContext[] = [];
    register({
      kind: "worker",
      id: "custom-acp",
      label: "Custom ACP",
      capabilities: { ...NONE, persistentSessions: true },
      launch: (context) => {
        launches.push(context);
        const contextFile = path.join(context.runDirectory, "ctx.json");
        fs.writeFileSync(contextFile, JSON.stringify(context));
        return { workerPath, workerArguments: [contextFile] };
      },
    });
    const manager = new AgentManager(process.cwd(), DEFAULT_FABRIC_CONFIG.agents, {
      runRoot: path.join(root, "runs"),
      fullCodeMode: false,
    });
    cleanups.push(() => manager.close());

    const result = await manager.run({
      task: "hello",
      runner: "custom-acp",
      transport: "process",
      extensions: false,
      persistSession: true,
      runnerSessionId: "prev-sess-42",
    });

    expect(result.status).toBe("completed");
    expect(result.runnerSessionId).toBe("prev-sess-42");
    expect(result.text).toBe("session=prev-sess-42 resumed=true");
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({
      runnerSessionId: "prev-sess-42",
      extensions: false,
      persistSession: true,
    });
  });

  it("rejects persistSession:true for a custom runner without persistentSessions", async () => {
    const root = tempRoot();
    register({
      kind: "worker",
      id: "stateless-ext",
      label: "Stateless Ext",
      capabilities: { ...NONE, persistentSessions: false },
      launch: () => ({ workerPath: "/bin/true", workerArguments: [] }),
    });
    const manager = new AgentManager(process.cwd(), DEFAULT_FABRIC_CONFIG.agents, {
      runRoot: path.join(root, "runs"),
      fullCodeMode: false,
    });
    cleanups.push(() => manager.close());

    await expect(
      manager.run({ task: "hello", runner: "stateless-ext", persistSession: true, transport: "process" }),
    ).rejects.toThrow(/persistentSessions/);
  });
});

describe("custom worker runners backing persistent actors", () => {
  it("persists runnerSessionId and resumes a custom worker actor across ActorManager restart", async () => {
    const root = tempRoot();
    const workerPath = writeEchoWorker(root, "custom-acp");
    const launches: FabricWorkerLaunchContext[] = [];
    register({
      kind: "worker",
      id: "custom-acp",
      label: "Custom ACP",
      capabilities: { ...NONE, persistentSessions: true, steer: true, followUp: true },
      launch: (context) => {
        launches.push(context);
        const contextFile = path.join(context.runDirectory, "ctx.json");
        fs.writeFileSync(contextFile, JSON.stringify(context));
        return { workerPath, workerArguments: [contextFile] };
      },
    });

    const mesh = new MeshStore(path.join(root, "mesh"), 64 * 1024, 100);
    const agents = new AgentManager(process.cwd(), DEFAULT_FABRIC_CONFIG.agents, {
      runRoot: path.join(root, "runs"),
      fullCodeMode: false,
    });
    cleanups.push(() => agents.close());
    const identity: MeshIdentity = {
      id: "session:test",
      name: "main",
      kind: "main",
      sessionId: "test",
    };
    const meshConfig = { ...DEFAULT_FABRIC_CONFIG.mesh, actorPollMs: 20 };
    const actorRoot = path.join(root, "actors");

    const first = new ActorManager("test", identity, mesh, meshConfig, agents, () => {}, {
      actorRoot,
      persistent: true,
    });
    cleanups.push(() => first.close());

    const actor = await first.create({
      name: "acp-reviewer",
      instructions: "Review each mailbox item.",
      runner: "custom-acp",
      tools: ["read"],
    });
    expect(actor.runner).toBe("custom-acp");

    const firstReply = await first.ask(actor.id, "first message");
    expect(firstReply.text).toMatch(/^session=sess-[a-f0-9]+ resumed=false$/);
    await waitFor(() => first.status(actor.id).status === "idle");
    const savedSession = /^session=(sess-[a-f0-9]+) /.exec(firstReply.text ?? "")?.[1];
    expect(savedSession).toBeTruthy();
    expect(launches[0]?.runnerSessionId).toBeUndefined();
    expect(launches[0]?.systemPrompt).toContain("custom-acp");
    expect(launches[0]?.systemPrompt).not.toContain("Claude Code tools");

    await first.close();
    cleanups.pop();

    const restored = new ActorManager("test", identity, mesh, meshConfig, agents, () => {}, {
      actorRoot,
      persistent: true,
    });
    cleanups.push(() => restored.close());

    expect(restored.status(actor.id)).toMatchObject({ runner: "custom-acp", status: "idle" });
    const secondReply = await restored.ask(actor.id, "second message");
    expect(secondReply.text).toBe(`session=${savedSession} resumed=true`);
    expect(launches).toHaveLength(2);
    expect(launches[1]?.runnerSessionId).toBe(savedSession);
  });

  it("rejects actors on custom runners that lack persistentSessions or are hosted", async () => {
    const root = tempRoot();
    register({
      kind: "worker",
      id: "ephemeral-worker",
      label: "Ephemeral Worker",
      capabilities: { ...NONE, persistentSessions: false },
      launch: () => ({ workerPath: "/bin/true", workerArguments: [] }),
    });
    register({
      kind: "hosted",
      id: "hosted-ext",
      label: "Hosted Ext",
      capabilities: NONE,
      prepare: () => ({}),
      start: () => {},
      attach: () => {},
      liveness: () => "running",
      stop: () => ({ confirmed: true }),
    });

    const mesh = new MeshStore(path.join(root, "mesh"), 64 * 1024, 100);
    const agents = new AgentManager(process.cwd(), DEFAULT_FABRIC_CONFIG.agents, {
      runRoot: path.join(root, "runs"),
      fullCodeMode: false,
    });
    cleanups.push(() => agents.close());
    const identity: MeshIdentity = {
      id: "session:test",
      name: "main",
      kind: "main",
      sessionId: "test",
    };
    const actors = new ActorManager("test", identity, mesh, DEFAULT_FABRIC_CONFIG.mesh, agents, () => {}, {
      actorRoot: path.join(root, "actors"),
      persistent: false,
    });
    cleanups.push(() => actors.close());

    await expect(
      actors.create({ name: "bad-ephemeral", instructions: "x", runner: "ephemeral-worker" }),
    ).rejects.toThrow(/persistentSessions/);
    await expect(
      actors.create({ name: "bad-hosted", instructions: "x", runner: "hosted-ext" }),
    ).rejects.toThrow(/hosted|persistentSessions/i);
    await expect(
      actors.create({ name: "bad-unknown", instructions: "x", runner: "nonexistent-runner" }),
    ).rejects.toThrow(/Unsupported Fabric agent runner|Invalid Fabric actor runner/);
  });

  it("persists and reloads global actor templates using a custom persistent worker runner", () => {
    const root = tempRoot();
    register({
      kind: "worker",
      id: "custom-acp",
      label: "Custom ACP",
      capabilities: { ...NONE, persistentSessions: true },
      launch: () => ({ workerPath: "/bin/true", workerArguments: [] }),
    });

    const registryPath = path.join(root, "global-actors.json");
    const first = new GlobalActorRegistry(registryPath, 64 * 1024);
    const created = first.create({
      name: "global-acp",
      instructions: "Help out.",
      runner: "custom-acp",
    });
    expect(created.runner).toBe("custom-acp");

    const reloaded = new GlobalActorRegistry(registryPath, 64 * 1024);
    expect(reloaded.resolve("global-acp")?.runner).toBe("custom-acp");
  });

  it("preserves custom runner ids in agents progress preview nodes", () => {
    const record: AgentRunRecord = {
      id: "run-1",
      name: "worker-1",
      task: "work",
      status: "running",
      runner: "custom-acp",
      transport: "process",
      cwd: process.cwd(),
      startedAt: 1000,
      updatedAt: 1000,
      turns: 1,
      toolCalls: 0,
      text: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    };
    const nodes = collectAgentToolPreviewNodes([record], { tools: () => [] });
    expect(nodes[0]?.runner).toBe("custom-acp");
  });

  it("refuses durable custom-runner actors that declare no residentModule", async () => {
    const root = tempRoot();
    register({
      kind: "worker",
      id: "custom-no-resident",
      label: "Custom No Resident",
      capabilities: { ...NONE, persistentSessions: true },
      launch: () => ({ workerPath: "/bin/true", workerArguments: [] }),
    });
    const mesh = new MeshStore(path.join(root, "mesh"), 64 * 1024, 100);
    const participants = new ParticipantDirectory(mesh, {
      enabled: false,
      hostId: "host-test",
      rootId: "root-test",
      identity: { id: "main:test", name: "main", kind: "main", sessionId: "sess-test" },
    });
    cleanups.push(() => participants.close());
    const client = new ResidencyClient({
      mesh,
      participants,
      mainAgent: {
        id: "main:test",
        local: true,
        matches: (id) => id === "main:test",
        info: () => ({
          id: "main:test",
          name: "Main",
          kind: "main",
          status: "idle",
          runner: "pi",
          transport: "host",
          updatedAt: Date.now(),
          pendingMessages: false,
          local: true,
        }),
        deliverAgent: () => ({ queued: true, messageId: "m1", routed: "local" }),
      },
      config: {
        format: 1,
        rootId: "root-test",
        sessionId: "sess-test",
        cwd: process.cwd(),
        projectRoot: process.cwd(),
        meshRoot: path.join(root, "mesh"),
        actorRoot: path.join(root, "actors"),
        residencyRoot: path.join(root, "residency"),
        fullCodeMode: false,
        agents: DEFAULT_FABRIC_CONFIG.agents,
        mesh: DEFAULT_FABRIC_CONFIG.mesh,
        retention: DEFAULT_FABRIC_CONFIG.retention,
        workerPath: path.resolve("src/worker.ts"),
        piBinary: "pi",
        claudeBinary: "claude",
        vedaBinary: "veda",
        fabricExtensionPath: path.resolve("src/index.ts"),
      },
    });
    await expect(
      client.createActor({
        name: "durable-custom",
        instructions: "Persist.",
        residency: "durable",
        runner: "custom-no-resident",
      }),
    ).rejects.toThrow(/residentModule/);
  });
});
