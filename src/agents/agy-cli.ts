import type { ChildProcess, SpawnOptions } from "node:child_process";
import path from "node:path";
import crossSpawn from "cross-spawn";
import type { FabricThinking } from "../thinking.js";

const NODE_SCRIPT_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".ts", ".cts", ".mts"]);

const spawnCli = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
): ChildProcess =>
  NODE_SCRIPT_EXTENSIONS.has(path.extname(command).toLowerCase())
    ? crossSpawn(process.execPath, [command, ...args], options)
    : crossSpawn(command, [...args], options);

const MODEL_DISCOVERY_TIMEOUT_MS = 15_000;
const MODEL_DISCOVERY_MAX_CHARS = 2_000_000;

// Fabric portable tool allowlist -> Antigravity built-in tool names.
// Used for validation and permission rule synthesis (without `--agent`, avoiding
// agy 1.5.17+'s 4x custom-agent quota tax).
const AGY_TOOL_GROUPS: Readonly<Record<string, readonly string[]>> = {
  read: ["view_file"],
  grep: ["grep_search"],
  find: ["find_by_name"],
  ls: ["list_dir"],
  edit: ["replace_file_content", "multi_replace_file_content"],
  write: ["write_to_file"],
  bash: ["run_command"],
};

export interface AgyModelInfo {
  value: string;
  resolvedModel: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
}

export interface AgyRunArguments {
  model?: string;
  thinking?: FabricThinking;
  tools: readonly string[];
  schema?: string;
  runnerSessionId?: string;
}

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const mapAgyTools = (tools: readonly string[]): string[] => {
  const mapped: string[] = [];
  for (const tool of tools) {
    const group = Object.hasOwn(AGY_TOOL_GROUPS, tool) ? AGY_TOOL_GROUPS[tool] : undefined;
    if (!group) {
      throw new Error(
        `Agy runner does not support Fabric tool ${JSON.stringify(tool)}. Supported tools: ${Object.keys(
          AGY_TOOL_GROUPS,
        ).join(", ")}`,
      );
    }
    for (const name of group) {
      if (!mapped.includes(name)) mapped.push(name);
    }
  }
  return mapped;
};

export const normalizeAgyModel = (model: string): string => {
  const trimmed = model.trim();
  const normalized = trimmed.startsWith("agy/") ? trimmed.slice("agy/".length) : trimmed;
  if (!normalized) throw new Error("Agy model must include a runtime model value");
  return normalized;
};

const AGY_MODEL_EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh|max)$/i;

export const agyEffort = (thinking: FabricThinking): string =>
  thinking === "off" || thinking === "minimal" ? "low" : thinking;

export const agyModelHasEffortSuffix = (model: string): boolean =>
  AGY_MODEL_EFFORT_SUFFIX_RE.test(normalizeAgyModel(model));

/**
 * Build headless `agy` stream-json CLI arguments.
 *
 * - Never emits `--agent` (avoids agy 1.5.17+'s 4x custom-agent quota tax).
 * - Always passes `--settings` with `enableTerminalSandbox: false` so `agy`
 *   does not try to nest macOS `sandbox-exec` under `nono` or outer Seatbelt.
 * - Omits `--effort` when `--model` already carries an effort suffix
 *   (`-low`, `-medium`, `-high`, `-xhigh`, `-max`), because `agy` exits with
 *   `--model <id> conflicts with --effort=<level>` on any mismatch.
 * - Always places `-p ""` last: `agy` consumes the argument right after `-p`
 *   as the prompt text.
 */
export const buildAgyArguments = (options: AgyRunArguments): string[] => {
  mapAgyTools(options.tools);
  const toolSet = new Set(options.tools);
  const allowBash = toolSet.has("bash");
  const allowWrite = toolSet.has("edit") || toolSet.has("write");

  const deny: string[] = [];
  if (!allowBash) deny.push("command(*)");
  if (!allowWrite) deny.push("write_file(*)");

  const settings: Record<string, unknown> = {
    enableTerminalSandbox: false,
    ...(deny.length > 0 ? { permissions: { deny } } : {}),
  };

  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    "--settings",
    JSON.stringify(settings),
  ];

  if (allowBash && allowWrite) {
    args.push("--dangerously-skip-permissions");
  } else if (allowWrite) {
    args.push("--mode", "accept-edits");
  } else {
    args.push("--mode", "plan");
  }

  if (options.runnerSessionId) args.push("--conversation", options.runnerSessionId);
  const normalizedModel = options.model ? normalizeAgyModel(options.model) : undefined;
  if (normalizedModel) args.push("--model", normalizedModel);
  if (options.thinking && (!normalizedModel || !AGY_MODEL_EFFORT_SUFFIX_RE.test(normalizedModel))) {
    args.push("--effort", agyEffort(options.thinking));
  }
  if (options.schema) args.push("--json-schema", options.schema);

  // Must remain last so `-p` never swallows another flag as prompt text.
  args.push("-p", "");
  return args;
};

/** Build a single NDJSON user turn for `agy --input-format stream-json`. */
export const agyUserMessage = (
  message: string,
  systemPrompt?: string,
): Record<string, unknown> => ({
  event: "user",
  message: {
    role: "user",
    content: systemPrompt
      ? `<system_instructions>\n${systemPrompt}\n</system_instructions>\n\n${message}`
      : message,
  },
});

const parseThoughtLevels = (configOptions: unknown): string[] | undefined => {
  if (!Array.isArray(configOptions)) return undefined;
  for (const entry of configOptions) {
    if (!isRecord(entry) || entry.id !== "thought_level" || !Array.isArray(entry.options)) continue;
    const levels = entry.options
      .map((opt) => (isRecord(opt) ? nonEmptyString(opt.value) : undefined))
      .filter((level): level is string => Boolean(level));
    if (levels.length > 0) return levels;
  }
  return undefined;
};

const parseAcpModels = (result: unknown): AgyModelInfo[] => {
  if (!isRecord(result)) return [];
  const modelsSection = isRecord(result.models) ? result.models : undefined;
  const rawModels = Array.isArray(modelsSection?.availableModels)
    ? modelsSection.availableModels
    : [];
  const supportedEffortLevels = parseThoughtLevels(result.configOptions);

  const parsed: AgyModelInfo[] = [];
  for (const raw of rawModels) {
    if (!isRecord(raw)) continue;
    const modelId = nonEmptyString(raw.modelId);
    if (!modelId) continue;
    const displayName = nonEmptyString(raw.name) ?? modelId;
    parsed.push({
      value: modelId,
      resolvedModel: modelId,
      displayName,
      description: nonEmptyString(raw.description) ?? modelId,
      ...(supportedEffortLevels && supportedEffortLevels.length > 0
        ? { supportsEffort: true, supportedEffortLevels }
        : {}),
    });
  }
  return parsed;
};

/**
 * Zero-inference model discovery via `agy acp --stdio --disable-telemetry`
 * (`initialize` + `session/new`).
 */
export const discoverAgyModels = async (
  binary: string,
  cwd: string,
  timeoutMs = MODEL_DISCOVERY_TIMEOUT_MS,
): Promise<AgyModelInfo[]> =>
  new Promise<AgyModelInfo[]>((resolve, reject) => {
    const child = spawnCli(binary, ["acp", "--stdio", "--disable-telemetry"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let sessionNewSent = false;
    let timeout: NodeJS.Timeout | undefined;
    let forceKill: NodeJS.Timeout | undefined;

    const finish = (error: Error | undefined, models?: AgyModelInfo[]): void => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      try {
        child.stdin?.end();
      } catch {}
      child.kill("SIGTERM");
      forceKill = setTimeout(() => child.kill("SIGKILL"), 1_000);
      forceKill.unref();
      if (error) reject(error);
      else resolve(models ?? []);
    };

    const inspectLines = (): void => {
      const lines = stdout.split("\n");
      stdout = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line) as unknown;
        } catch {
          continue;
        }
        if (!isRecord(parsed)) continue;
        if (parsed.id === 1) {
          if (isRecord(parsed.error)) {
            finish(new Error(nonEmptyString(parsed.error.message) ?? "Agy ACP initialize failed"));
            return;
          }
          if (!sessionNewSent) {
            sessionNewSent = true;
            child.stdin?.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "session/new",
                params: { cwd, mcpServers: [] },
              })}\n`,
            );
          }
          continue;
        }
        if (parsed.id === 2) {
          if (isRecord(parsed.error)) {
            finish(new Error(nonEmptyString(parsed.error.message) ?? "Agy ACP session/new failed"));
            return;
          }
          finish(undefined, parseAcpModels(parsed.result));
          return;
        }
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > MODEL_DISCOVERY_MAX_CHARS) {
        finish(new Error("Agy model discovery output exceeded its safety limit"));
        return;
      }
      inspectLines();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-20_000);
    });
    child.once("error", (error) => finish(error));
    child.once("close", (code) => {
      if (forceKill) clearTimeout(forceKill);
      if (settled) return;
      inspectLines();
      const detail = stderr.trim();
      finish(
        new Error(
          detail ||
            `Agy model discovery exited with code ${code ?? "unknown"} before session/new completed`,
        ),
      );
    });
    child.stdin?.on("error", () => {});
    child.stdin?.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "pi-fabric", version: "1.0.0" },
        },
      })}\n`,
    );
    timeout = setTimeout(() => {
      finish(new Error(`Agy model discovery timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timeout.unref();
  });
