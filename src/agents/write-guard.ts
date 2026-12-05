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
}

const DENY_ALL: FabricWritePolicy = { readOnly: true, writableRoots: [], shell: "deny" };
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const SINGLE_PATH_WRITE_TOOLS = new Set([
  "write",
  "edit",
  "replace",
  "replace_match",
  "insert",
  "undo_last_change",
]);
/**
 * Fail-closed allowlist of tools permitted when `policy.readOnly` is true.
 * Every built-in mutator, file-editing extension tool (`replace`, `replace_match`,
 * `insert`, `copy`, `move`, `undo_last_change`), and unknown custom tool is refused
 * unless listed here. `fabric_exec` stays allowed as a container because every nested
 * tool call it makes is checked individually against `writePolicyDenial` (and native
 * host executors are disabled while a write policy is active).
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
]);

export const isReadOnlyTool = (toolName: string): boolean => READ_ONLY_TOOLS.has(toolName);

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
    return { readOnly: value.readOnly, writableRoots: value.readOnly ? [] : roots, shell: value.shell };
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
    return READ_ONLY_TOOLS.has(toolName)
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
