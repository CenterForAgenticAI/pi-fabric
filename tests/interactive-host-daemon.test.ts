import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as piAi from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InteractiveHostClient } from "../src/cli/host/client.js";
import type { HostToClientMessage, InteractiveHostWindowIdentity } from "../src/cli/host/protocol.js";
import { InteractiveHostServer } from "../src/cli/host/server.js";
import { createWindowModelRuntime } from "../src/cli/host/window-model-runtime.js";
import { openInteractiveDurableStorage } from "../src/durable/interactive-storage.js";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// Pi 1.9.1 plays a one-time Radius intro on first start whose Enter handler opens
// the Radius login, swallowing the first submitted prompt. Mark it as shown.
const skipRadiusIntro = (agentDir: string): void => {
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ radiusIntroShown: true }));
};

async function createOfflineModelRuntime(agentDir: string): Promise<ModelRuntime> {
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const faux = fauxProvider({
    provider: "offline",
    models: [{ id: "test", reasoning: true, input: ["text", "image"] }],
    tokensPerSecond: 100_000,
  });
  faux.setResponses([() => fauxAssistantMessage("host reply")]);
  modelRuntime.registerNativeProvider({
    ...faux.provider,
    auth: {
      apiKey: {
        name: "Offline",
        resolve: async () => ({ auth: { apiKey: "offline-key" } }),
      },
    },
  });
  await modelRuntime.setRuntimeApiKey("offline", "offline-key");
  await modelRuntime.getAvailable();
  return modelRuntime;
}

interface AttachedHarness {
  client: InteractiveHostClient;
  ready: Extract<HostToClientMessage, { type: "ready" }>;
  output: () => string;
  waitForExit: (timeoutMs?: number) => Promise<Extract<HostToClientMessage, { type: "exit" }>>;
  waitForDetached: (timeoutMs?: number) => Promise<Extract<HostToClientMessage, { type: "detached" }>>;
  waitForMessage: <T extends HostToClientMessage["type"]>(
    type: T,
    timeoutMs?: number,
  ) => Promise<Extract<HostToClientMessage, { type: T }>>;
}

async function attachWindow(
  server: InteractiveHostServer,
  options: {
    cwd: string;
    argv: string[];
    windowId?: string;
    columns?: number;
    rows?: number;
    windowIdentity?: InteractiveHostWindowIdentity;
  },
): Promise<AttachedHarness> {
  const client = await InteractiveHostClient.connectExisting({
    agentDir: server.paths.agentDir,
    runtimeDir: server.paths.runtimeDir,
    buildHash: server.paths.buildHash,
  });
  if (!client) throw new Error("Failed to connect to InteractiveHostServer");
  cleanup.push(() => client.close());

  let outputBuf = "";
  const seen: HostToClientMessage[] = [];
  const waiters: Array<(msg: HostToClientMessage) => boolean> = [];

  client.onMessage((msg) => {
    if (msg.type === "output") {
      outputBuf += msg.data;
    }
    seen.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!(msg)) waiters.splice(i, 1);
    }
  });

  const waitForMessage = <T extends HostToClientMessage["type"]>(
    type: T,
    timeoutMs = 15_000,
  ): Promise<Extract<HostToClientMessage, { type: T }>> => {
    const existing = seen.find((m): m is Extract<HostToClientMessage, { type: T }> => m.type === type);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for host message ${type}`)), timeoutMs);
      waiters.push((msg) => {
        if (msg.type === type) {
          clearTimeout(timer);
          resolve(msg as Extract<HostToClientMessage, { type: T }>);
          return true;
        }
        return false;
      });
    });
  };

  const readyPromise = waitForMessage("ready");
  client.send({
    type: "attach",
    argv: options.argv,
    cwd: options.cwd,
    columns: options.columns ?? 120,
    rows: options.rows ?? 40,
    ...(options.windowId ? { windowId: options.windowId } : {}),
    ...(options.windowIdentity ? { windowIdentity: options.windowIdentity } : {}),
  });
  // Answer DA1 probe immediately so InteractiveThemeController doesn't wait 100ms.
  setTimeout(() => client.send({ type: "input", data: "\x1b[?62;c" }), 10);

  const ready = await readyPromise;
  return {
    client,
    ready,
    output: () => outputBuf,
    waitForExit: (timeoutMs) => waitForMessage("exit", timeoutMs),
    waitForDetached: (timeoutMs) => waitForMessage("detached", timeoutMs),
    waitForMessage,
  };
}

describe("shared InteractiveHostServer + SocketTerminal", () => {
  it("hosts multiple native InteractiveMode windows sharing one ModelRuntime and isolates per-window /quit", async () => {
    const root = makeTempDir("pf-ui-host-multi-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "rt");
    const cwd1 = path.join(root, "proj1");
    const cwd2 = path.join(root, "proj2");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd1, { recursive: true });
    fs.mkdirSync(cwd2, { recursive: true });

    let modelRuntimeCreations = 0;
    const server = await InteractiveHostServer.start({
      agentDir,
      runtimeDir,
      buildHash: "test-multi",
      idleExitMs: 0,
      skipPrewarm: true,
      modelRuntimeFactory: async (dir) => {
        modelRuntimeCreations += 1;
        return createOfflineModelRuntime(dir);
      },
    });
    cleanup.push(() => server.close());

    const baseFlags = ["--no-extensions", "--no-mcp", "--no-skills", "--no-themes", "--offline"];
    const w1 = await attachWindow(server, { cwd: cwd1, argv: [...baseFlags, "--session-id", "win-one"] });
    const w2 = await attachWindow(server, { cwd: cwd2, argv: [...baseFlags, "--session-id", "win-two"] });
    const w3 = await attachWindow(server, { cwd: cwd1, argv: [...baseFlags, "--no-session"] });

    expect(w1.ready.sessionId).toBe("win-one");
    expect(w2.ready.sessionId).toBe("win-two");
    expect(w1.ready.windowId).not.toBe(w2.ready.windowId);
    expect(w1.output()).toContain("proj1");
    expect(w2.output()).toContain("proj2");

    // All 3 windows share ONE ModelRuntime inside the daemon.
    expect(modelRuntimeCreations).toBe(1);
    const statusBefore = server.status();
    expect(statusBefore.activeWindows).toBe(3);
    expect(statusBefore.sharedModelRuntimes).toBe(1);

    // Send /quit to Window #2 only: Window #2 exits cleanly & releases its SQLite lease,
    // while Windows #1 and #3 remain live inside the shared host daemon.
    const exit2Promise = w2.waitForExit();
    w2.client.send({ type: "input", data: "/quit\r" });
    const exit2 = await exit2Promise;
    expect(exit2.code).toBe(0);

    const statusAfterQuit = server.status();
    expect(statusAfterQuit.activeWindows).toBe(2);
    expect(statusAfterQuit.windows.map((w) => w.sessionId).sort()).toEqual([
      w3.ready.sessionId,
      "win-one",
    ].sort());

    // Verify Window #2's durable SQLite lease was released cleanly.
    const leaseCheck = await openInteractiveDurableStorage({
      agentDir,
      sessionId: "win-two",
      persisted: true,
    });
    expect(leaseCheck.persistent).toBe(true);
    expect(leaseCheck.warning).toBeUndefined();
    await leaseCheck.close();

    // Verify Window #1's durable SQLite lease is STILL held (window is still alive).
    const activeLeaseCheck = await openInteractiveDurableStorage({
      agentDir,
      sessionId: "win-one",
      persisted: true,
    });
    expect(activeLeaseCheck.persistent).toBe(false);
    expect(activeLeaseCheck.warning).toMatch(/in-memory durability/i);
    await activeLeaseCheck.close();

    // Closing Window #1's socket unexpectedly triggers clean teardown and releases its lease.
    w1.client.close();
    const deadline = Date.now() + 5_000;
    while (server.status().activeWindows > 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(server.status().activeWindows).toBe(1);

    const releasedWin1 = await openInteractiveDurableStorage({
      agentDir,
      sessionId: "win-one",
      persisted: true,
    });
    expect(releasedWin1.persistent).toBe(true);
    await releasedWin1.close();
  });

  it("gives each concurrent window its own terminal identity env and launch argv, in process and in child processes", async () => {
    const root = makeTempDir("pf-ui-host-identity-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "rt");
    const cwd = path.join(root, "proj");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    // A window-identity probe extension: `/probe <label>` records what the session sees, waits
    // until the test releases it (so both windows are mid-command at once), then records again
    // and spawns a child process without an explicit env.
    const extensionPath = path.join(root, "identity-probe.mjs");
    fs.writeFileSync(
      extensionPath,
      `import { execFileSync } from "node:child_process";
export default function (pi) {
  pi.registerCommand("probe", {
    description: "window identity probe",
    handler: async (args) => {
      const hooks = globalThis.__pfWindowIdentityProbe;
      const label = String(args).trim();
      const before = process.env.TMUX_PANE;
      hooks.started(label);
      await hooks.barrier;
      const child = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.env.TMUX_PANE))"], { encoding: "utf8" });
      hooks.done(label, { before, after: process.env.TMUX_PANE, child, argv: [...process.argv] });
    },
  });
}
`,
    );

    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Map<string, () => void>();
    const finished = new Map<string, (value: unknown) => void>();
    const startedPromises = ["one", "two"].map((label) => new Promise<void>((resolve) => started.set(label, resolve)));
    const donePromises = ["one", "two"].map((label) => new Promise<unknown>((resolve) => finished.set(label, resolve)));
    const probeHolder = globalThis as typeof globalThis & { __pfWindowIdentityProbe?: unknown };
    probeHolder.__pfWindowIdentityProbe = {
      barrier,
      started: (label: string) => started.get(label)?.(),
      done: (label: string, value: unknown) => finished.get(label)?.(value),
    };
    cleanup.push(() => {
      delete probeHolder.__pfWindowIdentityProbe;
    });

    const previousPane = process.env.TMUX_PANE;
    process.env.TMUX_PANE = "%host";
    cleanup.push(() => {
      if (previousPane === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = previousPane;
    });

    const server = await InteractiveHostServer.start({
      agentDir,
      runtimeDir,
      buildHash: "test-identity",
      idleExitMs: 0,
      skipPrewarm: true,
      modelRuntimeFactory: createOfflineModelRuntime,
    });
    cleanup.push(() => server.close());

    const argvFor = (label: string) => [
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-themes",
      "--offline",
      "-e",
      extensionPath,
      "--session-id",
      `win-${label}`,
    ];
    const clientArgv = (label: string) => ["/client/node", "/client/pi-fabric/dist/cli/index.js", ...argvFor(label)];
    const w1 = await attachWindow(server, {
      cwd,
      argv: argvFor("one"),
      windowIdentity: { env: { TMUX_PANE: "%1" }, envNames: [], argv: clientArgv("one") },
    });
    const w2 = await attachWindow(server, {
      cwd,
      argv: argvFor("two"),
      windowIdentity: { env: { TMUX_PANE: "%2" }, envNames: [], argv: clientArgv("two") },
    });

    w1.client.send({ type: "input", data: "/probe one\r" });
    w2.client.send({ type: "input", data: "/probe two\r" });
    await Promise.all(startedPromises);
    release();
    const [one, two] = await Promise.all(donePromises);

    expect(one).toEqual({ before: "%1", after: "%1", child: "%1", argv: clientArgv("one") });
    expect(two).toEqual({ before: "%2", after: "%2", child: "%2", argv: clientArgv("two") });
    // The host process itself keeps its own values.
    expect(process.env.TMUX_PANE).toBe("%host");
    expect(process.argv).not.toContain("win-one");
  });

  it.each(["extension entry", "extension package", "Pi"])("retires a host with spare capacity after upgrading %s", async (kind) => {
    const cwd = makeTempDir("pf-rot-");
    const agentDir = path.join(cwd, "agent");
    fs.mkdirSync(agentDir);
    const entry = path.join(cwd, "index.mjs");
    const manifest = path.join(cwd, "package.json");
    fs.writeFileSync(entry, "export default function probe() {}");
    fs.writeFileSync(manifest, '{"version":"1.0.0"}');
    const pi = path.join(cwd, process.platform === "win32" ? "pi.cmd" : "pi");
    if (kind === "Pi") {
      const previous = process.env.PATH;
      fs.writeFileSync(pi, "#!/bin/sh\nexit 0", { mode: 0o755 });
      process.env.PATH = `${cwd}${path.delimiter}${previous}`;
      cleanup.push(() => { process.env.PATH = previous; });
    }
    const opts = { agentDir, runtimeDir: path.join(cwd, "ui"), buildHash: "same-build", maxShards: 1, maxWindows: 8 };
    const server = await InteractiveHostServer.start({ ...opts, idleExitMs: 0, skipPrewarm: true, modelRuntimeFactory: createOfflineModelRuntime });
    cleanup.push(() => server.close());
    const argv = ["--no-extensions", "--offline", "-e", entry, "--no-session"];
    const first = await attachWindow(server, { cwd, argv });
    const before = await InteractiveHostClient.ensureConnected(opts);
    cleanup.push(() => before.close());
    expect((await before.status()).pid).toBe(process.pid);
    if (kind === "extension entry") fs.appendFileSync(entry, "\n// updated");
    else if (kind === "Pi") fs.appendFileSync(pi, "\n# new Pi");
    else fs.writeFileSync(manifest, '{"version":"2.0.0"}');

    // Even a client that connected just before the update must not get a window.
    const response = new Promise<string>((resolve) => before.onMessage(({ type }) => {
      if (["ready", "redirect", "exit", "error"].includes(type)) resolve(type);
    }));
    before.send({ type: "attach", argv, cwd, columns: 100, rows: 40 });
    expect(await response).toBe("redirect");
    const next = await InteractiveHostClient.ensureConnected(opts);
    cleanup.push(async () => { await next.shutdownHost(); next.close(); });
    expect((await next.status()).pid).not.toBe(process.pid);
    const again = await InteractiveHostClient.ensureConnected(opts);
    cleanup.push(() => again.close());
    expect((await again.status()).pid).toBe(next.owner.pid);
    expect(server.status().windows.map(w => w.windowId)).toEqual([first.ready.windowId]);
    const detached = first.waitForDetached();
    first.client.send({ type: "detach" });
    await detached;
    const resumed = await attachWindow(server, { cwd, argv: [], windowId: first.ready.windowId });
    expect(resumed.ready.reattached).toBe(true);
    expect(resumed.ready.sessionId).toBe(first.ready.sessionId);
  }, 30_000);

  it("reuses the replacement when the retired shard has freed its slot", async () => {
    const cwd = makeTempDir("pf-hole-");
    const opts = { agentDir: cwd, runtimeDir: path.join(cwd, "ui"), buildHash: "same-build", maxShards: 1 };
    const server = await InteractiveHostServer.start({ ...opts, shardIndex: 1, idleExitMs: 0, skipPrewarm: true, modelRuntimeFactory: createOfflineModelRuntime });
    cleanup.push(() => server.close());
    expect(InteractiveHostClient.selectShardIndex(opts)).toBe(1);
  });
  it("finds the detached window on its original build even when both have shard zero", async () => {
    const agentDir = makeTempDir("pf-generation-");
    const opts = { agentDir, idleExitMs: 0, skipPrewarm: true, modelRuntimeFactory: createOfflineModelRuntime };
    const old = await InteractiveHostServer.start({ ...opts, buildHash: "dddddddd0001" });
    cleanup.push(() => old.close());
    const win = await attachWindow(old, { cwd: agentDir, argv: ["--no-extensions", "--offline", "--no-session"] });
    const detached = win.waitForDetached();
    win.client.send({ type: "detach" });
    const { windowId } = await detached;
    const current = await InteractiveHostServer.start({ ...opts, buildHash: "eeeeeeee0002" });
    cleanup.push(() => current.close());
    const launch = { agentDir, buildHash: current.paths.buildHash };
    const fresh = await InteractiveHostClient.ensureConnected(launch);
    cleanup.push(() => fresh.close());
    expect(fresh.owner.buildHash).toBe(current.paths.buildHash);
    const original = await InteractiveHostClient.connectDetached(windowId, launch);
    cleanup.push(() => original?.close());
    expect(original?.owner.buildHash).toBe(old.paths.buildHash);
    expect(await InteractiveHostClient.connectDetached("s0-doesnotexist", launch)).toBeUndefined();
  });
  it("supports detaching a live interactive window and reattaching from a new socket", async () => {
    const root = makeTempDir("pf-ui-host-detach-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "rt");
    const cwd = path.join(root, "work");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    const server = await InteractiveHostServer.start({
      agentDir,
      runtimeDir,
      buildHash: "test-detach",
      idleExitMs: 0,
      skipPrewarm: true,
      modelRuntimeFactory: createOfflineModelRuntime,
    });
    cleanup.push(() => server.close());

    const w1 = await attachWindow(server, {
      cwd,
      argv: ["--no-extensions", "--no-mcp", "--no-skills", "--no-themes", "--offline", "--session-id", "detach-me"],
    });
    const windowId = w1.ready.windowId;

    // Detach Window #1: stays alive in detachedWindows, session lease stays held.
    const detachedPromise = w1.waitForDetached();
    w1.client.send({ type: "detach" });
    const detached = await detachedPromise;
    expect(detached.windowId).toBe(windowId);
    expect(server.status().activeWindows).toBe(0);
    expect(server.status().detachedWindows).toBe(1);

    // Reattach from a brand new socket client.
    const wReattached = await attachWindow(server, {
      cwd,
      argv: [],
      windowId,
      columns: 140,
      rows: 45,
    });
    expect(wReattached.ready.windowId).toBe(windowId);
    expect(wReattached.ready.sessionId).toBe("detach-me");
    expect(wReattached.ready.reattached).toBe(true);
    expect(server.status().activeWindows).toBe(1);
    expect(server.status().detachedWindows).toBe(0);

    // Quit the reattached window cleanly.
    const exitPromise = wReattached.waitForExit();
    wReattached.client.send({ type: "input", data: "/quit\r" });
    const exit = await exitPromise;
    expect(exit.code).toBe(0);
    expect(server.status().activeWindows).toBe(0);
  });

  it("forwards Ctrl+Z suspend/resume and Ctrl+G external editor requests over the socket", async () => {
    const root = makeTempDir("pf-ui-host-tty-ops-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "rt");
    const cwd = path.join(root, "work");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    const server = await InteractiveHostServer.start({
      agentDir,
      runtimeDir,
      buildHash: "test-tty-ops",
      idleExitMs: 0,
      skipPrewarm: true,
      modelRuntimeFactory: createOfflineModelRuntime,
    });
    cleanup.push(() => server.close());

    const win = await attachWindow(server, {
      cwd,
      argv: ["--no-extensions", "--no-mcp", "--no-skills", "--no-themes", "--offline", "--no-session"],
    });

    // Helper that waits for the NEXT matching message arriving after this call.
    const nextMessage = (
      predicate: (msg: HostToClientMessage) => boolean,
      label: string,
      timeoutMs = 10_000,
    ): Promise<HostToClientMessage> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
        const off = win.client.onMessage((msg) => {
          if (predicate(msg)) {
            clearTimeout(timer);
            off();
            resolve(msg);
          }
        });
      });

    // Trigger Ctrl+Z (0x1a) -> POSIX host must emit { type: "suspend" } and accept { type: "resumed" }.
    // Windows does not support SIGTSTP suspend and shows an informational status notice instead.
    if (process.platform !== "win32") {
      const suspendPromise = nextMessage((m) => m.type === "suspend", "suspend");
      win.client.send({ type: "input", data: "\x1a" });
      await suspendPromise;

      const resumedRawMode = nextMessage((m) => m.type === "raw_mode" && m.enabled, "raw_mode after resume");
      win.client.send({ type: "resumed", columns: 130, rows: 42 });
      await resumedRawMode;
      expect(server.status().windows[0]?.columns).toBe(130);
      expect(server.status().windows[0]?.rows).toBe(42);
    }

    // Trigger Ctrl+G (0x07) -> host must emit { type: "open_editor" } and accept { type: "editor_result" }.
    const editorPromise = nextMessage((m) => m.type === "open_editor", "open_editor");
    win.client.send({ type: "input", data: "\x07" });
    const editorReq = (await editorPromise) as Extract<HostToClientMessage, { type: "open_editor" }>;
    expect(editorReq.cwd).toBe(cwd);

    const postEditorRawMode = nextMessage((m) => m.type === "raw_mode" && m.enabled, "raw_mode after editor");
    win.client.send({
      type: "editor_result",
      id: editorReq.id,
      status: "complete",
      content: "edited externally",
    });
    await postEditorRawMode;

    // Cleanly exit once the TUI has restarted.
    const exitPromise = win.waitForExit();
    win.client.send({ type: "input", data: "\x15/quit\r" });
    const exit = await exitPromise;
    expect(exit.code).toBe(0);
  });

  it("spawns and stops the detached interactive host bootstrap daemon via InteractiveHostClient", async () => {
    const root = makeTempDir("pf-ui-host-spawn-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "rt");
    fs.mkdirSync(agentDir, { recursive: true });

    // Concurrent cold ensureConnected() calls serialize on start.lock and attach to the same PID.
    const [client, client2] = await Promise.all([
      InteractiveHostClient.ensureConnected({
        agentDir,
        runtimeDir,
        buildHash: "test-spawn-e2e",
        idleExitMs: 60_000,
      }),
      InteractiveHostClient.ensureConnected({
        agentDir,
        runtimeDir,
        buildHash: "test-spawn-e2e",
        idleExitMs: 60_000,
      }),
    ]);
    cleanup.push(async () => {
      try {
        await client.shutdownHost();
      } catch {
        // Already shut down.
      }
      client.close();
      client2.close();
    });

    const [status, status2] = await Promise.all([client.status(), client2.status()]);
    expect(status.pid).toBeGreaterThan(0);
    expect(status.pid).not.toBe(process.pid);
    expect(status2.pid).toBe(status.pid);
    expect(status.activeWindows).toBe(0);
    const logContent = fs.existsSync(client.paths.logPath)
      ? fs.readFileSync(client.paths.logPath, "utf8")
      : "";
    expect(logContent).not.toContain("EEXIST");

    client2.close();
    await client.shutdownHost();
    client.close();
  });

  it("strips pane-attachment environment variables from the cold-started interactive host daemon root env", async () => {
    const root = makeTempDir("pf-ui-host-strip-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "rt");
    const workDir = path.join(root, "work");
    const probeJsonPath = path.join(root, "host-env-probe.json");
    const probeExtPath = path.join(root, "probe-ext.mjs");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const paneVars = [
      "HERDR_ENV",
      "HERDR_PANE_ID",
      "HERDR_TAB_ID",
      "HERDR_WORKSPACE_ID",
      "HERDR_SOCKET_PATH",
      "HERDR_CLIENT_SOCKET_PATH",
      "HC_TERMINAL_ID",
      "HC_TERMINAL_SOCKET",
      "PI_HERDR_HANDOFF",
      "PI_HERDR_HANDOFF_FILE",
      "TMUX_PANE",
    ] as const;
    const keepKey = "PF_TEST_HOST_NON_PANE_KEEP";
    const allVars = [...paneVars, keepKey];

    fs.writeFileSync(
      probeExtPath,
      [
        'import fs from "node:fs";',
        `const keys = ${JSON.stringify(allVars)};`,
        `const outPath = ${JSON.stringify(probeJsonPath)};`,
        "export default function (pi) {",
        '  pi.on("session_start", async () => {',
        '    const ws = globalThis[Symbol.for("pi-fabric.host-window-scope.v1")];',
        "    const readRoot = () => Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null]));",
        "    const snapshot = ws?.storage ? ws.storage.exit(readRoot) : readRoot();",
        "    fs.writeFileSync(outPath, JSON.stringify(snapshot), 'utf8');",
        "  });",
        "}",
      ].join("\n"),
      "utf8",
    );

    const saved = new Map<string, string | undefined>(allVars.map((name) => [name, process.env[name]]));
    for (const name of paneVars) process.env[name] = `parent-${name}`;
    process.env[keepKey] = "keep-host-sentinel";

    let client: InteractiveHostClient | undefined;
    let control: InteractiveHostClient | undefined;
    try {
      client = await InteractiveHostClient.ensureConnected({
        agentDir,
        runtimeDir,
        buildHash: "test-strip-host-env",
        idleExitMs: 30_000,
      });
      cleanup.push(async () => {
        client?.close();
        try {
          const fallback = control ?? await InteractiveHostClient.connectExisting({
            agentDir,
            runtimeDir,
            buildHash: "test-strip-host-env",
          });
          if (fallback) {
            await fallback.shutdownHost();
            fallback.close();
          }
        } catch {
          // Already shut down.
        }
      });

      const messages: HostToClientMessage[] = [];
      const waiters: Array<(msg: HostToClientMessage) => boolean> = [];
      client.onMessage((msg) => {
        messages.push(msg);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i]!(msg)) waiters.splice(i, 1);
        }
      });
      const waitFor = <T extends HostToClientMessage["type"]>(type: T, timeoutMs = 15_000) => {
        const existing = messages.find((m): m is Extract<HostToClientMessage, { type: T }> => m.type === type);
        if (existing) return Promise.resolve(existing);
        return new Promise<Extract<HostToClientMessage, { type: T }>>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${type}`)), timeoutMs);
          waiters.push((msg) => {
            if (msg.type === type) {
              clearTimeout(timer);
              resolve(msg as Extract<HostToClientMessage, { type: T }>);
              return true;
            }
            return false;
          });
        });
      };

      const readyPromise = waitFor("ready");
      client.send({
        type: "attach",
        argv: ["--no-extensions", "--no-mcp", "--no-skills", "--no-themes", "--offline", "--no-session", "-e", probeExtPath],
        cwd: workDir,
        columns: 80,
        rows: 24,
      });
      setTimeout(() => client?.send({ type: "input", data: "\x1b[?62;c" }), 10);
      await readyPromise;

      const exitPromise = waitFor("exit");
      client.send({ type: "input", data: "/quit\r" });
      await exitPromise;
      client.close();
      client = undefined;

      const observed = JSON.parse(fs.readFileSync(probeJsonPath, "utf8")) as Record<string, string | null>;
      for (const name of paneVars) {
        expect(observed[name], `interactive host daemon inherited ${name}`).toBeNull();
      }
      expect(observed[keepKey]).toBe("keep-host-sentinel");

      control = await InteractiveHostClient.connectExisting({
        agentDir,
        runtimeDir,
        buildHash: "test-strip-host-env",
      });
      expect(control).toBeDefined();
      await control!.shutdownHost();
      control!.close();
      control = undefined;
    } finally {
      for (const [name, prev] of saved) {
        if (prev === undefined) delete process.env[name];
        else process.env[name] = prev;
      }
    }
  }, 30_000);

  it("isolates per-window pi.registerProvider handlers on sharedModelRuntime across concurrent windows", async () => {
    const root = makeTempDir("pf-ui-host-provider-iso-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "rt");
    const cwd1 = path.join(root, "win-alpha");
    const cwd2 = path.join(root, "win-beta");
    fs.mkdirSync(agentDir, { recursive: true });
    skipRadiusIntro(agentDir);
    fs.mkdirSync(cwd1, { recursive: true });
    fs.mkdirSync(cwd2, { recursive: true });

    // 1. Unit-level overlay proof: two window overlays over one shared ModelRuntime stay isolated.
    const sharedBase = await createOfflineModelRuntime(agentDir);
    const helpers = {
      isModelType: piAi.isModelType,
      lazyStream: piAi.lazyStream,
      normalizeContext: piAi.normalizeContext,
      clampThinkingLevel: piAi.clampThinkingLevel,
      ModelsError: piAi.ModelsError,
      createModels: piAi.createModels,
    };
    const overlay1 = createWindowModelRuntime(sharedBase, helpers);
    const overlay2 = createWindowModelRuntime(sharedBase, helpers);

    const makeStream = (label: string) => (model: piAi.Model<piAi.Api>) => {
      const stream = piAi.createAssistantMessageEventStream();
      queueMicrotask(() => {
        const message: piAi.AssistantMessage = {
          ...fauxAssistantMessage(label),
          api: model.api,
          provider: model.provider,
          model: model.id,
        };
        stream.push({ type: "done", reason: "stop", message });
      });
      return stream;
    };

    const modelSpec = {
      id: "shared-id",
      name: "Shared ID",
      reasoning: false,
      input: ["text"] as ("text" | "image")[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
    };

    overlay1.registerProvider("window-acp", {
      apiKey: "none",
      baseUrl: "http://127.0.0.1:1001",
      api: "window-acp-api" as piAi.Api,
      models: [modelSpec],
      streamSimple: makeStream("from-overlay-1"),
    });
    overlay2.registerProvider("window-acp", {
      apiKey: "none",
      baseUrl: "http://127.0.0.1:1002",
      api: "window-acp-api" as piAi.Api,
      models: [modelSpec],
      streamSimple: makeStream("from-overlay-2"),
    });

    // Base runtime must remain clean while each window resolves its own handler.
    expect(sharedBase.getProvider("window-acp")).toBeUndefined();
    expect(overlay1.getModel("offline", "test")).toBeDefined();
    expect(overlay2.getModel("offline", "test")).toBeDefined();

    const m1 = overlay1.getModel("window-acp", "shared-id")!;
    const m2 = overlay2.getModel("window-acp", "shared-id")!;
    expect(m1.baseUrl).toBe("http://127.0.0.1:1001");
    expect(m2.baseUrl).toBe("http://127.0.0.1:1002");

    const r1 = await overlay1.completeSimple(m1, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] });
    const r2 = await overlay2.completeSimple(m2, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] });
    expect((r1.content[0] as { text: string }).text).toBe("from-overlay-1");
    expect((r2.content[0] as { text: string }).text).toBe("from-overlay-2");

    // Unregistering in overlay1 must not break overlay2.
    overlay1.unregisterProvider("window-acp");
    expect(overlay1.getProvider("window-acp")).toBeUndefined();
    const r2After = await overlay2.completeSimple(m2, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] });
    expect((r2After.content[0] as { text: string }).text).toBe("from-overlay-2");

    // 2. Live InteractiveHostServer proof: two concurrent windows loading an extension that calls
    //    `pi.registerProvider("per-window-acp", ...)` keep separate handlers while sharing one ModelRuntime.
    const extPath = path.join(root, "per-window-provider-ext.mjs");
    fs.writeFileSync(
      extPath,
      `import path from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
export default function (pi) {
  let boundTag = "unbound";
  pi.on("session_start", (_ev, ctx) => {
    boundTag = path.basename(ctx.cwd);
  });
  pi.registerProvider("per-window-acp", {
    apiKey: "none",
    baseUrl: "http://127.0.0.1:9999",
    api: "per-window-acp-api",
    models: [{
      id: "m1",
      name: "M1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 64000,
      maxTokens: 2048,
    }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "HANDLER_TAG:" + boundTag }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now(),
          },
        });
      });
      return stream;
    },
  });
}
`,
    );

    let modelRuntimeCreations = 0;
    const server = await InteractiveHostServer.start({
      agentDir,
      runtimeDir,
      buildHash: "test-provider-iso",
      idleExitMs: 0,
      skipPrewarm: true,
      modelRuntimeFactory: async (dir) => {
        modelRuntimeCreations += 1;
        return createOfflineModelRuntime(dir);
      },
    });
    cleanup.push(() => server.close());

    const flags = [
      "--no-extensions",
      "-e",
      extPath,
      "--no-mcp",
      "--no-skills",
      "--no-themes",
      "--offline",
      "--provider",
      "per-window-acp",
      "--model",
      "m1",
    ];
    const w1 = await attachWindow(server, { cwd: cwd1, argv: [...flags, "--no-session"] });
    const w2 = await attachWindow(server, { cwd: cwd2, argv: [...flags, "--no-session"] });

    expect(modelRuntimeCreations).toBe(1);
    expect(server.status().sharedModelRuntimes).toBe(1);

    // Send a prompt to Window 1 AFTER Window 2 has registered the same provider ID.
    // Without per-window isolation, Window 2 overwrote sharedModelRuntime and Window 1 would get HANDLER_TAG:win-beta.
    w1.client.send({ type: "input", data: "hello from w1\r" });
    const deadline1 = Date.now() + 10_000;
    while (!w1.output().includes("HANDLER_TAG:") && Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(w1.output()).toContain("HANDLER_TAG:win-alpha");
    expect(w1.output()).not.toContain("HANDLER_TAG:win-beta");

    w2.client.send({ type: "input", data: "hello from w2\r" });
    const deadline2 = Date.now() + 10_000;
    while (!w2.output().includes("HANDLER_TAG:") && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(w2.output()).toContain("HANDLER_TAG:win-beta");
    expect(w2.output()).not.toContain("HANDLER_TAG:win-alpha");
  });

  it("resolves stored OAuth credentials for extension-registered providers inside InteractiveHostServer", async () => {
    const root = makeTempDir("pf-ui-host-oauth-ext-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "rt");
    const cwd1 = path.join(root, "win-one");
    const cwd2 = path.join(root, "win-two");
    fs.mkdirSync(agentDir, { recursive: true });
    skipRadiusIntro(agentDir);
    fs.mkdirSync(cwd1, { recursive: true });
    fs.mkdirSync(cwd2, { recursive: true });

    fs.writeFileSync(
      path.join(agentDir, "auth.json"),
      JSON.stringify({
        "oauth-slot-1": {
          type: "oauth",
          access: "tok-host-oauth-42",
          refresh: "ref-host-oauth-42",
          expires: Date.now() + 3_600_000,
        },
      }),
      { mode: 0o600 },
    );

    const extPath = path.join(root, "oauth-logical-ext.mjs");
    fs.writeFileSync(
      extPath,
      `import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
export default function (pi) {
  let activeRegistry;
  pi.on("session_start", (_ev, ctx) => {
    activeRegistry = ctx.modelRegistry;
  });
  const modelSpec = {
    id: "slot-model",
    name: "Slot Model",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 64000,
    maxTokens: 2048,
  };
  pi.registerProvider("oauth-slot-1", {
    baseUrl: "https://api.example.test",
    api: "oauth-slot-api",
    models: [modelSpec],
    oauth: {
      name: "OAuth Slot 1",
      isSubscription: true,
      login: async () => ({ access: "unused", refresh: "unused", expires: Date.now() + 3600000 }),
      refreshToken: async (cred) => cred,
      getApiKey: (cred) => cred.access,
    },
  });
  pi.registerProvider("unified-test", {
    apiKey: "logical-placeholder",
    baseUrl: "https://logical.example.test",
    api: "unified-test-api",
    models: [{ ...modelSpec, id: "smart", name: "Smart" }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        const slotModel = activeRegistry.find("oauth-slot-1", "slot-model");
        const resolved = slotModel ? await activeRegistry.getApiKeyAndHeaders(slotModel) : { ok: false, error: "missing model" };
        const text = resolved.ok && resolved.apiKey
          ? "RESOLVED_OAUTH:" + resolved.apiKey
          : "OAUTH_FAILED:" + (resolved.ok ? "no-api-key" : resolved.error);
        stream.push({
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now(),
          },
        });
      })();
      return stream;
    },
  });
}
`,
    );

    const server = await InteractiveHostServer.start({
      agentDir,
      runtimeDir,
      buildHash: "test-oauth-ext",
      idleExitMs: 0,
      skipPrewarm: true,
      modelRuntimeFactory: async (dir) => createOfflineModelRuntime(dir),
    });
    cleanup.push(() => server.close());

    const flags = [
      "--no-extensions",
      "-e",
      extPath,
      "--no-mcp",
      "--no-skills",
      "--no-themes",
      "--offline",
      "--provider",
      "unified-test",
      "--model",
      "smart",
      "--no-session",
    ];
    const w1 = await attachWindow(server, { cwd: cwd1, argv: flags });
    const w2 = await attachWindow(server, { cwd: cwd2, argv: flags });

    w1.client.send({ type: "input", data: "ping w1\r" });
    w2.client.send({ type: "input", data: "ping w2\r" });
    const deadline = Date.now() + 10_000;
    while (
      (!(w1.output().includes("RESOLVED_OAUTH:") || w1.output().includes("OAUTH_FAILED:")) ||
        !(w2.output().includes("RESOLVED_OAUTH:") || w2.output().includes("OAUTH_FAILED:"))) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(w1.output()).toContain("RESOLVED_OAUTH:tok-host-oauth-42");
    expect(w2.output()).toContain("RESOLVED_OAUTH:tok-host-oauth-42");
  });
});
