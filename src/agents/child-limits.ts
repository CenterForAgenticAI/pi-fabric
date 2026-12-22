/**
 * Per-child turn limit. agents.maxTurnsPerChild is the default for every child;
 * a request may carry its own `maxTurns`, replacing it for that child only.
 *
 * Rule: `maxTurns` must be a positive integer (a request can never remove the
 * limit) and at most max(agents.maxTurnsPerChildCeiling, agents.maxTurnsPerChild),
 * so a request may lower the limit freely and raise it only up to the ceiling.
 * With no `maxTurns`, the global limit applies unchanged (0 disables it).
 */
export interface ChildTurnLimits {
  maxTurnsPerChild: number;
  /** Absent only where no configuration is at hand (shape check only). */
  maxTurnsPerChildCeiling?: number | undefined;
}

export class FabricChildLimitError extends Error {
  override readonly name = "FabricChildLimitError";
  readonly code = "child_max_turns_out_of_bounds";
  constructor(message: string, readonly maxTurns: unknown, readonly ceiling?: number) {
    super(message);
  }
}

export const isFabricChildLimitError = (error: unknown): error is FabricChildLimitError =>
  error instanceof FabricChildLimitError ||
  (error instanceof Error && (error as { code?: unknown }).code === "child_max_turns_out_of_bounds");

/** The request's `maxTurns`, or undefined when omitted; throws FabricChildLimitError when out of bounds. */
export const checkedChildMaxTurns = (value: unknown, limits?: Partial<ChildTurnLimits>): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new FabricChildLimitError(
      `maxTurns must be a positive integer (got ${JSON.stringify(value)}); omit it to use agents.maxTurnsPerChild`,
      value,
    );
  }
  const ceiling = limits?.maxTurnsPerChildCeiling;
  if (ceiling !== undefined) {
    const allowed = Math.max(ceiling, limits?.maxTurnsPerChild ?? 0);
    if (value > allowed) {
      throw new FabricChildLimitError(
        `maxTurns ${value} exceeds the allowed ceiling of ${allowed} turns (agents.maxTurnsPerChildCeiling); lower it or raise the ceiling in /fabric settings`,
        value,
        allowed,
      );
    }
  }
  return value;
};

/** The turn limit a child launches with: the validated override, else the global limit; 0 means none. */
export const effectiveChildMaxTurns = (value: unknown, limits: ChildTurnLimits): number =>
  checkedChildMaxTurns(value, limits) ?? limits.maxTurnsPerChild;
