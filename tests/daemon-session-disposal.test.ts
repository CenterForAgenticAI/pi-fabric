import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { FabricDaemonClient, FabricDaemonServer } from "../src/daemon.js";

it("releases settled agent extensions and recreates them on resume without closing live sessions", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-release-"));
  const locator = { agentDir: path.join(root, "agent"), runtimeDir: path.join(root, "run"), stateDir: path.join(root, "state"), buildHash: "release1" };
  const models = createModels();
  const faux = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: false }], tokensPerSecond: 100_000 });
  models.setProvider(faux.provider);
  faux.setResponses([
    () => fauxAssistantMessage("ok"),
    () => fauxAssistantMessage("resumed"),
    () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "offline failure" }),
  ]);
  const live = new Set<number>();
  let starts = 0;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const events: string[] = [];
  const server = await FabricDaemonServer.start({
    ...locator, maxShards: 1, idleExitMs: 0, inProcessShards: true, models,
    defaultModel: () => ({ provider: "offline", modelId: "test" }),
    piExtensionFactories: [{ name: "lifetime", factory(pi) {
      let id: number;
      pi.on("session_start", () => {
        id = ++starts;
        live.add(id);
      });
      pi.on("agent_settled", async () => {
        if (id !== 2) return;
        events.push("settling");
        await hold;
        events.push("settled");
      });
      pi.on("session_shutdown", () => {
        events.push(`shutdown ${id}`);
        live.delete(id);
      });
    } }],
  });
  const client = (await FabricDaemonClient.connectExisting(locator))!;
  try {
    const create = (kind: "agent" | "session") => client.createConversation({ cwd: root, kind, fullCodeMode: false });
    const run = async (conversationId: string) => {
      await client.submit({ conversationId, content: "hello" });
      return client.wait(conversationId, 10_000);
    };
    const session = await create("session");
    expect([...live]).toEqual([1]);
    const agent = await create("agent");
    expect((await run(agent.id)).text).toBe("ok");
    await vi.waitFor(() => expect(events).toEqual(["settling"]));
    expect([...live]).toEqual([1, 2]);
    release();
    await vi.waitFor(() => expect(events).toEqual(["settling", "settled", "shutdown 2"]));
    expect([...live]).toEqual([1]);
    const first = await client.watch({ conversationId: agent.id, interactiveUi: true }, {});
    const second = await client.watch({ conversationId: agent.id }, {});
    expect((await run(agent.id)).text).toBe("resumed");
    expect(starts).toBe(3);
    await first.stop();
    expect([...live]).toEqual([1, 3]);
    await second.stop();
    await vi.waitFor(() => expect([...live]).toEqual([1]));
    expect((await run(agent.id)).error).toBe("Run unanswered: model_error");
    await vi.waitFor(() => expect([...live]).toEqual([1]));
    await client.abort(session.id);
    await vi.waitFor(() => expect(live.size).toBe(0));
  } finally {
    release();
    await client.close();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
