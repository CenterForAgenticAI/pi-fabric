import fs from "node:fs";
import path from "node:path";
import {
  getKeybindings,
  KeybindingsManager,
  TUI_KEYBINDINGS,
  TuiMainScreen,
  type Component,
  type ProgramStatus,
} from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { createQuestionPresenterLoader, QuestionPresentationClient } from "../src/cli/question-presenter.js";
import {
  createPiThemeAdapter,
  createTuiQuestionPresenterHost,
  type TuiQuestionPresenterHostOptions,
} from "../src/cli/question-presenter-host.js";
import type { DaemonAnswerQuestionPresentationParams } from "../src/daemon/protocol.js";
import { KittyTerminal } from "./fixtures/kitty-terminal.js";

// The thin TUI's presenter host: Pi's ui.custom / ui.input / ui.notify and
// prompt lifecycle on a real pi-tui screen.

const entryPath = path.resolve("tests/fixtures/question-presenter-entry.mjs");
const wire = JSON.parse(fs.readFileSync(path.resolve("tests/fixtures/question-presentation-request.json"), "utf8")) as {
  attemptId: string;
};

const stops: Array<() => void> = [];
afterEach(() => {
  while (stops.length > 0) stops.pop()!();
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const setup = (overrides: Partial<TuiQuestionPresenterHostOptions> = {}) => {
  const terminal = new KittyTerminal();
  const tui = new TuiMainScreen(terminal);
  tui.start();
  stops.push(() => tui.stop());
  // The client's own manager: a distinct instance, so identity proves the host
  // forwards it rather than reading a pi-tui global or building a default.
  const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);
  const statuses: ProgramStatus[] = [];
  const notices: Array<[string, string | undefined]> = [];
  const frames: string[] = [];
  let restored = 0;
  const host = createTuiQuestionPresenterHost({
    tui,
    keybindings,
    theme: createPiThemeAdapter({ accent: "#ff0000" }),
    notify: (message, type) => notices.push([message, type]),
    frame: (title, body) => {
      frames.push(title);
      return body;
    },
    setProgramStatus: (status) => statuses.push(status),
    restoreFocus: () => {
      restored += 1;
    },
    cwd: () => "/work",
    agentDir: "/agent",
    ...overrides,
  });
  return { tui, keybindings, statuses, notices, frames, host, restored: () => restored };
};

const focused = (tui: TuiMainScreen): Component => {
  const component = tui.getFocusedComponent();
  if (!component) throw new Error("nothing focused");
  return component;
};

describe("thin TUI question presenter host", () => {
  it("mounts ui.custom with the client's keybindings manager, focus and blocked status", async () => {
    const { tui, keybindings, statuses, host, restored } = setup();
    let seen: { tui: unknown; theme: unknown; keybindings: unknown } | undefined;
    let disposed = 0;
    const result = host.host.ui.custom<string>(
      (customTui, theme, kb, done) => {
        seen = { tui: customTui, theme, keybindings: kb };
        return { render: () => ["Pick"], invalidate() {}, handleInput: (data: string) => done(data), dispose: () => { disposed += 1; } };
      },
      { blocked: { kind: "question", message: "Pick one\nsecond line" } },
    );
    await flush();

    expect(seen?.keybindings).toBe(keybindings);
    expect(seen?.keybindings).not.toBe(getKeybindings());
    expect((seen?.keybindings as KeybindingsManager).matches("\x1b", "tui.select.cancel")).toBe(true);
    expect(seen?.tui).toBe(tui);
    expect((seen?.theme as { fg(token: string, text: string): string }).fg("accent", "x")).toBe("\x1b[38;2;255;0;0mx\x1b[39m");
    expect(statuses).toEqual([{ state: "blocked", kind: "question", message: "Pick one" }]);

    focused(tui).handleInput!("chosen");
    await expect(result).resolves.toBe("chosen");
    expect(disposed).toBe(1);
    expect(statuses.at(-1)).toEqual({ state: "clear" });
    expect(restored()).toBe(1);
  });

  it("answers ui.input on submit and returns undefined on Esc, abort and timeout", async () => {
    const { tui, statuses, frames, host } = setup();
    const submitted = host.host.ui.input("Name?", "type here");
    expect(frames).toEqual(["Name?"]);
    expect(statuses.at(-1)).toEqual({ state: "blocked", kind: "question", message: "Name?" });
    for (const char of "Ada") focused(tui).handleInput!(char);
    focused(tui).handleInput!("\r");
    await expect(submitted).resolves.toBe("Ada");
    expect(statuses.at(-1)).toEqual({ state: "clear" });

    const escaped = host.host.ui.input("Again?");
    focused(tui).handleInput!("\x1b");
    await expect(escaped).resolves.toBeUndefined();

    const controller = new AbortController();
    const aborted = host.host.ui.input("Withdrawn?", undefined, { signal: controller.signal, blockedKind: "permission" });
    expect(statuses.at(-1)).toEqual({ state: "blocked", kind: "permission", message: "Withdrawn?" });
    controller.abort();
    await expect(aborted).resolves.toBeUndefined();
    expect(statuses.at(-1)).toEqual({ state: "clear" });

    await expect(host.host.ui.input("Late?", undefined, { timeout: 5 })).resolves.toBeUndefined();
    await expect(host.host.ui.input("Pre-aborted?", undefined, { signal: AbortSignal.abort() })).resolves.toBeUndefined();
  });

  it("closes open presentations on dispose and refuses new ones", async () => {
    const { statuses, host } = setup();
    let disposed = 0;
    const open = host.host.ui.custom<string>(() => ({ render: () => [], invalidate() {}, dispose: () => { disposed += 1; } }), {
      blocked: { kind: "question", message: "Open" },
    });
    const typing = host.host.ui.input("Typing?");
    await flush();
    host.dispose();
    await expect(open).resolves.toBeUndefined();
    await expect(typing).resolves.toBeUndefined();
    expect(disposed).toBe(1);
    expect(statuses.at(-1)).toEqual({ state: "clear" });
    await expect(host.host.ui.input("After?")).resolves.toBeUndefined();
  });

  it("delivers only the client's prompt lifecycle to on()", () => {
    const { host, notices } = setup();
    const events: unknown[] = [];
    const offStart = host.host.on("ui_prompt_start", (event) => {
      events.push(event);
    });
    host.host.on("ui_prompt_end", (event) => {
      events.push(event);
    });
    host.host.on("agent_start", () => {
      events.push("never");
    });
    host.promptLifecycle("start", "select", "Approve?");
    host.promptLifecycle("end", "select", "Approve?");
    offStart();
    host.promptLifecycle("start", "confirm", "Again?");
    expect(events).toEqual([
      { type: "ui_prompt_start", reason: "ui_prompt", kind: "select", title: "Approve?" },
      { type: "ui_prompt_end", reason: "ui_prompt", kind: "select", title: "Approve?" },
    ]);
    host.host.ui.notify("hello");
    expect(notices).toEqual([["hello", "info"]]);
    expect(host.host.cwd).toBe("/work");
    expect(host.host.mode).toBe("tui");
  });

  it("runs a configured presenter module on the host and answers the daemon with the selection", async () => {
    const { tui, host, notices, statuses } = setup();
    const replies: DaemonAnswerQuestionPresentationParams[] = [];
    const loader = createQuestionPresenterLoader(entryPath, host.host);
    const presentations = new QuestionPresentationClient({
      loadPresenter: () => loader.load(),
      answer: async (params) => {
        replies.push(params);
      },
    });
    const answer = {
      status: "answered",
      answers: [
        { id: "targets", status: "answered", selected: [0, 2] },
        { id: "channel", status: "answered", selected: [1] },
      ],
    };
    const pending = presentations.request(wire);
    for (let i = 0; i < 50 && statuses.length === 0; i++) await flush();
    expect(statuses).toEqual([{ state: "blocked", kind: "question", message: "Which targets should the release build?" }]);
    expect(notices[0]?.[0]).toContain("first answer wins");
    focused(tui).handleInput!(JSON.stringify(answer));
    await pending;
    expect(replies).toEqual([{ attemptId: wire.attemptId, result: answer }]);

    // A withdrawn attempt closes the component and sends nothing.
    const second = presentations.request({ ...wire, attemptId: "qp-second" });
    for (let i = 0; i < 50 && statuses.length < 3; i++) await flush();
    presentations.cancelled("qp-second");
    await second;
    expect(replies).toHaveLength(1);
    expect(statuses.at(-1)).toEqual({ state: "clear" });
    loader.dispose();
  });
});
