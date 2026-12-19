/**
 * Per-session "background work is running" probes, shared through `globalThis` so the
 * interactive host can ask whether a window's Fabric tasks or agents are still active
 * without importing the extension's module instance.
 */

type BusyProbe = () => boolean;

const REGISTRY_KEY = Symbol.for("pi-fabric.session-busy-probes");

function registry(): Map<string, BusyProbe> {
  const holder = globalThis as typeof globalThis & { [REGISTRY_KEY]?: Map<string, BusyProbe> };
  return (holder[REGISTRY_KEY] ??= new Map());
}

/** Register `probe` for `sessionId`; the returned stop removes it unless a newer probe replaced it. */
export function registerSessionBusyProbe(sessionId: string, probe: BusyProbe): () => void {
  const probes = registry();
  probes.set(sessionId, probe);
  return () => {
    if (probes.get(sessionId) === probe) probes.delete(sessionId);
  };
}

/** True when the session's probe reports work, or throws (an unreadable session counts as busy). */
export function isSessionBusy(sessionId: string): boolean {
  const probe = registry().get(sessionId);
  if (!probe) return false;
  try {
    return probe();
  } catch {
    return true;
  }
}
