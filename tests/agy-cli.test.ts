import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  agyEffort,
  agyUserMessage,
  buildAgyArguments,
  discoverAgyModels,
  mapAgyTools,
  normalizeAgyModel,
} from "../src/agents/agy-cli.js";
import { getAgentRunner } from "../src/agents/runner-registry.js";
import { launchWrapperEnvironment } from "../src/agents/transports/process-utils.js";
import { normalizeFabricConfig } from "../src/config.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Agy CLI argument and message builders", () => {
  it("normalizes agy/ model prefixes and thinking levels", () => {
    expect(normalizeAgyModel("agy/gemini-4-neon-high")).toBe("gemini-4-neon-high");
    expect(normalizeAgyModel("  gemini-4-carbon-low  ")).toBe("gemini-4-carbon-low");
    expect(() => normalizeAgyModel("agy/")).toThrow();

    expect(agyEffort("off")).toBe("low");
    expect(agyEffort("minimal")).toBe("low");
    expect(agyEffort("low")).toBe("low");
    expect(agyEffort("medium")).toBe("medium");
    expect(agyEffort("high")).toBe("high");
    expect(agyEffort("xhigh")).toBe("xhigh");
    expect(agyEffort("max")).toBe("max");
  });

  it("maps supported Fabric portable tools and rejects unknown tools", () => {
    expect(mapAgyTools(["read", "grep", "find", "ls"])).toEqual([
      "view_file",
      "grep_search",
      "find_by_name",
      "list_dir",
    ]);
    expect(mapAgyTools(["edit", "write", "bash"])).toEqual([
      "replace_file_content",
      "multi_replace_file_content",
      "write_to_file",
      "run_command",
    ]);
    expect(() => mapAgyTools(["read", "not_a_real_tool"])).toThrow(/not_a_real_tool/);
  });

  it("builds stream-json flags with -p '' last, never uses --agent, and disables nested terminal sandbox", () => {
    const args = buildAgyArguments({
      tools: ["read", "grep", "find", "ls", "edit", "write", "bash"],
      model: "agy/gemini-pro-orchestrator",
      thinking: "high",
      schema: '{"type":"object"}',
      runnerSessionId: "conv-123",
    });

    expect(args).not.toContain("--agent");
    expect(args.slice(-2)).toEqual(["-p", ""]);
    expect(args).toContain("--input-format");
    expect(args).toContain("--output-format");
    expect(args).toContain("--disable-slash-commands");
    expect(args).toContain("--dangerously-skip-permissions");
    expect(args).toContain("--conversation");
    expect(args[args.indexOf("--conversation") + 1]).toBe("conv-123");
    expect(args[args.indexOf("--model") + 1]).toBe("gemini-pro-orchestrator");
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
    expect(args[args.indexOf("--json-schema") + 1]).toBe('{"type":"object"}');

    const settingsIdx = args.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThan(-1);
    const settings = JSON.parse(args[settingsIdx + 1]!) as { enableTerminalSandbox?: boolean };
    expect(settings.enableTerminalSandbox).toBe(false);
  });

  it("omits --effort when the agy model already encodes an effort suffix so agy does not reject conflicts", () => {
    const suffixed = buildAgyArguments({
      tools: ["read", "bash"],
      model: "agy/gemini-4-hydrogen-low",
      thinking: "medium",
    });
    expect(suffixed[suffixed.indexOf("--model") + 1]).toBe("gemini-4-hydrogen-low");
    expect(suffixed).not.toContain("--effort");

    const xhighSuffixed = buildAgyArguments({
      tools: ["read"],
      model: "agy/gemini-4-neon-xhigh",
      thinking: "low",
    });
    expect(xhighSuffixed[xhighSuffixed.indexOf("--model") + 1]).toBe("gemini-4-neon-xhigh");
    expect(xhighSuffixed).not.toContain("--effort");

    const noModel = buildAgyArguments({
      tools: ["read"],
      thinking: "minimal",
    });
    expect(noModel[noModel.indexOf("--effort") + 1]).toBe("low");
  });

  it("applies restrictive mode and permission deny rules when bash or write tools are excluded", () => {
    const readOnlyArgs = buildAgyArguments({
      tools: ["read", "grep", "find", "ls"],
    });
    expect(readOnlyArgs).not.toContain("--dangerously-skip-permissions");
    expect(readOnlyArgs[readOnlyArgs.indexOf("--mode") + 1]).toBe("plan");
    const roSettings = JSON.parse(readOnlyArgs[readOnlyArgs.indexOf("--settings") + 1]!) as {
      enableTerminalSandbox?: boolean;
      permissions?: { deny?: string[] };
    };
    expect(roSettings.enableTerminalSandbox).toBe(false);
    expect(roSettings.permissions?.deny).toContain("command(*)");
    expect(roSettings.permissions?.deny).toContain("write_file(*)");

    const noBashArgs = buildAgyArguments({
      tools: ["read", "edit", "write"],
    });
    expect(noBashArgs).not.toContain("--dangerously-skip-permissions");
    expect(noBashArgs[noBashArgs.indexOf("--mode") + 1]).toBe("accept-edits");
    const nbSettings = JSON.parse(noBashArgs[noBashArgs.indexOf("--settings") + 1]!) as {
      permissions?: { deny?: string[] };
    };
    expect(nbSettings.permissions?.deny).toContain("command(*)");
    expect(nbSettings.permissions?.deny).not.toContain("write_file(*)");
  });

  it("formats stream-json user messages with event: 'user' and optional <system_instructions>", () => {
    expect(agyUserMessage("Hello")).toEqual({
      event: "user",
      message: { role: "user", content: "Hello" },
    });
    expect(agyUserMessage("Hello", "Be brief.")).toEqual({
      event: "user",
      message: {
        role: "user",
        content: "<system_instructions>\nBe brief.\n</system_instructions>\n\nHello",
      },
    });
  });

  it("discovers models via zero-inference agy acp initialize + session/new handshake", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-agy-acp-"));
    tempDirs.push(dir);
    const fakeAgy = path.join(dir, "fake-agy.mjs");
    fs.writeFileSync(
      fakeAgy,
      [
        "import readline from 'node:readline';",
        "if (process.argv[2] !== 'acp') process.exit(2);",
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');",
        "  } else if (msg.method === 'session/new') {",
        "    process.stdout.write(JSON.stringify({",
        "      jsonrpc: '2.0',",
        "      id: msg.id,",
        "      result: {",
        "        sessionId: 'sess-1',",
        "        models: { availableModels: [",
        "          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },",
        "          { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' }",
        "        ] },",
        "        configOptions: [{ id: 'thought_level', options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] }]",
        "      }",
        "    }) + '\\n');",
        "  }",
        "});",
      ].join("\n"),
    );

    const models = await discoverAgyModels(fakeAgy, dir, 5_000);
    expect(models).toEqual([
      {
        value: "gemini-4-neon-high",
        resolvedModel: "gemini-4-neon-high",
        displayName: "Gemini 4 Neon (High)",
        description: "gemini-4-neon-high",
        supportsEffort: true,
        supportedEffortLevels: ["low", "high", "xhigh"],
      },
      {
        value: "gemini-4-carbon-low",
        resolvedModel: "gemini-4-carbon-low",
        displayName: "Gemini 4 Carbon (Low)",
        description: "gemini-4-carbon-low",
        supportsEffort: true,
        supportedEffortLevels: ["low", "high", "xhigh"],
      },
    ]);
  });

  it("registers agy as a built-in worker runner, normalizes config.agents.agy, and forwards PI_FABRIC_LAUNCH_RUNNER", () => {
    const adapter = getAgentRunner("agy");
    expect(adapter).toBeDefined();
    expect(adapter?.kind).toBe("worker");
    expect(adapter?.capabilities).toMatchObject({
      recursiveFabric: false,
      steer: true,
      followUp: true,
      persistentSessions: true,
      modelDiscovery: true,
      imageInput: false,
    });

    const cfg = normalizeFabricConfig({
      agents: { runner: "agy", agy: { binary: "/custom/agy", model: "gemini-4-neon-high" } },
    });
    expect(cfg.agents.runner).toBe("agy");
    expect(cfg.agents.agy).toEqual({ binary: "/custom/agy", model: "gemini-4-neon-high" });

    const env = launchWrapperEnvironment({
      id: "run-1",
      name: "worker",
      cwd: "/tmp",
      workerPath: "/tmp/worker.js",
      workerArguments: [],
      launchWrapper: {
        argv: ["/usr/local/bin/pi-nono-wrap"],
        runDirectory: "/tmp/run",
        depth: 1,
        runner: "agy",
      },
    });
    expect(env.PI_FABRIC_LAUNCH_RUNNER).toBe("agy");
  });
});

describe("Agy worker stream-json lifecycle", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const distWorker = path.join(repoRoot, "dist", "worker.js");

  it("streams init/step_update/result, tracks tools and cumulative usage without double-counting, and handles follow-up", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-agy-worker-"));
    tempDirs.push(dir);
    const fakeAgy = path.join(dir, "fake-agy-stream.mjs");
    fs.writeFileSync(
      fakeAgy,
      [
        "import readline from 'node:readline';",
        "const args = process.argv.slice(2);",
        "if (args[args.length - 2] !== '-p' || args[args.length - 1] !== '') process.exit(12);",
        "if (args.includes('--agent')) process.exit(13);",
        "const rl = readline.createInterface({ input: process.stdin });",
        "const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
        "emit({ event: 'init', conversation_id: 'agy-conv-99', init: { model: 'gemini-4-neon-high', cwd: process.cwd(), tools: ['view_file', 'run_command'], permission_mode: 'always-proceed' } });",
        "let turns = 0;",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.event !== 'user' || !msg.message?.content) process.exit(14);",
        "  turns += 1;",
        "  if (turns === 1) {",
        "    if (!msg.message.content.includes('<system_instructions>')) process.exit(15);",
        "    emit({ event: 'step_update', step_update: { conversation_id: 'agy-conv-99', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'view_file' } });",
        "    emit({ event: 'step_update', step_update: { conversation_id: 'agy-conv-99', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'view_file' } });",
        "    emit({ event: 'step_update', step_update: { conversation_id: 'agy-conv-99', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Part 1 ' } });",
        "    emit({ event: 'step_update', step_update: { conversation_id: 'agy-conv-99', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'done', usage: { input_tokens: 100, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 40 } } });",
        "    emit({ event: 'result', result: { conversation_id: 'agy-conv-99', status: 'SUCCESS', response: 'Part 1 done', num_turns: 1, usage: { input_tokens: 100, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 40 } } });",
        "  } else {",
        "    emit({ event: 'step_update', step_update: { conversation_id: 'agy-conv-99', step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'Follow-up ok', usage: { input_tokens: 20, output_tokens: 4, thinking_tokens: 0, cache_read_tokens: 80 } } });",
        "    emit({ event: 'result', result: { conversation_id: 'agy-conv-99', status: 'SUCCESS', response: 'Follow-up ok', num_turns: 2, usage: { input_tokens: 120, output_tokens: 14, thinking_tokens: 5, cache_read_tokens: 120 } } });",
        "  }",
        "});",
      ].join("\n"),
    );

    const taskFile = path.join(dir, "task.txt");
    const statusFile = path.join(dir, "status.json");
    const lifecycleFile = path.join(dir, "lifecycle.jsonl");
    const logFile = path.join(dir, "events.jsonl");
    const steerFile = path.join(dir, "steer.jsonl");
    fs.writeFileSync(taskFile, "Inspect the workspace");
    fs.writeFileSync(
      steerFile,
      `${JSON.stringify({ type: "follow_up", id: "f1", message: "Now summarize", ts: Date.now() })}\n`,
    );

    const workerEntry = fs.existsSync(distWorker) ? distWorker : path.join(repoRoot, "src", "worker.ts");
    const runtime = fs.existsSync(distWorker) ? process.execPath : "bun";
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(
        runtime,
        [
          workerEntry,
          "--id", "run-agy-1",
          "--runner", "agy",
          "--name", "agy-test",
          "--task-file", taskFile,
          "--status-file", statusFile,
          "--lifecycle-file", lifecycleFile,
          "--log-file", logFile,
          "--steer-file", steerFile,
          "--cwd", dir,
          "--pi-binary", "pi",
          "--claude-binary", "claude",
          "--agy-binary", fakeAgy,
          "--veda-binary", "veda",
          "--veda-backend", "agy",
          "--veda-persona", "worker",
          "--timeout-ms", "15000",
          "--depth", "1",
          "--full-code-mode", "false",
          "--extensions", "false",
          "--tools", JSON.stringify(["read", "bash", "edit", "write"]),
          "--granted-risks", "[]",
          "--transport", "process",
          "--system-prompt", "Stay concise.",
        ],
        { cwd: dir, stdio: ["ignore", "pipe", "pipe"] },
      );
      child.on("error", reject);
      child.on("close", (code) => resolve(code));
    });

    expect(exitCode).toBe(0);
    const status = JSON.parse(fs.readFileSync(statusFile, "utf8")) as {
      status: string;
      runnerSessionId?: string;
      turns: number;
      toolCalls: number;
      text: string;
      usage: { input: number; output: number; cacheRead: number };
    };
    expect(status.status).toBe("completed");
    expect(status.runnerSessionId).toBe("agy-conv-99");
    expect(status.turns).toBe(2);
    expect(status.toolCalls).toBe(1);
    expect(status.text).toBe("Follow-up ok");
    expect(status.usage).toMatchObject({ input: 120, output: 19, cacheRead: 120 });
  });
});
