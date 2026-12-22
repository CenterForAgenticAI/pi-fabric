const FABRIC_DURABLE_REFUSAL_MARKER = Symbol.for("pi-fabric.durable-refusal.v1");

/**
 * Actionable refusal whose message is safe and intended to surface directly to callers
 * (including inside `fabric_exec` programs and across daemon shard IPC boundaries).
 * Any non-refusal error thrown by a granted provider action stays masked as
 * `Fabric action <ref> failed` and is routed to `onError`.
 */
export class FabricDurableRefusal extends Error {
  override readonly name = "FabricDurableRefusal";
  readonly [FABRIC_DURABLE_REFUSAL_MARKER] = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/**
 * Cross-realm / cross-bundle check for `FabricDurableRefusal` so refusals constructed
 * in separate compiled chunks or worker boundaries preserve their actionable message.
 */
export function isFabricDurableRefusal(error: unknown): error is FabricDurableRefusal {
  return (
    error instanceof FabricDurableRefusal ||
    (error instanceof Error &&
      (error as { [FABRIC_DURABLE_REFUSAL_MARKER]?: unknown })[FABRIC_DURABLE_REFUSAL_MARKER] === true)
  );
}
