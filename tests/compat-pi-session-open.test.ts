import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import * as sdk from "@earendil-works/pi-coding-agent";
import { openInteractiveSessionManager } from "../src/cli/compat-pi.js";
import { KittyTerminal } from "./fixtures/kitty-terminal.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function fixture() {
  const root = fs.mkdtempSync(path.join(tmpdir(), "pi-fabric-session-open-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  const sessionDir = path.join(agentDir, "sessions");
  const projectA = path.join(root, "project-a");
  const projectB = path.join(root, "project-b");
  for (const dir of [sessionDir, projectA, projectB]) fs.mkdirSync(dir, { recursive: true });
  const source = sdk.SessionManager.create(projectA, sessionDir);
  source.appendMessage({ role: "user", content: "hello from A", timestamp: Date.now() });
  source.appendMessage(fauxAssistantMessage("hi"));
  const sourceFile = source.getSessionFile()!;
  expect(fs.existsSync(sourceFile)).toBe(true);
  return { agentDir, sessionDir, projectA, projectB, sourceId: source.getSessionId(), sourceFile };
}

async function open(f: ReturnType<typeof fixture>, cwd: string, sessionArg: string, terminal: KittyTerminal) {
  return openInteractiveSessionManager({
    parsed: sdk.parseArgs(["--session", sessionArg]),
    cwd,
    agentDir: f.agentDir,
    sessionDir: f.sessionDir,
    settingsManager: sdk.SettingsManager.inMemory(),
    sdk,
    terminal,
    exitProcessOnCancel: false,
  });
}

async function waitForOutput(terminal: KittyTerminal, text: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!terminal.output.includes(text)) {
    if (Date.now() > deadline) throw new Error(`terminal never showed ${JSON.stringify(text)}; got ${JSON.stringify(terminal.output.slice(-500))}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("openInteractiveSessionManager --session", () => {
  it("opens a session from the current project in place without asking", async () => {
    const f = fixture();
    const terminal = new KittyTerminal();
    const opened = await open(f, f.projectA, f.sourceId, terminal);
    expect(opened.kind).toBe("ready");
    if (opened.kind !== "ready") return;
    expect(opened.sessionManager.getSessionId()).toBe(f.sourceId);
    expect(terminal.output).not.toContain("different project");
  });

  it("offers to fork a session from another project and forks into the current directory on yes", async () => {
    const f = fixture();
    const terminal = new KittyTerminal();
    terminal.columns = 400; // keep the temp project path on one line
    const pending = open(f, f.projectB, f.sourceId, terminal);
    await waitForOutput(terminal, "Fork this session into current directory?");
    expect(terminal.output).toContain(`Session found in different project: ${f.projectA}`);
    terminal.input("\r");
    const opened = await pending;
    expect(opened.kind).toBe("ready");
    if (opened.kind !== "ready") return;
    const forked = opened.sessionManager;
    expect(forked.getSessionId()).not.toBe(f.sourceId);
    expect(forked.getCwd()).toBe(f.projectB);
    expect(forked.getSessionFile()).not.toBe(f.sourceFile);
    expect(forked.getEntries().some((entry) => entry.type === "message" && entry.message.role === "user")).toBe(true);
  });

  it("cancels without opening or forking when the fork is declined", async () => {
    const f = fixture();
    const terminal = new KittyTerminal();
    const before = fs.readdirSync(f.sessionDir, { recursive: true }).length;
    const pending = open(f, f.projectB, f.sourceId, terminal);
    await waitForOutput(terminal, "Fork this session into current directory?");
    terminal.input("\x1b[B");
    terminal.input("\r");
    expect(await pending).toEqual({ kind: "cancelled" });
    expect(fs.readdirSync(f.sessionDir, { recursive: true }).length).toBe(before);
  });

  it("cancels when the fork prompt is dismissed with escape", async () => {
    const f = fixture();
    const terminal = new KittyTerminal();
    const pending = open(f, f.projectB, f.sourceId, terminal);
    await waitForOutput(terminal, "Fork this session into current directory?");
    terminal.input("\x1b");
    expect(await pending).toEqual({ kind: "cancelled" });
  });
});
