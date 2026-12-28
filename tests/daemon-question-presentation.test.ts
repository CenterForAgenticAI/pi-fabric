import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseDaemonQuestionPresentationRequest,
  parseFabricQuestionPresentationResultV1,
  parseFabricQuestionPresentationV1,
  QuestionPresentationAttempts,
} from "../src/daemon/question-presentation.js";
import type { DaemonQuestionPresentationRequest } from "../src/daemon/protocol.js";
import type { FabricQuestionPresentationV1 } from "../src/protocol.js";

const fixture = (name: string): unknown =>
  JSON.parse(fs.readFileSync(path.resolve("tests/fixtures", name), "utf8")) as unknown;
const wire = fixture("question-presentation-request.json") as DaemonQuestionPresentationRequest;
const results = fixture("question-presentation-results.json") as Record<string, unknown>;
const presentation = wire.presentation;
const clone = <T>(value: T): T => structuredClone(value);

const withQuestion = (patch: Record<string, unknown>, index = 0): unknown => {
  const copy = clone(presentation) as unknown as { questions: Array<Record<string, unknown>> };
  copy.questions[index] = { ...copy.questions[index], ...patch };
  return copy;
};

describe("question presentation contract", () => {
  it("parses the sample wire request and copies only named fields", () => {
    const parsed = parseDaemonQuestionPresentationRequest({ ...clone(wire), extra: 1, presentation: { ...clone(presentation), ui: {} } });
    expect(parsed).toEqual(wire);
    expect(parsed?.presentation).not.toBe(presentation);
    expect(parsed).not.toHaveProperty("extra");
    expect(parsed?.presentation).not.toHaveProperty("ui");
  });

  it("refuses malformed display data", () => {
    const bad: Array<[string, unknown]> = [
      ["version", { ...clone(presentation), version: 2 }],
      ["no questions", { ...clone(presentation), questions: [] }],
      ["duplicate ids", withQuestion({ id: "channel" })],
      ["control in label", withQuestion({ options: [{ label: "mac\u001b[2J" }] })],
      ["recommended out of range", withQuestion({ recommended: 3 })],
      ["defaults without multi", withQuestion({ multi: false })],
      ["confidence out of range", withQuestion({ confidence: 101 })],
      ["unknown category", withQuestion({ category: "other" })],
      ["no options and no text surface", withQuestion({ options: [] }, 1)],
      ["text surface with two questions", { ...clone(presentation), text: {} }],
      [
        "text surface that forbids free text",
        { version: 1, questions: [{ id: "q", question: "Why?", options: [], allowCustom: false }], text: {} },
      ],
      ["control in notice", { ...clone(presentation), notice: "a\nb" }],
    ];
    for (const [label, value] of bad) expect(parseFabricQuestionPresentationV1(value), label).toBeUndefined();
  });

  it("accepts an optionless text surface for one question", () => {
    const text = { version: 1, questions: [{ id: "why", question: "Why?", options: [] }], text: { placeholder: "reason" } };
    expect(parseFabricQuestionPresentationV1(text)).toEqual(text);
  });

  it("parses every sample result with multi, custom text and notes", () => {
    for (const [name, value] of Object.entries(results)) {
      expect(parseFabricQuestionPresentationResultV1(value, presentation), name).toEqual(value);
    }
  });

  it("refuses answers that do not fit the canonical questions", () => {
    const answered = results.answered as { answers: Array<Record<string, unknown>> };
    const patched = (index: number, patch: Record<string, unknown>): unknown => {
      const copy = clone(answered);
      copy.answers[index] = { ...copy.answers[index], ...patch };
      return copy;
    };
    const bad: Array<[string, unknown]> = [
      ["two picks on single choice", patched(1, { selected: [0, 1] })],
      ["index out of range", patched(0, { selected: [3] })],
      ["duplicate index", patched(0, { selected: [0, 0] })],
      ["custom text where forbidden", patched(1, { customText: "rc" })],
      ["empty answer", patched(1, { selected: [] })],
      ["timeout default from a client", patched(1, { defaulted: true })],
      ["note on unselected option", patched(0, { notes: [{ target: { kind: "option", index: 1 }, text: "x" }] })],
      ["non-answer inside answered", patched(1, { status: "dismissed", selected: [] })],
      ["answers out of order", { ...clone(answered), answers: [...clone(answered).answers].reverse() }],
      ["missing answer", { ...clone(answered), answers: clone(answered).answers.slice(0, 1) }],
      ["unknown status", { status: "timeout" }],
    ];
    for (const [label, value] of bad) expect(parseFabricQuestionPresentationResultV1(value, presentation), label).toBeUndefined();
  });

  it("requires free text and no selection on a text surface", () => {
    const text = parseFabricQuestionPresentationV1({ version: 1, questions: [{ id: "why", question: "Why?", options: [] }], text: {} })!;
    const ok = { status: "answered", answers: [{ id: "why", status: "answered", selected: [], customText: "because" }] };
    expect(parseFabricQuestionPresentationResultV1(ok, text)).toEqual(ok);
    expect(parseFabricQuestionPresentationResultV1({ status: "answered", answers: [{ id: "why", status: "answered", selected: [] }] }, text)).toBeUndefined();
  });

  it("keeps an unavailable reason to one capped line", () => {
    const parsed = parseFabricQuestionPresentationResultV1({ status: "unavailable", reason: `gone\n\u001b[31m${"x".repeat(500)}` }, presentation);
    expect(parsed?.status).toBe("unavailable");
    const reason = (parsed as { reason: string }).reason;
    expect(reason).toMatch(/^gone /);
    expect(reason).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(reason.length).toBeLessThanOrEqual(200);
  });
});

interface Delivered {
  clientId: string;
  request: DaemonQuestionPresentationRequest;
}

/** `null`: no interactive client is attached. */
const harness = (clientId: string | null = "client-a") => {
  const delivered: Delivered[] = [];
  const cancelled: Delivered[] = [];
  let next = 0;
  const attempts = new QuestionPresentationAttempts(
    {
      deliver: (request) => {
        if (clientId === null) return undefined;
        delivered.push({ clientId, request });
        return clientId;
      },
      cancel: (target, request) => cancelled.push({ clientId: target, request }),
    },
    { newId: () => `attempt-${++next}`, now: () => 1_000 },
  );
  return { attempts, delivered, cancelled };
};

describe("QuestionPresentationAttempts", () => {
  it("delivers a unique attempt and settles with the owning client's answer", async () => {
    const { attempts, delivered } = harness();
    const present = attempts.bind("conv-parent-1", "child-question");
    const first = present(presentation, { signal: new AbortController().signal });
    const second = present(presentation, { signal: new AbortController().signal });
    expect(delivered.map((d) => d.request.attemptId)).toEqual(["attempt-1", "attempt-2"]);
    expect(delivered[0]!.request).toEqual({
      attemptId: "attempt-1",
      conversationId: "conv-parent-1",
      surface: "child-question",
      requestedAt: 1_000,
      presentation,
    });

    expect(attempts.answer("client-a", { attemptId: "attempt-1", result: results.answered })).toEqual({ accepted: true });
    await expect(first).resolves.toEqual(results.answered);
    expect(attempts.answer("client-a", { attemptId: "attempt-2", result: results.dismissed })).toEqual({ accepted: true });
    await expect(second).resolves.toEqual({ status: "dismissed" });
    expect(attempts.size).toBe(0);
  });

  it("rejects stale, unknown and foreign replies without settling", async () => {
    const { attempts } = harness();
    const pending = attempts.bind("c", "decisions-command")(presentation, { signal: new AbortController().signal });
    expect(attempts.answer("client-b", { attemptId: "attempt-1", result: results.answered })).toMatchObject({ accepted: false });
    expect(attempts.answer("client-a", { attemptId: "nope", result: results.answered })).toMatchObject({ accepted: false });
    expect(attempts.size).toBe(1);
    expect(attempts.answer("client-a", { attemptId: "attempt-1", result: results.cancelled })).toEqual({ accepted: true });
    await expect(pending).resolves.toEqual({ status: "cancelled" });
    expect(attempts.answer("client-a", { attemptId: "attempt-1", result: results.answered })).toMatchObject({ accepted: false });
  });

  it("cancels the client presentation when the renderer signal aborts", async () => {
    const { attempts, cancelled } = harness();
    const control = new AbortController();
    const pending = attempts.bind("c", "child-question")(presentation, { signal: control.signal });
    control.abort();
    await expect(pending).resolves.toEqual({ status: "cancelled" });
    expect(cancelled.map((c) => [c.clientId, c.request.attemptId])).toEqual([["client-a", "attempt-1"]]);
    expect(attempts.answer("client-a", { attemptId: "attempt-1", result: results.answered })).toMatchObject({ accepted: false });
  });

  it("reports unavailable on disconnect, no client, or bad data, and never delivers bad data", async () => {
    const { attempts, delivered } = harness();
    const pending = attempts.bind("c", "child-question")(presentation, { signal: new AbortController().signal });
    attempts.clientGone("client-a");
    await expect(pending).resolves.toMatchObject({ status: "unavailable" });

    await expect(
      attempts.bind("c", "child-question")({ ...presentation, version: 2 } as unknown as FabricQuestionPresentationV1, {
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({ status: "unavailable" });
    expect(delivered).toHaveLength(1);

    const invalid = attempts.bind("c", "child-question")(presentation, { signal: new AbortController().signal });
    expect(attempts.answer("client-a", { attemptId: "attempt-2", result: { status: "answered", answers: [] } })).toMatchObject({ accepted: false });
    await expect(invalid).resolves.toMatchObject({ status: "unavailable" });

    const none = harness(null);
    await expect(none.attempts.bind("c", "child-question")(presentation, { signal: new AbortController().signal })).resolves.toMatchObject({
      status: "unavailable",
    });
    const aborted = new AbortController();
    aborted.abort();
    await expect(harness().attempts.bind("c", "child-question")(presentation, { signal: aborted.signal })).resolves.toEqual({ status: "cancelled" });
  });
});
