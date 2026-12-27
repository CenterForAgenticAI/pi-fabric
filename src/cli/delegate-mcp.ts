import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readOnlyToolsFromCaptureRisks, type FabricWritePolicy } from "../agents/child-env.js";
import { loadFabricConfig } from "../config.js";
import { FabricDaemonClient, type DaemonClientOptions, type DaemonSettlementEvent } from "../daemon/client.js";
import {
  computeDaemonBuildHash,
  resolveDaemonPaths,
  type DaemonConversationStatus,
  type DaemonConversationSummary,
  type DaemonCreateConversationParams,
} from "../daemon/protocol.js";
import type { FabricThinking } from "../thinking.js";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const SERVER_NAME = "pi-fabric-delegate";

const MAX_TASK_CHARS = 200_000;
const MAX_SYSTEM_PROMPT_CHARS = 64_000;
const MAX_SUMMARY_CHARS = 32_000;
const MAX_ENTRY_TEXT_CHARS = 4_000;
const MAX_TURNS = 500;
const MIN_WAIT_MS = 1_000;
const MAX_WAIT_MS = 3_600_000;
// Below the 180s limit some MCP clients put on a single tool call.
const DEFAULT_WAIT_MS = 120_000;
const MAX_INSPECT_LIMIT = 100;
const DEFAULT_INSPECT_LIMIT = 20;

const VALID_THINKING = new Set<FabricThinking>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const HERDR_ENV_PREFIXES = ["HERDR_", "HC_"] as const;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Re-resolve the original launcher, not import.meta.url (pinned by Node at startup). */
export function createDelegateRouter(options: DaemonClientOptions, launcher = process.env.PI_FABRIC_LAUNCHER ?? process.argv[1]) {
  const pinned = options.runtimeDir || options.stateDir || options.buildHash ||
    process.env.PI_FABRIC_DAEMON_DIR || process.env.PI_FABRIC_DAEMON_STATE_DIR;
  const retired = new Map<string, DaemonClientOptions>();
  const clients = new Set<FabricDaemonClient>();
  let current = options;
  let installed: string | undefined;
  let refreshing: Promise<void> | undefined;
  let closed = false;

  function resolveInstalled() {
    if (pinned || !launcher) return;
    const file = fs.realpathSync(launcher);
    if (file === installed) return;
    const bootstrapEntry = path.resolve(path.dirname(file), "../daemon/bootstrap.js");
    if (!fs.existsSync(bootstrapEntry)) {
      if (installed) throw new Error("Installed Fabric daemon bootstrap not found");
      return;
    }
    const buildHash = computeDaemonBuildHash(pathToFileURL(file).href);
    if (current.buildHash && current.buildHash !== buildHash) retired.set(current.buildHash, current);
    retired.delete(buildHash);
    current = { ...options, buildHash, bootstrapEntry };
    installed = file;
  }

  async function drain() {
    for (const [hash, target] of retired) {
      if (closed) return;
      const client = await FabricDaemonClient.connectExisting(target);
      if (!client) continue;
      clients.add(client);
      try {
        if (target !== retired.get(hash) || closed) continue;
        const result = await client.call<{ draining: boolean }>("drain");
        if (!result.draining) process.stderr.write(`delegate-mcp drain ${hash}: ${sanitizeLine(JSON.stringify(result), 1000)}\n`);
      } finally {
        clients.delete(client);
        client.close();
      }
    }
  }

  async function refresh() {
    resolveInstalled();
    return refreshing ??= drain().finally(() => { refreshing = undefined; });
  }

  resolveInstalled();
  return {
    refresh,
    async getClient(runId?: string) {
      resolveInstalled();
      let target = current;
      if (runId && retired.size) {
        const { DatabaseSync } = await import("node:sqlite");
        for (const generation of retired.values()) {
          const { indexDbPath } = resolveDaemonPaths(generation);
          if (!fs.existsSync(indexDbPath)) continue;
          const db = new DatabaseSync(indexDbPath, { readOnly: true });
          try {
            if (db.prepare("SELECT 1 FROM conversations WHERE id = ?").get(runId)) {
              target = { ...generation, ...(current.bootstrapEntry ? { bootstrapEntry: current.bootstrapEntry } : {}) };
              break;
            }
          } finally { db.close(); }
        }
      }
      // A request owns its connection through create + submit or wait + get. Never replay writes.
      const client = await FabricDaemonClient.ensureConnected(target);
      if (closed) {
        client.close();
        throw new Error("delegate-mcp is shutting down");
      }
      clients.add(client);
      return client;
    },
    releaseClient(client: FabricDaemonClient) {
      clients.delete(client);
      client.close();
    },
    close() {
      closed = true;
      for (const client of clients) client.close();
      clients.clear();
    },
  };
}

export interface DelegateMcpOptions {
  getClient: (runId?: string) => Promise<FabricDaemonClient>;
  releaseClient?: (client: FabricDaemonClient) => void;
  defaultCwd?: string;
  agentDir?: string;
  version?: string;
  signal?: AbortSignal;
}

class RequestAbortedError extends Error {
  constructor(message = "request aborted") {
    super(message);
    this.name = "RequestAbortedError";
  }
}

/** Run one daemon operation, giving up on it as soon as the caller goes away. */
function raceWithAbort<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new RequestAbortedError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new RequestAbortedError());
    signal.addEventListener("abort", onAbort, { once: true });
    operation()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function combineSignals(signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  if (active.length === 0) return new AbortController().signal;
  return active.length === 1 ? active[0]! : AbortSignal.any(active);
}

function requestKey(id: string | number): string {
  return `${typeof id}:${String(id)}`;
}

function readPackageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * Remove Herdr/HC environment variables so delegated Tier 2 Pi/Fabric sessions
 * and an auto-started shared daemon never inherit caller pane-binding context.
 */
export function stripHerdrEnvironment(env: NodeJS.ProcessEnv = process.env): string[] {
  const removed: string[] = [];
  for (const key of Object.keys(env)) {
    if (HERDR_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      delete env[key];
      removed.push(key);
    }
  }
  return removed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeLine(value: string, maxChars = 240): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 14)} [truncated]`;
}

function capText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n...[truncated ${value.length - maxChars} chars]`;
}

function assertSingleLineToken(value: unknown, field: string, maxChars = 160): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  if (CONTROL_CHAR_RE.test(value)) throw new Error(`${field} must not contain control characters`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${field} must be non-empty`);
  if (trimmed.length > maxChars) throw new Error(`${field} exceeds ${maxChars} chars`);
  return trimmed;
}

function parseOptionalString(value: unknown, field: string, maxChars: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  if (value.length > maxChars) throw new Error(`${field} exceeds ${maxChars} chars`);
  return value;
}

function parseOptionalSingleLine(value: unknown, field: string, maxChars = 160): string | undefined {
  if (value === undefined || value === null) return undefined;
  return assertSingleLineToken(value, field, maxChars);
}

function parseOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
  return value;
}

function parseOptionalInt(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseOptionalStringArray(
  value: unknown,
  field: string,
  maxItems = 64,
  maxItemChars = 256,
): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of strings`);
  if (value.length > maxItems) throw new Error(`${field} exceeds ${maxItems} items`);
  return value.map((item, i) => assertSingleLineToken(item, `${field}[${i}]`, maxItemChars));
}

function resolveExistingDirectory(raw: unknown, fallback: string, field: string): string {
  const candidate = raw === undefined || raw === null ? fallback : assertSingleLineToken(raw, field, 4_096);
  const resolved = path.resolve(candidate);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`${field} does not exist: ${sanitizeLine(resolved, 200)}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${field} is not a directory: ${sanitizeLine(resolved, 200)}`);
  }
  return resolved;
}

function extractEntryText(entry: unknown): { role?: string; text: string } | undefined {
  if (!isRecord(entry)) return undefined;
  const modelMessages = Array.isArray(entry.model) ? entry.model : undefined;
  if (modelMessages && modelMessages.length > 0) {
    const texts: string[] = [];
    let role: string | undefined;
    for (const msg of modelMessages) {
      if (!isRecord(msg)) continue;
      if (typeof msg.role === "string") role = msg.role;
      if (typeof msg.content === "string" && msg.content.trim()) {
        texts.push(msg.content);
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!isRecord(block)) continue;
          if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
            texts.push(block.text);
          } else if (block.type === "toolCall" && typeof block.name === "string") {
            texts.push(`[toolCall:${block.name}]`);
          }
        }
      }
    }
    if (texts.length > 0 || role) {
      return {
        ...(role ? { role } : {}),
        text: capText(texts.join("\n"), MAX_ENTRY_TEXT_CHARS),
      };
    }
  }
  if (typeof entry.text === "string") {
    return {
      ...(typeof entry.role === "string" ? { role: entry.role } : {}),
      text: capText(entry.text, MAX_ENTRY_TEXT_CHARS),
    };
  }
  return undefined;
}

function formatConversation(summary: DaemonConversationSummary) {
  return {
    runId: summary.id,
    status: summary.status,
    name: summary.name,
    cwd: summary.cwd,
    ...(summary.model ? { model: summary.model } : {}),
    ...(summary.thinking ? { thinking: summary.thinking } : {}),
    turns: summary.turns,
    toolCalls: summary.toolCalls,
    usage: summary.usage,
    ...(summary.lastError ? { lastError: sanitizeLine(summary.lastError, 500) } : {}),
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    attachCommand: `pi-fabric attach ${summary.id}`,
  };
}

/** A settled wait never reports an active status, even when a follow-up is already running. */
function settledStatus(summary: DaemonConversationSummary, settlement: DaemonSettlementEvent): DaemonConversationStatus {
  if (summary.status !== "running" && summary.status !== "waiting" && summary.status !== "sleeping") return summary.status;
  if (settlement.reason === "aborted") return "stopped";
  if (settlement.status !== "done" || settlement.error) return "failed";
  return summary.kind === "agent" ? "completed" : "idle";
}

function toolOk(payload: unknown) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: "text", text: sanitizeLine(message, 500) }],
  };
}

export const DELEGATE_MCP_TOOLS = [
  {
    name: "start",
    description:
      "Start a delegated Pi + pi-fabric session (or send a follow-up to an existing runId) on the host daemon outside the caller sandbox. Returns runId immediately; follow with wait/status/inspect/cancel.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["task"],
      properties: {
        task: { type: "string", description: "Prompt/task for the delegated Pi + pi-fabric session." },
        cwd: { type: "string", description: "Existing working directory (repo or worktree). Defaults to server cwd." },
        runId: { type: "string", description: "Existing delegated runId to continue with a follow-up task." },
        name: { type: "string", description: "Short display name for the delegated session." },
        model: { type: "string", description: "Optional model selector (e.g. provider/id)." },
        provider: { type: "string", description: "Optional provider restriction." },
        thinking: {
          type: "string",
          enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
          description: "Optional thinking level.",
        },
        tools: {
          type: "array",
          items: { type: "string" },
          description: "Optional portable tool allowlist.",
        },
        fullCodeMode: { type: "boolean", description: "Enable Fabric full-code mode (default true)." },
        systemPrompt: { type: "string", description: "Optional system prompt override." },
        appendSystemPrompt: { type: "string", description: "Optional appended system prompt." },
        maxTurns: { type: "integer", minimum: 1, maximum: MAX_TURNS, description: "Optional turn cap." },
        readOnly: { type: "boolean", description: "Disallow file writes and shell execution." },
        writableRoots: {
          type: "array",
          items: { type: "string" },
          description: "Restrict writes to these directories when readOnly is false.",
        },
      },
    },
  },
  {
    name: "status",
    description: "Check status, turns, tool calls, and token usage for a delegated runId, or list recent runs.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        runId: { type: "string", description: "Delegated conversation runId. Omit to list recent runs." },
        cwd: { type: "string", description: "Optional cwd filter when listing runs." },
        limit: { type: "integer", minimum: 1, maximum: MAX_INSPECT_LIMIT, description: "Max runs to list (default 20)." },
      },
    },
  },
  {
    name: "wait",
    description: "Wait for a delegated runId to settle (up to timeoutMs) and return its final summary, status, and usage.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "Delegated conversation runId to wait on." },
        timeoutMs: {
          type: "integer",
          minimum: MIN_WAIT_MS,
          maximum: MAX_WAIT_MS,
          description: `Wait timeout in milliseconds (default ${DEFAULT_WAIT_MS}). Some MCP clients end a tool call after 180000 ms (180s), so stay below that and call wait again if the run has not settled.`,
        },
      },
    },
  },
  {
    name: "cancel",
    description: "Abort a running delegated session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "Delegated conversation runId to abort." },
      },
    },
  },
  {
    name: "inspect",
    description: "Inspect recent transcript entries and latest assistant response for a delegated runId.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "Delegated conversation runId to inspect." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_INSPECT_LIMIT,
          description: `Max recent entries to return (default ${DEFAULT_INSPECT_LIMIT}).`,
        },
      },
    },
  },
] as const;

export function createDelegateMcpHandler(options: DelegateMcpOptions) {
  const defaultCwd = options.defaultCwd ?? process.cwd();
  const version = options.version ?? readPackageVersion();
  const inflight = new Map<string, AbortController>();

  async function callTool(name: string, rawArgs: unknown, callerSignal: AbortSignal) {
    const args = rawArgs === undefined ? {} : rawArgs;
    if (!isRecord(args)) return toolError("arguments must be a JSON object");

    let client: FabricDaemonClient | undefined;
    const run = <T>(operation: () => Promise<T>): Promise<T> => raceWithAbort(operation, callerSignal);
    const connect = (runId?: string): Promise<FabricDaemonClient> => run(async () => {
      const connected = await options.getClient(runId);
      // The caller left while this was connecting, so nobody else will release it.
      if (callerSignal.aborted) options.releaseClient?.(connected);
      else client = connected;
      return connected;
    });
    try {
      switch (name) {
        case "start": {
          const taskRaw = parseOptionalString(args.task, "task", MAX_TASK_CHARS);
          if (!taskRaw || !taskRaw.trim()) throw new Error("task must be a non-empty string");

          const existingRunId = parseOptionalSingleLine(args.runId, "runId");
          const daemon = await connect(existingRunId);

          if (existingRunId) {
            const summary = await run(() => daemon.getConversation(existingRunId));
            const submitted = await run(() => daemon.submit({
              conversationId: summary.id,
              content: taskRaw,
              whenBusy: "followUp",
            }));
            const updated = await run(() => daemon.getConversation(summary.id));
            return toolOk({
              ...formatConversation(updated),
              submissionId: submitted.submissionId,
              continued: true,
            });
          }

          const cwd = resolveExistingDirectory(args.cwd, defaultCwd, "cwd");
          const runName = parseOptionalSingleLine(args.name, "name", 120) ?? (path.basename(cwd) || "delegated");
          const model = parseOptionalSingleLine(args.model, "model", 160);
          const provider = parseOptionalSingleLine(args.provider, "provider", 80);
          const thinkingRaw = parseOptionalSingleLine(args.thinking, "thinking", 32);
          let thinking: FabricThinking | undefined;
          if (thinkingRaw !== undefined) {
            if (!VALID_THINKING.has(thinkingRaw as FabricThinking)) {
              throw new Error(`Invalid thinking level: ${thinkingRaw}`);
            }
            thinking = thinkingRaw as FabricThinking;
          }
          const tools = parseOptionalStringArray(args.tools, "tools", 64, 80);
          const fullCodeMode = parseOptionalBoolean(args.fullCodeMode, "fullCodeMode") ?? true;
          const systemPrompt = parseOptionalString(args.systemPrompt, "systemPrompt", MAX_SYSTEM_PROMPT_CHARS);
          const appendSystemPrompt = parseOptionalString(
            args.appendSystemPrompt,
            "appendSystemPrompt",
            MAX_SYSTEM_PROMPT_CHARS,
          );
          const maxTurns = parseOptionalInt(args.maxTurns, "maxTurns", 1, MAX_TURNS);
          const readOnly = parseOptionalBoolean(args.readOnly, "readOnly") ?? false;
          const writableRootsRaw = parseOptionalStringArray(args.writableRoots, "writableRoots", 32, 4_096);
          const writableRoots = writableRootsRaw?.map((root) => path.resolve(cwd, root));

          let writePolicy: FabricWritePolicy | undefined;
          if (readOnly || (writableRoots && writableRoots.length > 0)) {
            let readOnlyTools: string[] | undefined;
            try {
              const paths = resolveDaemonPaths(options.agentDir ? { agentDir: options.agentDir } : {});
              const config = loadFabricConfig({ cwd, agentDir: paths.agentDir, projectTrusted: false });
              readOnlyTools = readOnlyToolsFromCaptureRisks(config.capture.risks);
            } catch {
              // Missing/unreadable config falls back cleanly to built-in READ_ONLY_TOOLS.
            }
            writePolicy = {
              readOnly,
              writableRoots: readOnly ? [] : (writableRoots ?? []),
              shell: readOnly ? "deny" : "unconfined",
              ...(readOnlyTools ? { readOnlyTools } : {}),
            };
          }

          const createParams: DaemonCreateConversationParams = {
            kind: "session",
            delegated: true,
            cwd,
            name: runName,
            fullCodeMode,
            recursive: true,
            piExtensionsEnabled: true,
            ...(model ? { model } : {}),
            ...(provider ? { provider } : {}),
            ...(thinking ? { thinking } : {}),
            ...(tools ? { tools } : {}),
            ...(systemPrompt ? { systemPrompt } : {}),
            ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
            ...(maxTurns !== undefined ? { maxTurns } : {}),
            ...(writePolicy ? { writePolicy } : {}),
          };

          const created = await run(() => daemon.createConversation(createParams));
          const submitted = await run(() => daemon.submit({
            conversationId: created.id,
            content: taskRaw,
            whenBusy: "followUp",
          }));
          const latest = await run(() => daemon.getConversation(created.id).catch(() => created));
          return toolOk({
            ...formatConversation(latest),
            submissionId: submitted.submissionId,
            continued: false,
          });
        }

        case "status": {
          const runId = parseOptionalSingleLine(args.runId, "runId");
          const daemon = await connect(runId);
          if (runId) {
            const summary = await run(() => daemon.getConversation(runId));
            return toolOk(formatConversation(summary));
          }
          const cwdFilter =
            args.cwd !== undefined && args.cwd !== null
              ? resolveExistingDirectory(args.cwd, defaultCwd, "cwd")
              : undefined;
          const limit = parseOptionalInt(args.limit, "limit", 1, MAX_INSPECT_LIMIT) ?? DEFAULT_INSPECT_LIMIT;
          const listed = await run(() => daemon.listConversations({
            kind: "session",
            ...(cwdFilter ? { cwd: cwdFilter } : {}),
            limit,
          }));
          return toolOk({
            runs: listed.conversations.map(formatConversation),
          });
        }

        case "wait": {
          const runId = assertSingleLineToken(args.runId, "runId");
          const timeoutMs =
            parseOptionalInt(args.timeoutMs, "timeoutMs", MIN_WAIT_MS, MAX_WAIT_MS) ?? DEFAULT_WAIT_MS;
          const daemon = await connect(runId);

          try {
            const settlement = await run(() => daemon.wait(runId, timeoutMs));
            const summary = await run(() => daemon.getConversation(runId));
            return toolOk({
              ...formatConversation(summary),
              status: settledStatus(summary, settlement),
              settled: true,
              settlementStatus: settlement.status,
              ...(settlement.reason ? { reason: sanitizeLine(settlement.reason, 200) } : {}),
              summary: capText(settlement.text ?? "", MAX_SUMMARY_CHARS),
              ...(settlement.structured !== undefined ? { structured: settlement.structured } : {}),
              ...(settlement.error ? { error: sanitizeLine(settlement.error, 500) } : {}),
            });
          } catch (error) {
            if (error instanceof RequestAbortedError || callerSignal.aborted) throw new RequestAbortedError();
            const message = error instanceof Error ? error.message : String(error);
            if (message.includes("Timed out waiting")) {
              const summary = await run(() => daemon.getConversation(runId));
              return toolOk({
                ...formatConversation(summary),
                settled: false,
                timedOut: true,
              });
            }
            throw error;
          }
        }

        case "cancel": {
          const runId = assertSingleLineToken(args.runId, "runId");
          const daemon = await connect(runId);
          const res = await run(() => daemon.abort(runId));
          const summary = await run(() => daemon.getConversation(runId).catch(() => undefined));
          return toolOk({
            runId,
            ok: res.ok,
            ...(summary ? { status: summary.status } : {}),
          });
        }

        case "inspect": {
          const runId = assertSingleLineToken(args.runId, "runId");
          const limit = parseOptionalInt(args.limit, "limit", 1, MAX_INSPECT_LIMIT) ?? DEFAULT_INSPECT_LIMIT;
          const daemon = await connect(runId);
          const summary = await run(() => daemon.getConversation(runId));
          const page = await run(() => daemon.entries({
            conversationId: runId,
            limit,
            order: "descending",
          }));
          const entries = page.items
            .map(extractEntryText)
            .filter((item): item is NonNullable<typeof item> => item !== undefined)
            .reverse();
          let lastAssistantText = "";
          for (let i = entries.length - 1; i >= 0; i--) {
            if (entries[i]!.role === "assistant" && entries[i]!.text) {
              lastAssistantText = entries[i]!.text;
              break;
            }
          }
          return toolOk({
            ...formatConversation(summary),
            lastAssistantText: capText(lastAssistantText, MAX_SUMMARY_CHARS),
            entries,
          });
        }

        default:
          return toolError(`Unknown tool: ${sanitizeLine(name, 80)}`);
      }
    } catch (error) {
      if (error instanceof RequestAbortedError || callerSignal.aborted) throw new RequestAbortedError();
      return toolError(error instanceof Error ? error.message : String(error));
    } finally {
      if (client) options.releaseClient?.(client);
    }
  }

  return async function handleMessage(msg: unknown, requestSignal?: AbortSignal): Promise<JsonRpcResponse | null> {
    if (!isRecord(msg)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request: expected object" },
      };
    }
    const hasId = msg.id !== undefined;
    const id = (typeof msg.id === "string" || typeof msg.id === "number" || msg.id === null) ? msg.id : null;
    const method = typeof msg.method === "string" ? msg.method : "";

    if (!method) {
      if (!hasId) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid JSON-RPC request: missing method" },
      };
    }

    // Notifications carry no id and expect no response.
    if (!hasId) {
      if (method === "notifications/cancelled" && isRecord(msg.params)) {
        const reqId = msg.params.requestId;
        if (typeof reqId === "string" || typeof reqId === "number") {
          inflight.get(requestKey(reqId))?.abort(new RequestAbortedError("cancelled"));
        }
      }
      return null;
    }

    switch (method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version },
          },
        };
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: DELEGATE_MCP_TOOLS } };
      case "tools/call": {
        const params = isRecord(msg.params) ? msg.params : {};
        const toolName = typeof params.name === "string" ? params.name : "";
        if (!toolName) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Missing params.name for tools/call" },
          };
        }
        const reqController = new AbortController();
        const key = id !== null ? requestKey(id) : undefined;
        if (key !== undefined) inflight.set(key, reqController);
        const callerSignal = combineSignals([options.signal, requestSignal, reqController.signal]);
        try {
          const result = await callTool(toolName, params.arguments, callerSignal);
          if (callerSignal.aborted) return null;
          return { jsonrpc: "2.0", id, result };
        } catch (error) {
          if (error instanceof RequestAbortedError || callerSignal.aborted) return null;
          throw error;
        } finally {
          if (key !== undefined) inflight.delete(key);
        }
      }
      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${sanitizeLine(method, 80)}` },
        };
    }
  };
}

function delegateMcpUsage(): string {
  return [
    "Usage: pi-fabric delegate-mcp [options]",
    "",
    "Run a stdio MCP server exposing Tier 1 -> Tier 2 delegation over pi-fabric's shared daemon.",
    "",
    "Options:",
    "  --agent-dir <dir>    Override Pi agent directory",
    "  --state-dir <dir>    Override daemon state directory",
    "  --runtime-dir <dir>  Override daemon runtime directory",
    "  -h, --help           Show this help",
  ].join("\n");
}

function parseDelegateMcpArgs(argv: string[]): { help: boolean; daemonOptions: DaemonClientOptions } {
  const daemonOptions: DaemonClientOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const take = (): string => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`Missing value for ${arg}`);
      return path.resolve(next);
    };
    switch (arg) {
      case "-h":
      case "--help":
        return { help: true, daemonOptions };
      case "--agent-dir":
        daemonOptions.agentDir = take();
        break;
      case "--state-dir":
        daemonOptions.stateDir = take();
        break;
      case "--runtime-dir":
        daemonOptions.runtimeDir = take();
        break;
      default:
        throw new Error(`Unknown delegate-mcp option: ${arg}`);
    }
  }
  return { help: false, daemonOptions };
}

export async function runDelegateMcpCli(argv: string[]): Promise<number> {
  let parsed: { help: boolean; daemonOptions: DaemonClientOptions };
  try {
    parsed = parseDelegateMcpArgs(argv);
  } catch (error) {
    process.stderr.write(`pi-fabric delegate-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (parsed.help) {
    process.stdout.write(`${delegateMcpUsage()}\n`);
    return 0;
  }

  // Strip Herdr/HC context before connecting or auto-starting the shared daemon.
  stripHerdrEnvironment(process.env);

  const router = createDelegateRouter(parsed.daemonOptions);
  const refresh = setInterval(() => void router.refresh().catch((error) => {
    process.stderr.write(`delegate-mcp upgrade: ${sanitizeLine(String(error), 300)}\n`);
  }), 5000);
  refresh.unref();

  const shutdown = new AbortController();
  let outputClosed = false;
  const stopTransport = (reason: string, closeOutput = false): void => {
    if (closeOutput) outputClosed = true;
    if (!shutdown.signal.aborted) shutdown.abort(new Error(reason));
  };
  const onStdoutBroken = (): void => stopTransport("stdout_closed", true);
  process.stdout.on("error", onStdoutBroken);
  process.stdout.on("close", onStdoutBroken);

  const handleMessage = createDelegateMcpHandler({
    ...router,
    defaultCwd: process.cwd(),
    ...(parsed.daemonOptions.agentDir ? { agentDir: parsed.daemonOptions.agentDir } : {}),
    signal: shutdown.signal,
  });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const onSignal = (): void => {
    stopTransport("signal", true);
    rl.close();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const writeResponse = (response: JsonRpcResponse): void => {
    if (outputClosed || process.stdout.destroyed) return;
    try {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    } catch {
      onStdoutBroken();
    }
  };

  const pending = new Set<Promise<void>>();

  await new Promise<void>((resolve) => {
    rl.on("line", (rawLine) => {
      if (shutdown.signal.aborted) return;
      const line = rawLine.trim();
      if (!line) return;
      let parsedMsg: unknown;
      try {
        parsedMsg = JSON.parse(line);
      } catch {
        writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: invalid JSON" },
        });
        return;
      }
      if (!isRecord(parsedMsg)) {
        writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid JSON-RPC request: expected object" },
        });
        return;
      }
      const message = parsedMsg;
      const task = handleMessage(message, shutdown.signal)
        .then((res) => {
          if (res) writeResponse(res);
        })
        .catch((error) => {
          if (shutdown.signal.aborted) return;
          const id =
            typeof message.id === "string" || typeof message.id === "number" || message.id === null
              ? message.id
              : null;
          if (message.id !== undefined) {
            writeResponse({
              jsonrpc: "2.0",
              id,
              error: {
                code: -32603,
                message: sanitizeLine(error instanceof Error ? error.message : String(error), 400),
              },
            });
          }
        })
        .finally(() => {
          pending.delete(task);
        });
      pending.add(task);
    });

    rl.once("close", () => {
      // Release every call before waiting for it: a silent daemon must not hold the process open.
      stopTransport("stdin_eof");
      router.close();
      void Promise.allSettled([...pending]).then(() => resolve());
    });
  });

  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  process.stdout.off("error", onStdoutBroken);
  process.stdout.off("close", onStdoutBroken);
  clearInterval(refresh);
  return 0;
}
