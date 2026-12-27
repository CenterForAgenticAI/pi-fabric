import { randomUUID } from "node:crypto";
import type {
  FabricPresentAnswerNoteV1,
  FabricPresentAnswerV1,
  FabricPresentQuestionV1,
  FabricQuestionPresentationResultV1,
  FabricQuestionPresentationV1,
  FabricQuestionPresentV1,
  FabricQuestionRenderSurfaceV1,
} from "../protocol.js";
import type { DaemonQuestionPresentationRequest } from "./protocol.js";

// Parsers for question presentations crossing the daemon socket, and the
// daemon's table of attempts waiting for a client's answer. Both sides parse:
// the daemon checks what a renderer hands to `present` and what a client
// answers; the client checks what the daemon asks and what its presenter returns.

const MAX_QUESTIONS = 16;
const MAX_OPTIONS = 64;
const MAX_ID = 128;
const MAX_LINE = 1_000;
const MAX_TEXT = 16_000;
const MAX_REASON = 200;
/** C0 and C1 controls and DEL. */
const LINE_CONTROL = /[\x00-\x1f\x7f-\x9f]/;
/** The same, but tab, line feed and carriage return are allowed in multi-line text. */
const TEXT_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const CATEGORIES: ReadonlySet<unknown> = new Set(["implementation", "scope-product", "security-permission"]);
const SURFACES: ReadonlySet<unknown> = new Set(["child-question", "decisions-command"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isLine = (value: unknown, max = MAX_LINE): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && !LINE_CONTROL.test(value);
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= MAX_TEXT && !TEXT_CONTROL.test(value);
const isIndex = (value: unknown, length: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value < length;
const optional = <T>(value: unknown, check: (value: unknown) => value is T): value is T | undefined =>
  value === undefined || check(value);
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";

/** Unique in-range indices, or undefined. */
const indices = (value: unknown, length: number): number[] | undefined => {
  if (!Array.isArray(value) || value.length > length) return undefined;
  const seen = new Set<number>();
  for (const item of value) {
    if (!isIndex(item, length) || seen.has(item)) return undefined;
    seen.add(item);
  }
  return [...seen];
};

const parseQuestion = (value: unknown): FabricPresentQuestionV1 | undefined => {
  if (!isRecord(value) || !isLine(value.id, MAX_ID) || !isText(value.question)) return undefined;
  if (!optional(value.description, isText) || !Array.isArray(value.options) || value.options.length > MAX_OPTIONS) return undefined;
  const options: FabricPresentQuestionV1["options"] = [];
  for (const option of value.options) {
    if (!isRecord(option) || !isLine(option.label) || !optional(option.description, isText)) return undefined;
    options.push({ label: option.label, ...(option.description !== undefined ? { description: option.description } : {}) });
  }
  if (!optional(value.multi, isBoolean) || !optional(value.allowCustom, isBoolean)) return undefined;
  if (value.recommended !== undefined && !isIndex(value.recommended, options.length)) return undefined;
  if (value.confidence !== undefined && !isIndex(value.confidence, 101)) return undefined;
  if (value.category !== undefined && !CATEGORIES.has(value.category)) return undefined;
  let defaults: number[] | undefined;
  if (value.defaults !== undefined) {
    defaults = value.multi === true ? indices(value.defaults, options.length) : undefined;
    if (!defaults) return undefined;
  }
  return {
    id: value.id,
    question: value.question,
    ...(value.description !== undefined ? { description: value.description } : {}),
    options,
    ...(value.multi !== undefined ? { multi: value.multi } : {}),
    ...(value.recommended !== undefined ? { recommended: value.recommended } : {}),
    ...(value.confidence !== undefined ? { confidence: value.confidence } : {}),
    ...(defaults !== undefined ? { defaults } : {}),
    ...(value.allowCustom !== undefined ? { allowCustom: value.allowCustom } : {}),
    ...(value.category !== undefined ? { category: value.category as NonNullable<FabricPresentQuestionV1["category"]> } : {}),
  };
};

/** A copy of a valid presentation, or undefined. */
export const parseFabricQuestionPresentationV1 = (value: unknown): FabricQuestionPresentationV1 | undefined => {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.questions)) return undefined;
  if (value.questions.length === 0 || value.questions.length > MAX_QUESTIONS) return undefined;
  const questions: FabricPresentQuestionV1[] = [];
  const ids = new Set<string>();
  for (const item of value.questions) {
    const question = parseQuestion(item);
    if (!question || ids.has(question.id)) return undefined;
    ids.add(question.id);
    questions.push(question);
  }
  if (!optional(value.notice, isLine) || !optional(value.personOnly, isBoolean)) return undefined;
  if (value.deadline !== undefined && !(typeof value.deadline === "number" && Number.isFinite(value.deadline) && value.deadline > 0)) {
    return undefined;
  }
  let text: FabricQuestionPresentationV1["text"];
  if (value.text !== undefined) {
    if (!isRecord(value.text) || !optional(value.text.placeholder, isLine)) return undefined;
    // A text surface is one free-text question, with no stand-in option.
    const only = questions.length === 1 ? questions[0] : undefined;
    if (!only || only.options.length > 0 || only.allowCustom === false) return undefined;
    text = value.text.placeholder !== undefined ? { placeholder: value.text.placeholder } : {};
  } else if (questions.some((question) => question.options.length === 0)) {
    return undefined;
  }
  return {
    version: 1,
    questions,
    ...(value.notice !== undefined ? { notice: value.notice } : {}),
    ...(value.personOnly !== undefined ? { personOnly: value.personOnly } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(value.deadline !== undefined ? { deadline: value.deadline } : {}),
  };
};

const parseNotes = (value: unknown, selected: readonly number[], customText: string | undefined): FabricPresentAnswerNoteV1[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const notes: FabricPresentAnswerNoteV1[] = [];
  const targets = new Set<string>();
  for (const item of value) {
    if (!isRecord(item) || !isRecord(item.target) || !isText(item.text)) return undefined;
    const { kind, index } = item.target;
    let note: FabricPresentAnswerNoteV1;
    if (kind === "custom" && customText !== undefined) note = { target: { kind: "custom" }, text: item.text };
    else if (kind === "option" && typeof index === "number" && selected.includes(index)) note = { target: { kind: "option", index }, text: item.text };
    else return undefined;
    const key = note.target.kind === "custom" ? "custom" : `option:${note.target.index}`;
    if (targets.has(key)) return undefined;
    targets.add(key);
    notes.push(note);
  }
  return notes;
};

const parseAnswer = (question: FabricPresentQuestionV1, value: unknown): FabricPresentAnswerV1 | undefined => {
  // `defaulted` is a timeout pick; a client never times out, the renderer does.
  if (!isRecord(value) || value.id !== question.id || value.status !== "answered" || value.defaulted !== undefined) return undefined;
  const selected = indices(value.selected, question.options.length);
  if (!selected || (question.multi !== true && selected.length > 1)) return undefined;
  if (!optional(value.customText, isText) || !optional(value.note, isText)) return undefined;
  const customText = value.customText;
  if (customText !== undefined && question.allowCustom === false) return undefined;
  if (selected.length === 0 && customText === undefined) return undefined;
  let notes: FabricPresentAnswerNoteV1[] | undefined;
  if (value.notes !== undefined) {
    notes = parseNotes(value.notes, selected, customText);
    if (!notes) return undefined;
  }
  return {
    id: question.id,
    status: "answered",
    selected,
    ...(customText !== undefined ? { customText } : {}),
    ...(value.note !== undefined ? { note: value.note } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };
};

const oneLine = (value: string, max: number): string => value.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim().slice(0, max);

/**
 * A copy of a valid result for `presentation`, or undefined. An answer covers
 * every question in canonical order with in-range indices; an unavailable
 * reason is cut to one line.
 */
export const parseFabricQuestionPresentationResultV1 = (
  value: unknown,
  presentation: FabricQuestionPresentationV1,
): FabricQuestionPresentationResultV1 | undefined => {
  if (!isRecord(value)) return undefined;
  switch (value.status) {
    case "answered": {
      if (!Array.isArray(value.answers) || value.answers.length !== presentation.questions.length) return undefined;
      if (!optional(value.comment, isText)) return undefined;
      const answers: FabricPresentAnswerV1[] = [];
      for (const [index, question] of presentation.questions.entries()) {
        const answer = parseAnswer(question, value.answers[index]);
        if (!answer) return undefined;
        answers.push(answer);
      }
      return { status: "answered", answers, ...(value.comment !== undefined ? { comment: value.comment } : {}) };
    }
    case "dismissed":
    case "cancelled":
    case "declined":
      return { status: value.status };
    case "unavailable": {
      const reason = typeof value.reason === "string" ? oneLine(value.reason, MAX_REASON) : "";
      return reason ? { status: "unavailable", reason } : { status: "unavailable" };
    }
    default:
      return undefined;
  }
};

/** A copy of a valid daemon-to-client request, or undefined. */
export const parseDaemonQuestionPresentationRequest = (value: unknown): DaemonQuestionPresentationRequest | undefined => {
  if (!isRecord(value) || !isLine(value.attemptId, MAX_ID) || !isLine(value.conversationId, 256)) return undefined;
  if (!SURFACES.has(value.surface)) return undefined;
  if (typeof value.requestedAt !== "number" || !Number.isFinite(value.requestedAt) || value.requestedAt < 0) return undefined;
  const presentation = parseFabricQuestionPresentationV1(value.presentation);
  if (!presentation) return undefined;
  return {
    attemptId: value.attemptId,
    conversationId: value.conversationId,
    surface: value.surface as FabricQuestionRenderSurfaceV1,
    presentation,
    requestedAt: value.requestedAt,
  };
};

/** How the daemon reaches the interactive client of a conversation. */
export interface QuestionPresentationTransport {
  /** Send `request` to the conversation's interactive client; return its id, or undefined when none is attached. */
  deliver(request: DaemonQuestionPresentationRequest): string | undefined;
  /** Tell `clientId` to withdraw `request`. */
  cancel(clientId: string, request: DaemonQuestionPresentationRequest): void;
}

interface PendingAttempt {
  clientId: string | undefined;
  request: DaemonQuestionPresentationRequest;
  settle: (result: FabricQuestionPresentationResultV1) => void;
}

export type QuestionPresentationAnswerResult = { accepted: true } | { accepted: false; error: string };

/**
 * Question presentations waiting for a client. Each attempt has a fresh id and
 * belongs to the client it was delivered to; an answer from any other client,
 * or for an attempt already settled, is refused. Settling an attempt only
 * resolves the renderer's `present` call: the renderer decides what it means.
 */
export class QuestionPresentationAttempts {
  readonly #pending = new Map<string, PendingAttempt>();
  readonly #transport: QuestionPresentationTransport;
  readonly #newId: () => string;
  readonly #now: () => number;

  constructor(transport: QuestionPresentationTransport, options: { newId?: () => string; now?: () => number } = {}) {
    this.#transport = transport;
    this.#newId = options.newId ?? randomUUID;
    this.#now = options.now ?? Date.now;
  }

  get size(): number {
    return this.#pending.size;
  }

  /** The `present` function handed to renderers of one conversation and surface. */
  bind(conversationId: string, surface: FabricQuestionRenderSurfaceV1): FabricQuestionPresentV1 {
    return (presentation, options) => this.#present(conversationId, surface, presentation, options.signal);
  }

  #present(
    conversationId: string,
    surface: FabricQuestionRenderSurfaceV1,
    value: unknown,
    signal: AbortSignal,
  ): Promise<FabricQuestionPresentationResultV1> {
    const presentation = parseFabricQuestionPresentationV1(value);
    if (!presentation) return Promise.resolve({ status: "unavailable", reason: "invalid question presentation" });
    if (signal.aborted) return Promise.resolve({ status: "cancelled" });
    const request: DaemonQuestionPresentationRequest = {
      attemptId: this.#newId(),
      conversationId,
      surface,
      presentation,
      requestedAt: this.#now(),
    };
    const { attemptId } = request;
    if (this.#pending.has(attemptId)) return Promise.resolve({ status: "unavailable", reason: "duplicate attempt id" });
    return new Promise((resolve) => {
      const onAbort = (): void => {
        const clientId = attempt.clientId;
        attempt.settle({ status: "cancelled" });
        if (clientId === undefined) return;
        try {
          this.#transport.cancel(clientId, request);
        } catch {
          // The client is gone; its disconnect needs no withdrawal.
        }
      };
      const attempt: PendingAttempt = {
        clientId: undefined,
        request,
        settle: (result) => {
          if (this.#pending.get(attemptId) !== attempt) return;
          this.#pending.delete(attemptId);
          signal.removeEventListener("abort", onAbort);
          resolve(result);
        },
      };
      this.#pending.set(attemptId, attempt);
      signal.addEventListener("abort", onAbort, { once: true });
      let clientId: string | undefined;
      try {
        clientId = this.#transport.deliver(request);
      } catch {
        clientId = undefined;
      }
      if (clientId === undefined) attempt.settle({ status: "unavailable", reason: "no interactive client" });
      else attempt.clientId = clientId;
    });
  }

  /** Apply `clientId`'s answer. A malformed result settles the attempt `unavailable`. */
  answer(clientId: string, params: unknown): QuestionPresentationAnswerResult {
    if (!isRecord(params) || typeof params.attemptId !== "string") {
      return { accepted: false, error: "invalid question presentation answer" };
    }
    const attempt = this.#pending.get(params.attemptId);
    if (!attempt) return { accepted: false, error: "unknown or finished question presentation attempt" };
    if (attempt.clientId !== clientId) return { accepted: false, error: "question presentation attempt belongs to another client" };
    const result = parseFabricQuestionPresentationResultV1(params.result, attempt.request.presentation);
    if (!result) {
      attempt.settle({ status: "unavailable", reason: "invalid question presentation result" });
      return { accepted: false, error: "invalid question presentation result" };
    }
    attempt.settle(result);
    return { accepted: true };
  }

  /** `clientId` disconnected: its attempts settle `unavailable`. */
  clientGone(clientId: string): void {
    for (const attempt of [...this.#pending.values()]) {
      if (attempt.clientId === clientId) attempt.settle({ status: "unavailable", reason: "client disconnected" });
    }
  }
}
