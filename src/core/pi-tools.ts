export const PI_CORE_TOOL_NAMES = [
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
] as const;

export type PiCoreToolName = (typeof PI_CORE_TOOL_NAMES)[number];

/** A tool guideline about "a codemode script" (Pi native codemode results); see core-override-guidance.ts. */
export const isCodemodeScriptGuideline = (guideline: string): boolean => /\bcodemode script\b/i.test(guideline);

/** Return non-empty tool promptGuidelines entries when defined, or undefined when empty. */
export const normalizePromptGuidelines = (
  guidelines: readonly string[] | undefined,
): string[] | undefined => {
  if (!Array.isArray(guidelines) || guidelines.length === 0) return undefined;
  const normalized = guidelines.filter((rule): rule is string => typeof rule === "string" && rule.trim().length > 0);
  return normalized.length > 0 ? normalized : undefined;
};

const PI_SHELL_TOOL_NAMES = ["bash", "powershell"] as const;
export type PiShellToolName = (typeof PI_SHELL_TOOL_NAMES)[number];

export const isPiShellToolName = (name: string): name is PiShellToolName =>
  name === "bash" || name === "powershell";

export const isPiShellRef = (ref: string): boolean =>
  ref === "pi.bash" || ref === "pi.powershell";

export const PI_CORE_TOOL_NAME_SET: ReadonlySet<string> = new Set(PI_CORE_TOOL_NAMES);
