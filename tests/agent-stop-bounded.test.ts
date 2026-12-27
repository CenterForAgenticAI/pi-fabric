import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agents/manager.js";
import { registerAgentRunner } from "../src/agents/runner-registry.js";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";
import { SHELL_HANG_MAX_MS } from "../src/core/shell-limits.js";
import { PiToolsProvider } from "../src/providers/pi-tools-provider.js";
import type { FabricRunnerCapabilities } from "../src/runners.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.unstubAllEnvs();
});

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

describe("AgentManager.stop bounded teardown (caair/pi/pi-stack#797)", () => {
  it("settles with status stopped even when the worker runner stop hook never resolves", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-stop-bounded-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const runnerId = `hangstop-${Math.random().toString(36).slice(2, 8)}`;
    const unregister = registerAgentRunner({
      kind: "worker",
      id: runnerId,
      label: "HangStop",
      capabilities: NONE,
      launch: (context) => {
        const scriptFile = path.join(context.runDirectory, "hang-worker.mjs");
        fs.writeFileSync(
          scriptFile,
          [
            'import fs from "node:fs";',
            `const f = ${JSON.stringify(context.files.statusFile)};`,
            `const rec = { id: ${JSON.stringify(context.id)}, name: ${JSON.stringify(context.name)}, task: ${JSON.stringify(context.task)}, status: "running", runner: ${JSON.stringify(runnerId)}, transport: "process", cwd: ${JSON.stringify(context.cwd)}, startedAt: Date.now(), updatedAt: Date.now(), turns: 0, toolCalls: 0, text: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } };`,
            "fs.writeFileSync(f, JSON.stringify(rec));",
            "setInterval(() => {}, 60_000);",
          ].join("\n"),
        );
        return {
          workerPath: scriptFile,
          workerArguments: [],
        };
      },
      // Never resolves: simulates a hung runner/transport teardown hook.
      stop: () => new Promise<void>(() => {}),
    });
    cleanups.push(unregister);

    const manager = new AgentManager(process.cwd(), { ...DEFAULT_FABRIC_CONFIG.agents, runner: runnerId }, {
      runRoot: root,
      fullCodeMode: false,
    });
    cleanups.push(() => manager.close());

    const spawned = await manager.spawn({
      task: "hang until stopped",
      runner: runnerId,
      transport: "process",
      timeoutMs: 60_000,
    });
    const started = Date.now();
    const stopped = await manager.stop(spawned.id);
    const elapsedMs = Date.now() - started;

    expect(stopped.status).toBe("stopped");
    expect(elapsedMs).toBeLessThan(12_000);
  }, 20_000);
});

describe("PiToolsProvider PI_FABRIC_SHELL_HANG_MS override (caair/pi/pi-stack#287)", () => {
  it("respects PI_FABRIC_SHELL_HANG_MS=0 and caps large values at SHELL_HANG_MAX_MS", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-shell-hang-env-"));
    cleanups.push(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const provider = new PiToolsProvider(cwd, undefined, undefined, {
      powerShellToolDefinitionFactory: undefined,
      getShellHangMs: () => 50,
    });
    const ctx = {
      cwd,
      signal: undefined,
      nestedToolCallId: "call-1",
      parentToolCallId: "parent-1",
      extensionContext: {
        cwd,
        hasUI: false,
        sessionManager: { getSessionId: () => "test-session", getSessionFile: () => undefined },
      } as never,
      update: () => {},
    };

    // With PI_FABRIC_SHELL_HANG_MS=0 a 200 ms foreground command completes inline instead of detaching at 50 ms.
    vi.stubEnv("PI_FABRIC_SHELL_HANG_MS", "0");
    const inlineResult = (await provider.invoke(
      "bash",
      { command: "sleep 0.2 && echo INLINE_OK" },
      ctx,
    )) as { ok: boolean; output: string; details?: { detached?: boolean } };
    expect(inlineResult.ok).toBe(true);
    expect(inlineResult.output).toContain("INLINE_OK");
    expect(inlineResult.details?.detached).not.toBe(true);

    // Invalid env values fall back cleanly to the configured getHangMs without throwing.
    vi.stubEnv("PI_FABRIC_SHELL_HANG_MS", "not-a-number");
    const fallbackResult = (await provider.invoke(
      "bash",
      { command: "echo FALLBACK_OK" },
      { ...ctx, nestedToolCallId: "call-2" },
    )) as { ok: boolean; output: string };
    expect(fallbackResult.ok).toBe(true);
    expect(fallbackResult.output).toContain("FALLBACK_OK");

    // Huge env values stay bounded and never break invocation.
    vi.stubEnv("PI_FABRIC_SHELL_HANG_MS", String(SHELL_HANG_MAX_MS * 10));
    const cappedResult = (await provider.invoke(
      "bash",
      { command: "echo CAPPED_OK" },
      { ...ctx, nestedToolCallId: "call-3" },
    )) as { ok: boolean; output: string };
    expect(cappedResult.ok).toBe(true);
    expect(cappedResult.output).toContain("CAPPED_OK");
  }, 15_000);
});
