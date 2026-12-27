import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createQuestionPresenterLoader,
  QuestionPresentationClient,
  resolveQuestionPresenterEntry,
} from "../src/cli/question-presenter.js";
import { QuestionPresentationAttempts } from "../src/daemon/question-presentation.js";
import type { DaemonQuestionPresentationRequest } from "../src/daemon/protocol.js";
import type {
  FabricLocalQuestionPresenterHostV1,
  FabricLocalQuestionPresenterV1,
  FabricQuestionPresentationV1,
} from "../src/protocol.js";
import { rmTempSync } from "./fixtures/temp-cleanup.js";

const entryPath = path.resolve("tests/fixtures/question-presenter-entry.mjs");
const wire = JSON.parse(fs.readFileSync(path.resolve("tests/fixtures/question-presentation-request.json"), "utf8")) as DaemonQuestionPresentationRequest;
const results = JSON.parse(fs.readFileSync(path.resolve("tests/fixtures/question-presentation-results.json"), "utf8")) as Record<string, unknown>;
const fixtureState = () =>
  (globalThis as { __fabricQuestionPresenterFixture?: { loads: number; creates: number; disposed: number; promptStarts: number } })
    .__fabricQuestionPresenterFixture;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmTempSync(root);
});

interface Shown {
  component: { handleInput(data: string): void };
  options: unknown;
}

/** A stand-in for the client TUI: records what the presenter asks of each primitive. */
const fakeHost = () => {
  const shown: Shown[] = [];
  const inputs: Array<{ title: string; placeholder: string | undefined; signal: AbortSignal | undefined; answer(text: string | undefined): void }> = [];
  const notices: string[] = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const waiters: Array<() => void> = [];
  const wake = () => waiters.splice(0).forEach((resolve) => resolve());
  const host = {
    version: 1,
    mode: "tui",
    cwd: "/work",
    agentDir: "/agent",
    ui: {
      custom: (factory: (...args: unknown[]) => unknown, options?: unknown) =>
        new Promise((resolve) => {
          const component = factory({}, {}, {}, (result: unknown) => {
            (component as { dispose?: () => void }).dispose?.();
            resolve(result);
          }) as Shown["component"];
          listeners.get("ui_prompt_start")?.forEach((fn) => fn({}, {}));
          shown.push({ component, options });
          wake();
        }),
      input: (title: string, placeholder?: string, opts?: { signal?: AbortSignal }) =>
        new Promise<string | undefined>((resolve) => {
          opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
          inputs.push({ title, placeholder, signal: opts?.signal, answer: resolve });
          wake();
        }),
      notify: (message: string) => {
        notices.push(message);
      },
    },
    on: (event: string, handler: (...args: unknown[]) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), handler]);
      return () => listeners.set(event, (listeners.get(event) ?? []).filter((fn) => fn !== handler));
    },
  } as unknown as FabricLocalQuestionPresenterHostV1;
  const shownSoon = async (count: number): Promise<void> => {
    while (shown.length + inputs.length < count) await new Promise<void>((resolve) => waiters.push(resolve));
  };
  return { host, shown, inputs, notices, shownSoon };
};

/** Daemon attempt table and client dispatcher joined in memory, as the socket will join them. */
const roundTrip = (loadPresenter: () => Promise<FabricLocalQuestionPresenterV1 | undefined>) => {
  const sent: unknown[] = [];
  let client!: QuestionPresentationClient;
  const attempts = new QuestionPresentationAttempts({
    deliver: (request) => {
      void client.request(structuredClone(request));
      return "client-a";
    },
    cancel: (_clientId, request) => client.cancelled(request.attemptId),
  });
  client = new QuestionPresentationClient({
    loadPresenter,
    answer: async (params) => {
      sent.push(params);
      return attempts.answer("client-a", structuredClone(params));
    },
  });
  return { attempts, client, sent, present: attempts.bind(wire.conversationId, wire.surface) };
};

describe("resolveQuestionPresenterEntry", () => {
  it("accepts only an existing absolute local module path", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qp-entry-"));
    roots.push(dir);
    const notModule = path.join(dir, "presenter.json");
    fs.writeFileSync(notModule, "{}");
    expect(resolveQuestionPresenterEntry(undefined)).toBeUndefined();
    expect(resolveQuestionPresenterEntry("")).toBeUndefined();
    expect(resolveQuestionPresenterEntry(entryPath)).toEqual({ ok: true, path: fs.realpathSync(entryPath) });
    for (const value of [
      42,
      "https://example.test/presenter.mjs",
      "data:text/javascript,export default 1",
      `file://${entryPath}`,
      "tests/fixtures/question-presenter-entry.mjs",
      path.join(dir, "missing.mjs"),
      dir,
      notModule,
    ]) {
      expect(resolveQuestionPresenterEntry(value), String(value)).toMatchObject({ ok: false });
    }
  });
});

describe("createQuestionPresenterLoader", () => {
  it("imports the one local entry lazily and creates one presenter per client", async () => {
    const { host } = fakeHost();
    const before = fixtureState()?.loads ?? 0;
    const imported: string[] = [];
    const loader = createQuestionPresenterLoader(entryPath, host, (url) => {
      imported.push(url);
      return import(url) as Promise<Record<string, unknown>>;
    });
    expect(imported).toEqual([]);
    const createsBefore = fixtureState()?.creates ?? 0;
    const [a, b] = await Promise.all([loader.load(), loader.load()]);
    expect(a).toBe(b);
    expect(imported).toEqual([pathToFileURL(entryPath).href]);
    expect(fixtureState()!.loads - before).toBeLessThanOrEqual(1);
    expect(fixtureState()!.creates - createsBefore).toBe(1);
    const disposedBefore = fixtureState()!.disposed;
    loader.dispose();
    loader.dispose();
    expect(fixtureState()!.disposed - disposedBefore).toBe(1);
  });

  it("refuses an entry without the presenter factory", async () => {
    const { host } = fakeHost();
    const loader = createQuestionPresenterLoader(path.resolve("tests/fixtures/question-presenter-no-factory.mjs"), host);
    await expect(loader.load()).rejects.toThrow(/createFabricQuestionPresenter/);
  });
});

describe("QuestionPresentationClient round trip", () => {
  it("returns a multi-select answer with custom text, notes and comment from ui.custom", async () => {
    const { host, shown, notices, shownSoon } = fakeHost();
    const loader = createQuestionPresenterLoader(entryPath, host);
    const { present, sent } = roundTrip(() => loader.load());
    const pending = present(wire.presentation, { signal: new AbortController().signal });
    await shownSoon(1);
    expect(notices).toEqual([wire.presentation.notice]);
    expect(shown[0]!.options).toEqual({ blocked: { kind: "question", message: wire.presentation.questions[0]!.question } });
    shown[0]!.component.handleInput(JSON.stringify(results.answered));
    await expect(pending).resolves.toEqual(results.answered);
    expect(sent).toHaveLength(1);
    loader.dispose();
  });

  it("separates Esc (dismissed) from remote cancellation, which sends no reply", async () => {
    const { host, shown, shownSoon } = fakeHost();
    const loader = createQuestionPresenterLoader(entryPath, host);
    const { present, sent, attempts } = roundTrip(() => loader.load());

    const esc = present(wire.presentation, { signal: new AbortController().signal });
    await shownSoon(1);
    shown[0]!.component.handleInput("\u001b");
    await expect(esc).resolves.toEqual({ status: "dismissed" });

    const control = new AbortController();
    const remote = present(wire.presentation, { signal: control.signal });
    await shownSoon(2);
    control.abort();
    await expect(remote).resolves.toEqual({ status: "cancelled" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent).toHaveLength(1);
    expect(attempts.size).toBe(0);
    loader.dispose();
  });

  it("asks a text surface through ui.input with the attempt signal", async () => {
    const { host, inputs, shownSoon } = fakeHost();
    const loader = createQuestionPresenterLoader(entryPath, host);
    const { present } = roundTrip(() => loader.load());
    const text: FabricQuestionPresentationV1 = {
      version: 1,
      questions: [{ id: "why", question: "Why ship now?", options: [] }],
      text: { placeholder: "reason" },
    };
    const pending = present(text, { signal: new AbortController().signal });
    await shownSoon(1);
    expect(inputs[0]).toMatchObject({ title: "Why ship now?", placeholder: "reason" });
    expect(inputs[0]!.signal).toBeInstanceOf(AbortSignal);
    inputs[0]!.answer("  the freeze ends  ");
    await expect(pending).resolves.toEqual({
      status: "answered",
      answers: [{ id: "why", status: "answered", selected: [], customText: "the freeze ends" }],
    });
    loader.dispose();
  });

  it("declines without a configured presenter and reports a failing presenter unavailable", async () => {
    await expect(roundTrip(async () => undefined).present(wire.presentation, { signal: new AbortController().signal })).resolves.toEqual({
      status: "declined",
    });

    const { host } = fakeHost();
    const loader = createQuestionPresenterLoader(entryPath, host);
    const { present } = roundTrip(() => loader.load());
    const one = (question: string): FabricQuestionPresentationV1 => ({
      version: 1,
      questions: [{ id: "q", question, options: [{ label: "yes" }] }],
    });
    await expect(present(one("decline me"), { signal: new AbortController().signal })).resolves.toEqual({ status: "declined" });
    await expect(present(one("throw me"), { signal: new AbortController().signal })).resolves.toMatchObject({ status: "unavailable" });
    await expect(
      roundTrip(() => Promise.reject(new Error("no such module"))).present(wire.presentation, { signal: new AbortController().signal }),
    ).resolves.toMatchObject({ status: "unavailable" });
    loader.dispose();
  });

  it("turns an invalid presenter result into unavailable, never a settlement", async () => {
    const { present } = roundTrip(async () => ({
      present: async () => ({ status: "answered", answers: [{ id: "targets", status: "answered", selected: [9] }] }) as never,
    }));
    await expect(present(wire.presentation, { signal: new AbortController().signal })).resolves.toMatchObject({ status: "unavailable" });
  });

  it("aborts local presentations on close and the daemon reports the disconnect as unavailable", async () => {
    const { host, shown, shownSoon } = fakeHost();
    const loader = createQuestionPresenterLoader(entryPath, host);
    const { present, client, attempts, sent } = roundTrip(() => loader.load());
    const pending = present(wire.presentation, { signal: new AbortController().signal });
    await shownSoon(1);
    client.close();
    attempts.clientGone("client-a");
    await expect(pending).resolves.toMatchObject({ status: "unavailable" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent).toEqual([]);
    expect(shown).toHaveLength(1);
    loader.dispose();
  });

  it("dismisses a pending prompt on watch end and accepts answers on a later watch", async () => {
    const { host, inputs, shownSoon } = fakeHost();
    const loader = createQuestionPresenterLoader(entryPath, host);
    const answers: unknown[] = [];
    const watch = () => new QuestionPresentationClient({
      loadPresenter: () => loader.load(),
      answer: async (params) => answers.push(params),
    }).watchHandlers();
    const request = {
      ...wire,
      presentation: { version: 1, questions: [{ id: "why", question: "Why?", options: [] }], text: { placeholder: "reason" } },
    };
    const first = watch();
    const pending = first.onQuestionPresentationRequest(request);
    await shownSoon(1);
    first.onEnd();
    expect(inputs[0]!.signal?.aborted).toBe(true);
    await pending;
    expect(answers).toEqual([]);

    const next = watch();
    const later = next.onQuestionPresentationRequest({ ...request, attemptId: "qp-next" });
    await shownSoon(2);
    first.onEnd();
    inputs[1]!.answer("ready");
    await later;
    expect(answers).toEqual([{
      attemptId: "qp-next",
      result: { status: "answered", answers: [{ id: "why", status: "answered", selected: [], customText: "ready" }] },
    }]);
    loader.dispose();
  });

  it("does not mount a presenter when the attempt is withdrawn during loading", async () => {
    const shown: string[] = [];
    const answers: unknown[] = [];
    const client = new QuestionPresentationClient({
      loadPresenter: async () => ({
        present: async ({ attemptId }) => {
          shown.push(attemptId);
          return { status: "dismissed" };
        },
      }),
      answer: async (params) => answers.push(params),
    });
    const pending = client.request(wire);
    client.cancelled(wire.attemptId);
    await pending;
    expect(shown).toEqual([]);
    expect(answers).toEqual([]);
  });

  it("ignores a duplicate delivery of the same attempt", async () => {
    const calls: string[] = [];
    const answers: unknown[] = [];
    const client = new QuestionPresentationClient({
      loadPresenter: async () => ({
        present: async (request) => {
          calls.push(request.attemptId);
          return { status: "dismissed" };
        },
      }),
      answer: async (params) => answers.push(params),
    });
    await Promise.all([client.request(wire), client.request(wire)]);
    expect(calls).toEqual([wire.attemptId]);
    expect(answers).toEqual([{ attemptId: wire.attemptId, result: { status: "dismissed" } }]);
  });
});
