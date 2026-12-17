import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Child write confinement passed by the parent as PI_FABRIC_WRITE_POLICY. */
export interface FabricWritePolicy {
  readOnly: boolean;
  /** Canonical absolute roots; empty with readOnly. */
  writableRoots: string[];
  shell: "deny" | "unconfined";
  /**
   * Optional extra extension tool names declared read-only by the host/operator
   * (e.g. `capture.risks[name] === "read"`). Built-in and known file-mutator
   * tools are always refused under `readOnly: true` regardless of this list.
   */
  readOnlyTools?: string[];
}

const DENY_ALL: FabricWritePolicy = { readOnly: true, writableRoots: [], shell: "deny" };
const MAX_READ_ONLY_TOOLS = 256;
const MAX_TOOL_NAME_CHARS = 128;
const VALID_TOOL_NAME = /^[\x21-\x7e]{1,128}$/;
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const SINGLE_PATH_WRITE_TOOLS = new Set([
  "write",
  "edit",
  "replace",
  "replace_match",
  "insert",
  "undo_last_change",
]);
const MULTI_PATH_WRITE_TOOLS = new Set(["copy", "move"]);
/**
 * Container tools that execute nested Fabric/Pi tool calls inside a sandboxed
 * runtime where every nested call is individually checked against
 * `writePolicyDenial` (and native host executors are disabled unless
 * `shell: "unconfined"`). Permitted to enter under `policy.readOnly`, while
 * still treated as potentially mutating for approval gates and cache
 * invalidation when not read-only.
 */
const GUARDED_CONTAINER_TOOLS = new Set([
  "fabric_exec",
  "stack_run_program",
]);
/**
 * Fail-closed allowlist of tools permitted when `policy.readOnly` is true.
 * Every built-in mutator, file-editing extension tool (`replace`, `replace_match`,
 * `insert`, `copy`, `move`, `undo_last_change`), and unknown custom tool is refused
 * unless listed here or declared via `policy.readOnlyTools`. Guarded containers
 * (`fabric_exec`, `stack_run_program`) stay allowed because every nested tool call
 * they make is checked individually against `writePolicyDenial`.
 */
const READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "anchor_grep",
  "fabric_exec",
  "fabric_help",
  "load_skill",
  "search_tools",
  "find_tool",
  "describe_tool",
  "glossary",
  "ask",
  "stack_compose",
  "stack_find",
  "stack_run_program",
  "stack_why",
  "fovea_sketch",
  "fovea_focus",
  "fovea_dwell",
  "fovea_impact",
]);

const isKnownMutatingTool = (toolName: string): boolean =>
  SHELL_TOOLS.has(toolName) || SINGLE_PATH_WRITE_TOOLS.has(toolName) || MULTI_PATH_WRITE_TOOLS.has(toolName);

const isValidToolName = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_TOOL_NAME_CHARS && VALID_TOOL_NAME.test(value);

/** Normalize operator-declared extra read-only extension tool names, dropping built-ins and known mutators. */
export const normalizeReadOnlyTools = (tools: readonly string[] | undefined): string[] | undefined => {
  if (!tools || tools.length === 0) return undefined;
  const cleaned = new Set<string>();
  for (const tool of tools) {
    if (!isValidToolName(tool)) continue;
    if (isKnownMutatingTool(tool) || READ_ONLY_TOOLS.has(tool)) continue;
    cleaned.add(tool);
    if (cleaned.size >= MAX_READ_ONLY_TOOLS) break;
  }
  return cleaned.size > 0 ? [...cleaned].sort() : undefined;
};

/** Extract normalized extra read-only extension tools declared with risk `"read"` in `capture.risks`. */
export const readOnlyToolsFromCaptureRisks = (
  risks: Readonly<Record<string, string>> | undefined,
): string[] | undefined => {
  if (!risks) return undefined;
  const declared: string[] = [];
  for (const [name, risk] of Object.entries(risks)) {
    if (risk === "read") declared.push(name);
  }
  return normalizeReadOnlyTools(declared);
};

export const isGuardedContainerTool = (toolName: string): boolean =>
  GUARDED_CONTAINER_TOOLS.has(toolName);

export const isReadOnlyTool = (
  toolName: string,
  extraReadOnlyTools?: readonly string[],
): boolean => {
  if (isKnownMutatingTool(toolName)) return false;
  if (READ_ONLY_TOOLS.has(toolName)) return true;
  return isValidToolName(toolName) && Array.isArray(extraReadOnlyTools) && extraReadOnlyTools.includes(toolName);
};

/** Malformed policy text fails closed to read-only with shell denied. */
export const readWritePolicy = (
  raw = process.env.PI_FABRIC_WRITE_POLICY,
): FabricWritePolicy | undefined => {
  if (raw === undefined || raw === "") return undefined;
  try {
    const value = JSON.parse(raw) as Partial<FabricWritePolicy>;
    const roots = value.writableRoots;
    if (
      typeof value.readOnly !== "boolean" ||
      (value.shell !== "deny" && value.shell !== "unconfined") ||
      !Array.isArray(roots) ||
      roots.some((root) => typeof root !== "string" || !path.isAbsolute(root))
    ) return DENY_ALL;
    let readOnlyTools: string[] | undefined;
    if (value.readOnlyTools !== undefined) {
      if (
        !Array.isArray(value.readOnlyTools) ||
        value.readOnlyTools.length > MAX_READ_ONLY_TOOLS ||
        value.readOnlyTools.some((entry) => !isValidToolName(entry))
      ) return DENY_ALL;
      readOnlyTools = normalizeReadOnlyTools(value.readOnlyTools);
    }
    return {
      readOnly: value.readOnly,
      writableRoots: value.readOnly ? [] : roots,
      shell: value.shell,
      ...(readOnlyTools ? { readOnlyTools } : {}),
    };
  } catch {
    return DENY_ALL;
  }
};

export const isInside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

// Mirrors Pi's write/edit resolution (unicode spaces, @ prefix, ~, file://).
const resolveToolPath = (input: string, cwd: string): string => {
  let value = input.replace(/[  -   　]/g, " ");
  if (value.startsWith("@")) value = value.slice(1);
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
    return path.join(os.homedir(), value.slice(2));
  }
  if (/^file:\/\//.test(value)) return fileURLToPath(value);
  return path.resolve(cwd, value);
};

/** Real path of the target or its nearest existing ancestor; throws on dangling links. */
const nearestRealPath = (target: string): string => {
  let current = target;
  for (;;) {
    let exists = true;
    try {
      fs.lstatSync(current);
    } catch {
      exists = false;
    }
    if (exists) return path.join(fs.realpathSync(current), path.relative(current, target));
    const parent = path.dirname(current);
    if (parent === current) throw new Error("no existing ancestor");
    current = parent;
  }
};

const firstNonEmptyString = (
  args: Record<string, unknown>,
  keys: readonly string[],
): string | undefined => {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
};

const checkPathInsideWritableRoots = (
  policy: FabricWritePolicy,
  toolName: string,
  raw: string | undefined,
  cwd: string,
  role?: string,
): string | undefined => {
  if (typeof raw !== "string" || raw === "") {
    return role
      ? `Fabric write policy refuses ${toolName}: no ${role} path argument`
      : `Fabric write policy refuses ${toolName}: no path argument`;
  }
  try {
    const lexical = resolveToolPath(raw, cwd);
    const real = nearestRealPath(lexical);
    if (
      policy.writableRoots.some((root) => isInside(root, lexical)) &&
      policy.writableRoots.some((root) => isInside(root, real))
    ) return undefined;
  } catch {
    // Unresolvable paths fail closed.
  }
  return `Fabric write policy refuses ${toolName} outside writable roots: ${raw}`;
};

/** Return a refusal reason, or undefined when the policy allows the call. */
export const writePolicyDenial = (
  policy: FabricWritePolicy,
  toolName: string,
  input: unknown,
  cwd: string,
): string | undefined => {
  if (SHELL_TOOLS.has(toolName)) {
    return policy.shell === "unconfined"
      ? undefined
      : `Fabric write policy refuses ${toolName}: shell commands cannot be confined; the parent must request shell: "unconfined"`;
  }
  if (policy.readOnly) {
    return isReadOnlyTool(toolName, policy.readOnlyTools)
      ? undefined
      : `Fabric write policy refuses ${toolName}: this agent is read-only`;
  }
  const args = typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
  if (SINGLE_PATH_WRITE_TOOLS.has(toolName)) {
    const raw = firstNonEmptyString(args, ["path", "file_path", "filePath", "target"]);
    return checkPathInsideWritableRoots(policy, toolName, raw, cwd);
  }
  if (toolName === "copy") {
    const dest = firstNonEmptyString(args, ["to", "dest", "destination", "target", "targetPath", "destPath", "newPath", "path"]);
    return checkPathInsideWritableRoots(policy, toolName, dest, cwd, "destination");
  }
  if (toolName === "move") {
    const src = firstNonEmptyString(args, ["from", "src", "source", "sourcePath", "oldPath"]);
    const srcDenial = checkPathInsideWritableRoots(policy, toolName, src, cwd, "source");
    if (srcDenial) return srcDenial;
    const dest = firstNonEmptyString(args, ["to", "dest", "destination", "target", "targetPath", "destPath", "newPath"]);
    return checkPathInsideWritableRoots(policy, toolName, dest, cwd, "destination");
  }
  return undefined;
};

/** Child-side guard loaded by the worker with -e only when a policy is set. */
export default function fabricWriteGuard(pi: ExtensionAPI): void {
  const policy = readWritePolicy();
  if (!policy) return;
  pi.on("tool_call", (event, context) => {
    const reason = writePolicyDenial(policy, event.toolName, event.input, context.cwd);
    return reason ? { block: true, reason } : undefined;
  });
}
