import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  parseDaemonQuestionPresentationRequest,
  parseFabricQuestionPresentationResultV1,
} from "../daemon/question-presentation.js";
import type { DaemonAnswerQuestionPresentationParams, DaemonQuestionPresentationRequest } from "../daemon/protocol.js";
import {
  FABRIC_LOCAL_QUESTION_PRESENTER_EXPORT,
  type FabricLocalQuestionPresenterFactoryV1,
  type FabricLocalQuestionPresenterHostV1,
  type FabricLocalQuestionPresenterV1,
  type FabricQuestionPresentationResultV1,
} from "../protocol.js";

// Client side of daemon question presentation. The client, not the daemon,
// names the presenter: a local module path from the person's own client
// settings. The client imports that one module on first use and creates one
// presenter for its lifetime, handing it the client TUI's primitives.

const MODULE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts"]);
/** A URL scheme such as `https:` or `data:`; a Windows drive (`C:\\`) is not one. */
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]+:|^[A-Za-z]:(?![\\/])/;

export type QuestionPresenterEntry = { ok: true; path: string } | { ok: false; error: string };

/**
 * Check a configured presenter entry: an absolute path to an existing local
 * module file. URLs (remote, `data:`, `file:`) and relative paths are refused.
 * Returns undefined when nothing is configured.
 */
export function resolveQuestionPresenterEntry(value: unknown): QuestionPresenterEntry | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return { ok: false, error: "Question presenter entry must be a path" };
  if (URL_SCHEME.test(value)) return { ok: false, error: "Question presenter entry must be a local path, not a URL" };
  if (!path.isAbsolute(value)) return { ok: false, error: "Question presenter entry must be an absolute path" };
  if (!MODULE_EXTENSIONS.has(path.extname(value).toLowerCase())) {
    return { ok: false, error: "Question presenter entry must be a .js, .mjs, .cjs, .ts or .mts module" };
  }
  let real: string;
  try {
    real = fs.realpathSync(value);
    if (!fs.statSync(real).isFile()) return { ok: false, error: "Question presenter entry is not a file" };
  } catch {
    return { ok: false, error: "Question presenter entry does not exist" };
  }
  return { ok: true, path: real };
}

export interface QuestionPresenterLoader {
  /** Import the entry and create its presenter, once; later calls share it. */
  load(): Promise<FabricLocalQuestionPresenterV1>;
  /** Dispose the presenter, once. */
  dispose(): void;
}

export type ImportQuestionPresenterModule = (url: string) => Promise<Record<string, unknown>>;

const importModule: ImportQuestionPresenterModule = (url) => import(url) as Promise<Record<string, unknown>>;

/** One presenter for one client, from the local module at `entryPath`. */
export function createQuestionPresenterLoader(
  entryPath: string,
  host: FabricLocalQuestionPresenterHostV1,
  load: ImportQuestionPresenterModule = importModule,
): QuestionPresenterLoader {
  let loading: Promise<FabricLocalQuestionPresenterV1> | undefined;
  let presenter: FabricLocalQuestionPresenterV1 | undefined;
  let disposed = false;
  const create = async (): Promise<FabricLocalQuestionPresenterV1> => {
    const exports = await load(pathToFileURL(entryPath).href);
    const factory = exports[FABRIC_LOCAL_QUESTION_PRESENTER_EXPORT];
    if (typeof factory !== "function") {
      throw new Error(`Question presenter entry must export ${FABRIC_LOCAL_QUESTION_PRESENTER_EXPORT}()`);
    }
    const created = await (factory as FabricLocalQuestionPresenterFactoryV1)(host);
    if (typeof created !== "object" || created === null || typeof created.present !== "function") {
      throw new Error(`${FABRIC_LOCAL_QUESTION_PRESENTER_EXPORT}() must return an object with present()`);
    }
    if (disposed) {
      created.dispose?.();
      throw new Error("Question presenter was disposed while loading");
    }
    presenter = created;
    return created;
  };
  return {
    load() {
      if (disposed) return Promise.reject(new Error("Question presenter is disposed"));
      loading ??= create();
      return loading;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      const current = presenter;
      presenter = undefined;
      try {
        current?.dispose?.();
      } catch {
        // Disposal is best effort; the client is closing.
      }
    },
  };
}

export interface QuestionPresentationClientOptions {
  /** The client's presenter, or undefined when none is configured. */
  loadPresenter: () => Promise<FabricLocalQuestionPresenterV1 | undefined>;
  /** Send `conversation.answerQuestionPresentation`. */
  answer: (params: DaemonAnswerQuestionPresentationParams) => Promise<unknown>;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Runs daemon question presentations on this client. Each attempt gets its own
 * AbortSignal; a withdrawn attempt, or one still open when the client closes,
 * sends no reply. The client only reports what the person did: it settles
 * nothing.
 */
export class QuestionPresentationClient {
  readonly #options: QuestionPresentationClientOptions;
  readonly #active = new Map<string, AbortController>();
  #closed = false;

  constructor(options: QuestionPresentationClientOptions) {
    this.#options = options;
  }

  watchHandlers() {
    return {
      onQuestionPresentationRequest: (request: unknown) => this.request(request),
      onQuestionPresentationCancelled: (attemptId: string) => this.cancelled(attemptId),
      onEnd: () => this.close(),
    };
  }

  /** Handle a `question_presentation_request` event; resolves once any reply is sent. */
  async request(value: unknown): Promise<void> {
    if (this.#closed) return;
    const request = parseDaemonQuestionPresentationRequest(value);
    if (!request) {
      const attemptId = typeof value === "object" && value !== null ? (value as { attemptId?: unknown }).attemptId : undefined;
      if (typeof attemptId === "string") await this.#send(attemptId, { status: "unavailable", reason: "invalid question presentation" });
      return;
    }
    const { attemptId } = request;
    if (this.#active.has(attemptId)) return;
    const control = new AbortController();
    this.#active.set(attemptId, control);
    const result = await this.#present(request, control.signal);
    if (control.signal.aborted || this.#active.get(attemptId) !== control) return;
    this.#active.delete(attemptId);
    await this.#send(attemptId, result);
  }

  /** Handle `question_presentation_cancelled`: abort the attempt's presentation. */
  cancelled(attemptId: string): void {
    const control = this.#active.get(attemptId);
    if (!control) return;
    this.#active.delete(attemptId);
    control.abort();
  }

  /** The connection is closing: abort every open presentation. */
  close(): void {
    this.#closed = true;
    const open = [...this.#active.values()];
    this.#active.clear();
    for (const control of open) control.abort();
  }

  async #present(request: DaemonQuestionPresentationRequest, signal: AbortSignal): Promise<FabricQuestionPresentationResultV1> {
    let presenter: FabricLocalQuestionPresenterV1 | undefined;
    try {
      presenter = await this.#options.loadPresenter();
    } catch (error) {
      return { status: "unavailable", reason: `question presenter failed to load: ${errorText(error)}` };
    }
    if (signal.aborted || !presenter) return { status: "declined" };
    let result: unknown;
    try {
      result = await presenter.present(
        {
          attemptId: request.attemptId,
          conversationId: request.conversationId,
          surface: request.surface,
          presentation: request.presentation,
        },
        { signal },
      );
    } catch (error) {
      return { status: "unavailable", reason: `question presenter failed: ${errorText(error)}` };
    }
    if (result === undefined) return { status: "declined" };
    return (
      parseFabricQuestionPresentationResultV1(result, request.presentation) ?? {
        status: "unavailable",
        reason: "question presenter returned an invalid result",
      }
    );
  }

  async #send(attemptId: string, result: FabricQuestionPresentationResultV1): Promise<void> {
    try {
      await this.#options.answer({ attemptId, result });
    } catch {
      // A lost reply leaves the attempt to the daemon: it settles on withdrawal or disconnect.
    }
  }
}
