import type { FabricDecisionRecordV1 } from "../protocol.js";
import { DECISION_PREFIX, isDecisionRecord, type DecisionStore } from "./store.js";

export type QuestionOrigin = FabricDecisionRecordV1["raisedBy"];
export type QuestionTarget = { sessionId: string; signal: AbortSignal };

// Only a user hop, or a routed child dialog held for the root, is a human
// prompt. A supervisor's root hop still belongs to the supervising program.
export const humanQuestion = (record: FabricDecisionRecordV1): boolean =>
  record.status === "open" && record.kind === "question" &&
  (record.holder === "user" || (record.holder === "root" && !!record.raisedBy?.runId && !record.escalation));

/** One lane per interactive session. A held wait never occupies the lane. */
class QuestionLanes {
  readonly #tails = new Map<string, Promise<void>>();
  readonly #pending = new Set<string>();

  async run<T>(session: string, id: string | undefined, show: () => Promise<T>): Promise<T | undefined> {
    if (id && this.#pending.has(id)) return undefined;
    if (id) this.#pending.add(id);
    const next = (this.#tails.get(session) ?? Promise.resolve()).then(show);
    const tail = next.then(() => {}, () => {});
    this.#tails.set(session, tail);
    try {
      return await next;
    } finally {
      if (id) this.#pending.delete(id);
      if (this.#tails.get(session) === tail) this.#tails.delete(session);
    }
  }
}

/** Driven by decision wake hints and attachment changes, never an inbox poll. */
export class QuestionInbox {
  readonly lanes = new QuestionLanes();
  readonly #offered = new Set<string>();
  readonly #attempts = new Map<string, { owner: QuestionTarget; controller: AbortController }>();
  readonly #deadlines = new Map<string, ReturnType<typeof setTimeout>>();
  #closed = false;

  constructor(
    readonly store: DecisionStore,
    readonly target: (origin: QuestionOrigin) => QuestionTarget | undefined,
    readonly present: (target: QuestionTarget, id: string, holder: string) => Promise<void>,
  ) {}

  async manual<T>(session: string, suffix: string | undefined, show: () => Promise<T>): Promise<T | undefined> {
    const id = suffix
      ? (await this.store.list({ status: "open", limit: 200 })).find((record) => record.id.endsWith(suffix))?.id
      : undefined;
    return this.lanes.run(session, id, show);
  }

  recover(): void {
    for (const entry of this.store.mesh.listAll(DECISION_PREFIX)) {
      if (isDecisionRecord(entry.value) && entry.key === DECISION_PREFIX + entry.value.id && entry.value.status === "open") {
        this.changed(entry.value);
      }
    }
  }

  changed(record: FabricDecisionRecordV1): void {
    if (this.#closed || record.kind !== "question" || typeof record.raisedBy?.participantId !== "string") return;
    if (record.raisedBy.sessionId !== undefined && typeof record.raisedBy.sessionId !== "string") return;
    if (record.raisedBy.runId !== undefined && typeof record.raisedBy.runId !== "string") return;
    const { id, holder } = record;
    clearTimeout(this.#deadlines.get(id));
    this.#deadlines.delete(id);
    const active = this.#attempts.get(id);
    if (record.status !== "open") {
      active?.controller.abort();
      this.#offered.delete(id);
      return;
    }
    const owner = this.target(record.raisedBy);
    if (active && (owner?.signal !== active.owner.signal || !humanQuestion(record))) active.controller.abort();
    if (!owner) return;
    if (!humanQuestion(record)) {
      // Deadlines are lazy. Wake only this owned record at its next hop.
      if (record.escalation && typeof record.deadline === "number" && Number.isFinite(record.deadline)) {
        const timer = setTimeout(() => {
          void this.store.get(id).then((current) => { if (current) this.changed(current); }).catch(() => undefined);
        }, Math.min(2_147_483_647, Math.max(1, record.deadline - Date.now())));
        timer.unref();
        this.#deadlines.set(id, timer);
      }
      return;
    }
    if (this.#offered.has(id)) return;
    this.#offered.add(id);
    const controller = new AbortController();
    this.#attempts.set(id, { owner, controller });
    const signal = AbortSignal.any([owner.signal, controller.signal]);
    const show = async () => {
      const current = await this.store.get(id);
      if (!current || !humanQuestion(current) || current.holder !== holder) return;
      const target = this.target(current.raisedBy);
      if (!target || target.signal !== owner.signal || signal.aborted) return;
      await this.present({ sessionId: owner.sessionId, signal }, id, holder);
    };
    void this.lanes.run(owner.sessionId, id, show).catch(() => undefined).finally(() => {
      this.#attempts.delete(id);
      if (this.#closed || !this.#offered.has(id)) return;
      const next = this.target(record.raisedBy);
      if (signal.aborted || next?.signal !== owner.signal) {
        this.#offered.delete(id);
        if (next) this.changed(record);
      }
    });
  }

  close(): void {
    this.#closed = true;
    for (const { controller } of this.#attempts.values()) controller.abort();
    this.#attempts.clear();
    for (const timer of this.#deadlines.values()) clearTimeout(timer);
    this.#deadlines.clear();
    this.#offered.clear();
  }
}
