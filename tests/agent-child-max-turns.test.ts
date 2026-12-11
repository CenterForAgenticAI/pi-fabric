import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agents/manager.js";
import { checkedChildMaxTurns, effectiveChildMaxTurns, FabricChildLimitError } from "../src/agents/child-limits.js";
import { normalizeAgentRunRequest } from "../src/agents/request.js";
import { readWorkerRecovery, workerRecoveryAuthorityRoot } from "../src/agents/worker-recovery.js";
import { DEFAULT_FABRIC_CONFIG, normalizeFabricConfig } from "../src/config.js";
import { isFabricDurableRefusal } from "../src/core/durable-refusal.js";

const managers: AgentManager[] = [];
const roots: string[] = [];
const pids: number[] = [];

const tempRoot = (prefix: string): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
};

const fakePiManager = (agents: Partial<typeof DEFAULT_FABRIC_CONFIG.agents>): AgentManager => {
  const fakePi = path.resolve("tests/fixtures/fake-pi-rpc.mjs");
  fs.chmodSync(fakePi, 0o755);
  const created = new AgentManager(
    process.cwd(),
    { ...DEFAULT_FABRIC_CONFIG.agents, runner: "pi" as const, ...agents },
    { workerPath: path.resolve("src/worker.ts"), piBinary: fakePi, runRoot: tempRoot("pi-fabric-maxturns-"), fullCodeMode: false },
  );
  managers.push(created);
  return created;
};

const argument = (args: readonly string[], name: string): string | undefined => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};

afterEach(async () => {
  await Promise.allSettled(managers.splice(0).map((created) => created.close()));
  for (const pid of pids.splice(0)) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  }
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(workerRecoveryAuthorityRoot(root), { recursive: true, force: true });
  }
});

describe("per-child maxTurns bounds", () => {
  const limits = { maxTurnsPerChild: 80, maxTurnsPerChildCeiling: 300 };

  it("accepts a positive integer up to the ceiling, lower or higher than the global limit", () => {
    expect(checkedChildMaxTurns(undefined, limits)).toBeUndefined();
    expect(checkedChildMaxTurns(5, limits)).toBe(5);
    expect(checkedChildMaxTurns(300, limits)).toBe(300);
    expect(effectiveChildMaxTurns(200, limits)).toBe(200);
    expect(effectiveChildMaxTurns(undefined, limits)).toBe(80);
    expect(effectiveChildMaxTurns(undefined, { maxTurnsPerChild: 0, maxTurnsPerChildCeiling: 300 })).toBe(0);
  });

  it("lets a global limit above the ceiling stay reachable, and refuses beyond both", () => {
    const wide = { maxTurnsPerChild: 2_000, maxTurnsPerChildCeiling: 300 };
    expect(checkedChildMaxTurns(2_000, wide)).toBe(2_000);
    expect(() => checkedChildMaxTurns(2_001, wide)).toThrow(FabricChildLimitError);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "7", null, true, {}])(
    "refuses %j as a typed error that is not a launch",
    (value) => {
      expect(() => checkedChildMaxTurns(value, limits)).toThrow(FabricChildLimitError);
      try {
        checkedChildMaxTurns(value, limits);
      } catch (error) {
        expect(error).toMatchObject({ name: "FabricChildLimitError", code: "child_max_turns_out_of_bounds" });
      }
    },
  );

  it("names the ceiling when the request is above it", () => {
    expect(() => checkedChildMaxTurns(301, limits)).toThrow(/301 exceeds the allowed ceiling of 300 turns \(agents\.maxTurnsPerChildCeiling\)/);
  });

  it("normalizes agents.maxTurnsPerChildCeiling with a safe default", () => {
    expect(DEFAULT_FABRIC_CONFIG.agents.maxTurnsPerChildCeiling).toBe(1_000);
    expect(normalizeFabricConfig({ agents: { maxTurnsPerChildCeiling: 250 } }).agents.maxTurnsPerChildCeiling).toBe(250);
    expect(normalizeFabricConfig({ agents: { maxTurnsPerChildCeiling: 0 } }).agents.maxTurnsPerChildCeiling).toBe(1);
    expect(normalizeFabricConfig({ agents: { maxTurnsPerChildCeiling: "many" } }).agents.maxTurnsPerChildCeiling).toBe(1_000);
  });
});

describe("agents.run / agents.spawn request parsing", () => {
  const defaults = { runner: "pi" as const, timeoutMs: 1_000, maxTurnsPerChild: 80, maxTurnsPerChildCeiling: 300 };

  it("forwards a bounded maxTurns and omits it when absent", () => {
    expect(normalizeAgentRunRequest({ task: "t", maxTurns: 150 }, defaults).maxTurns).toBe(150);
    expect(normalizeAgentRunRequest({ task: "t" }, defaults)).not.toHaveProperty("maxTurns");
  });

  it("rejects an out-of-bounds maxTurns with the typed error", () => {
    expect(() => normalizeAgentRunRequest({ task: "t", maxTurns: 301 }, defaults)).toThrow(FabricChildLimitError);
    expect(() => normalizeAgentRunRequest({ task: "t", maxTurns: 0 }, defaults)).toThrow(FabricChildLimitError);
    expect(() => normalizeAgentRunRequest({ task: "t", maxTurns: "5" }, defaults)).toThrow(/positive integer/);
  });
});

describe("AgentManager per-child maxTurns", () => {
  it("stops a child at the request's limit, not the global one", async () => {
    // The fake pi ends every turn on a tool call; the global limit would allow 50.
    const manager = fakePiManager({ maxTurnsPerChild: 50 });
    const result = await manager.run({ task: "TOOL_LOOP TOOL_LOOP_TURNS=30", transport: "process", timeoutMs: 10_000, maxTurns: 2 });
    expect(result.status).toBe("timed_out");
    expect(result.error ?? "").toMatch(/2 turns/);
    expect(result.error ?? "").toContain("maxTurns");
    expect(result.turns).toBe(2);
  });

  it("raises the limit above the global one for one child, up to the ceiling", async () => {
    // Global limit 3 would stop this run; maxTurns 6 lets its two tool turns and answer finish.
    const manager = fakePiManager({ maxTurnsPerChild: 3, maxTurnsPerChildCeiling: 10 });
    const clipped = await manager.run({ task: "TOOL_LOOP TOOL_LOOP_TURNS=5", transport: "process", timeoutMs: 10_000 });
    expect(clipped.status).toBe("timed_out");
    expect(clipped.turns).toBe(3);
    const raised = await manager.run({ task: "TOOL_LOOP TOOL_LOOP_TURNS=5", transport: "process", timeoutMs: 10_000, maxTurns: 6 });
    expect(raised.error).toBeUndefined();
    expect(raised.status).toBe("completed");
    expect(raised.turns).toBe(6);
  });

  it("applies a request limit when the global limit is off", async () => {
    const manager = fakePiManager({ maxTurnsPerChild: 0 });
    const result = await manager.run({ task: "TOOL_LOOP TOOL_LOOP_TURNS=30", transport: "process", timeoutMs: 10_000, maxTurns: 4 });
    expect(result.status).toBe("timed_out");
    expect(result.turns).toBe(4);
  });

  it("refuses an out-of-bounds maxTurns before launching anything", async () => {
    const manager = fakePiManager({ maxTurnsPerChild: 3, maxTurnsPerChildCeiling: 10 });
    for (const maxTurns of [0, -2, 2.5, 11]) {
      const error = await manager.run({ task: "never launched", transport: "process", maxTurns }).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(isFabricDurableRefusal(error), String(maxTurns)).toBe(true);
      expect((error as Error).message).toMatch(/maxTurns/);
    }
    expect(manager.list()).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("keeps the override across a durable worker recovery relaunch", async () => {
    vi.stubEnv("PI_FABRIC_DEPTH", "0");
    const root = tempRoot("pi-fabric-maxturns-recovery-");
    const make = (): AgentManager => {
      const created = new AgentManager(
        process.cwd(),
        { ...DEFAULT_FABRIC_CONFIG.agents, budgetUsd: 0, retainRuns: true, transport: "process", sessionExport: false, durableWorkerRecovery: true, maxTurnsPerChild: 50 },
        { workerPath: path.resolve("tests/fixtures/fake-worker.mjs"), runRoot: root },
      );
      managers.push(created);
      return created;
    };
    const first = make();
    const handle = await first.spawn({ task: "REATTACH", runner: "pi-durable", residency: "durable", extensions: false, maxTurns: 7 });
    const runDirectory = path.join(root, handle.id);
    const deadline = Date.now() + 10_000;
    const running = (): boolean => {
      try { return JSON.parse(fs.readFileSync(path.join(runDirectory, "status.json"), "utf8")).status === "running"; } catch { return false; }
    };
    while (!(running() && readWorkerRecovery(runDirectory)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    const recovery = readWorkerRecovery(runDirectory)!;
    pids.push(recovery.pid);
    expect(argument(recovery.launch.workerArguments, "max-turns")).toBe("7");
    await first.close();
    process.kill(-recovery.pid, "SIGKILL");
    while (Date.now() < deadline) {
      try { process.kill(recovery.pid, 0); } catch { break; }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const second = make();
    expect(await second.recoverWorkerRuns()).toEqual([handle.id]);
    const relaunched = readWorkerRecovery(runDirectory)!;
    pids.push(relaunched.pid);
    expect(relaunched.pid).not.toBe(recovery.pid);
    expect(argument(relaunched.launch.workerArguments, "max-turns")).toBe("7");
    fs.writeFileSync(path.join(runDirectory, "release"), "");
    expect((await second.wait(handle.id)).status).toBe("completed");
  }, 30_000);
});
