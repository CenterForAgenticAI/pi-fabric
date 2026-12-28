import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { FabricDaemonServer } from "../src/daemon/server.js";
import { rmTempSync } from "./fixtures/temp-cleanup.js";

it("keeps the configured RPC timeout for noninteractive commands and shortcuts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-timeout-"));
  const paths = { agentDir: path.join(root, "agent"), runtimeDir: path.join(root, "run"), stateDir: path.join(root, "state"), buildHash: "timeout1" };
  fs.mkdirSync(paths.agentDir);
  const models = createModels();
  models.setProvider(fauxProvider({ provider: "offline", models: [{ id: "m1", reasoning: false }] }).provider);
  const handler = async () => { await new Promise((resolve) => setTimeout(resolve, 600)); };
  const server = await FabricDaemonServer.start({
    ...paths,
    maxShards: 1,
    idleExitMs: 0,
    inProcessShards: true,
    models,
    defaultModel: () => ({ provider: "offline", modelId: "m1" }),
    piExtensionFactories: [{ name: "slow", factory: (pi) => {
      pi.registerCommand("slow", { handler });
      pi.registerShortcut("ctrl+shift+d", { handler });
    } }],
  });
  const client = (await FabricDaemonClient.connectExisting(paths))!;
  try {
    const { id: conversationId } = await client.createConversation({ cwd: root, kind: "session", fullCodeMode: true });
    const impatient = (await FabricDaemonClient.connectExisting({ ...paths, requestTimeoutMs: 200 }))!;
    try {
      await Promise.all([
        expect(impatient.runCommand({ conversationId, name: "slow" })).rejects.toThrow("conversation.command timed out after 200ms"),
        expect(impatient.runShortcut({ conversationId, shortcut: "ctrl+shift+d" })).rejects.toThrow("conversation.shortcut timed out after 200ms"),
      ]);
    } finally {
      await impatient.close();
    }
  } finally {
    await client.close();
    await server.close();
    rmTempSync(root);
  }
});
