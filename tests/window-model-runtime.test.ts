import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as piAi from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createWindowModelRuntime } from "../src/cli/host/window-model-runtime.js";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const baseHelpers = () => ({
  isModelType: piAi.isModelType,
  lazyStream: piAi.lazyStream,
  normalizeContext: piAi.normalizeContext,
  clampThinkingLevel: piAi.clampThinkingLevel,
  ModelsError: piAi.ModelsError,
  createModels: piAi.createModels,
});

const sampleModelSpec = {
  id: "claude-sonnet",
  name: "Claude Sonnet",
  reasoning: false,
  input: ["text"] as ("text" | "image")[],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
};

function makeEchoApiKeyStream(seenKeys: Array<string | undefined>) {
  return (model: piAi.Model<piAi.Api>, _context: piAi.Context, options?: piAi.SimpleStreamOptions) => {
    seenKeys.push(options?.apiKey);
    const stream = piAi.createAssistantMessageEventStream();
    queueMicrotask(() => {
      const message: piAi.AssistantMessage = {
        ...fauxAssistantMessage(`key:${options?.apiKey ?? "missing"}`),
        api: model.api,
        provider: model.provider,
        model: model.id,
      };
      stream.push({ type: "done", reason: "stop", message });
    });
    return stream;
  };
}

describe("createWindowModelRuntime stored credentials and OAuth", () => {
  it("resolves stored OAuth credentials for extension-registered providers while keeping windows isolated", async () => {
    const root = makeTempDir("pf-wmr-oauth-");
    const authPath = path.join(root, "auth.json");
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        "anthropic-account-6": {
          type: "oauth",
          access: "tok-valid-6",
          refresh: "ref-valid-6",
          expires: Date.now() + 3_600_000,
        },
      }),
      { mode: 0o600 },
    );

    const sharedBase = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      allowModelNetwork: false,
    });
    const overlay1 = createWindowModelRuntime(sharedBase, baseHelpers());
    const overlay2 = createWindowModelRuntime(sharedBase, baseHelpers());

    const seenKeys: Array<string | undefined> = [];
    overlay1.registerProvider("anthropic-account-6", {
      baseUrl: "https://api.anthropic.com",
      api: "test-oauth-api" as piAi.Api,
      headers: { "X-Slot": "slot-6" },
      models: [sampleModelSpec],
      oauth: {
        name: "Anthropic Slot 6",
        isSubscription: true,
        login: async () => ({
          access: "unused",
          refresh: "unused",
          expires: Date.now() + 3_600_000,
        }),
        refreshToken: async (cred) => cred,
        getApiKey: (cred) => cred.access,
        modifyModels: (models, cred) =>
          models.map((m) => ({ ...m, name: `${m.name} (${cred.access})` })),
      },
      streamSimple: makeEchoApiKeyStream(seenKeys),
    });

    // Provisional sync checks immediately after registration (mirrors ModelRuntime).
    expect(overlay1.hasConfiguredAuth("anthropic-account-6")).toBe(true);
    expect(overlay1.isUsingOAuth("anthropic-account-6")).toBe(true);
    expect(overlay1.isUsingSubscription("anthropic-account-6")).toBe(true);
    expect(overlay1.getProviderAuthStatus("anthropic-account-6")).toEqual({
      configured: true,
      source: "stored",
    });
    expect(
      overlay1
        .getAvailableSnapshot()
        .some((m) => m.provider === "anthropic-account-6" && m.id === "claude-sonnet"),
    ).toBe(true);

    // Window isolation: neither sharedBase nor overlay2 sees overlay1's registration.
    expect(sharedBase.getProvider("anthropic-account-6")).toBeUndefined();
    expect(overlay2.getProvider("anthropic-account-6")).toBeUndefined();

    // Authoritative async checks and credential resolution.
    expect(await overlay1.checkAuth("anthropic-account-6")).toEqual({
      type: "oauth",
      source: "OAuth",
    });
    const authById = await overlay1.getAuth("anthropic-account-6");
    expect(authById?.source).toBe("OAuth");
    expect(authById?.auth.apiKey).toBe("tok-valid-6");
    expect(authById?.auth.headers).toEqual({ "X-Slot": "slot-6" });

    const model = overlay1.getModel("anthropic-account-6", "claude-sonnet")!;
    const authByModel = await overlay1.getAuth(model);
    expect(authByModel?.auth.apiKey).toBe("tok-valid-6");
    expect(authByModel?.auth.headers).toEqual({ "X-Slot": "slot-6" });

    const available = await overlay1.getAvailable("anthropic-account-6");
    expect(available.map((m) => m.id)).toEqual(["claude-sonnet"]);

    // refresh() invokes ext.oauth.modifyModels with the stored OAuth credential.
    await overlay1.refresh({ allowNetwork: false, providers: ["anthropic-account-6"] });
    expect(overlay1.getModel("anthropic-account-6", "claude-sonnet")?.name).toBe(
      "Claude Sonnet (tok-valid-6)",
    );

    // Streaming resolves OAuth token and passes it to streamSimple.
    const reply = await overlay1.completeSimple(model, {
      messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
    });
    expect(seenKeys).toEqual(["tok-valid-6"]);
    expect((reply.content[0] as { text: string }).text).toBe("key:tok-valid-6");
  });

  it("refreshes expired OAuth credentials once under lock across concurrent windows and persists to auth.json", async () => {
    const root = makeTempDir("pf-wmr-oauth-refresh-");
    const authPath = path.join(root, "auth.json");
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        "oauth-slot": {
          type: "oauth",
          access: "expired-tok-1",
          refresh: "single-use-ref-1",
          expires: Date.now() - 60_000,
        },
      }),
      { mode: 0o600 },
    );

    const sharedBase = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      allowModelNetwork: false,
    });
    const overlay1 = createWindowModelRuntime(sharedBase, baseHelpers());
    const overlay2 = createWindowModelRuntime(sharedBase, baseHelpers());

    const refreshToken = vi.fn(async (cred: piAi.OAuthCredential) => {
      await new Promise((r) => setTimeout(r, 25));
      return {
        ...cred,
        access: "fresh-tok-2",
        refresh: "single-use-ref-2",
        expires: Date.now() + 3_600_000,
      };
    });

    const config = {
      baseUrl: "https://api.example.test",
      api: "test-oauth-refresh-api" as piAi.Api,
      models: [sampleModelSpec],
      oauth: {
        name: "OAuth Slot",
        login: async () => ({
          access: "unused",
          refresh: "unused",
          expires: Date.now() + 3_600_000,
        }),
        refreshToken,
        getApiKey: (cred: piAi.OAuthCredential) => cred.access,
      },
    };
    overlay1.registerProvider("oauth-slot", config);
    overlay2.registerProvider("oauth-slot", config);

    const [a1, a2] = await Promise.all([
      overlay1.getAuth("oauth-slot"),
      overlay2.getAuth("oauth-slot"),
    ]);
    expect(a1?.auth.apiKey).toBe("fresh-tok-2");
    expect(a2?.auth.apiKey).toBe("fresh-tok-2");
    expect(refreshToken).toHaveBeenCalledTimes(1);

    await overlay1.settleCredentialWrites();
    const persisted = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<
      string,
      { access: string; refresh: string }
    >;
    expect(persisted["oauth-slot"]?.access).toBe("fresh-tok-2");
    expect(persisted["oauth-slot"]?.refresh).toBe("single-use-ref-2");
  });

  it("routes virtual models to locally registered OAuth providers", async () => {
    const root = makeTempDir("pf-wmr-virtual-oauth-");
    const authPath = path.join(root, "auth.json");
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        "oauth-slot": {
          type: "oauth",
          access: "tok-routed",
          refresh: "ref-routed",
          expires: Date.now() + 3_600_000,
        },
      }),
      { mode: 0o600 },
    );

    const sharedBase = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      allowModelNetwork: false,
    });
    const overlay = createWindowModelRuntime(sharedBase, baseHelpers());

    const seenKeys: Array<string | undefined> = [];
    overlay.registerProvider("oauth-slot", {
      baseUrl: "https://api.example.test",
      api: "test-routed-api" as piAi.Api,
      models: [sampleModelSpec],
      oauth: {
        name: "OAuth Slot",
        login: async () => ({
          access: "unused",
          refresh: "unused",
          expires: Date.now() + 3_600_000,
        }),
        refreshToken: async (cred) => cred,
        getApiKey: (cred) => cred.access,
      },
      streamSimple: makeEchoApiKeyStream(seenKeys),
    });

    const physicalSlotModel = overlay.getModel("oauth-slot", "claude-sonnet")!;
    overlay.registerVirtualModel({
      provider: "unified",
      id: "smart",
      name: "Smart",
      route: async () => ({
        model: physicalSlotModel,
        thinkingLevel: "off",
      }),
    });

    const virtualModel = overlay.getModel("unified", "smart")!;
    const route = await overlay.resolveModel(virtualModel, [], {
      reason: "direct",
      thinkingLevel: "off",
    });
    expect(route.model.provider).toBe("oauth-slot");
    expect(route.model.id).toBe("claude-sonnet");

    const reply = await overlay.completeSimple(virtualModel, {
      messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
    });
    expect(seenKeys).toEqual(["tok-routed"]);
    expect((reply.content[0] as { text: string }).text).toBe("key:tok-routed");
  });

  it("resolves stored api_key credentials with precedence over fallback apiKey and isolates per-window runtime keys", async () => {
    const root = makeTempDir("pf-wmr-apikey-");
    const authPath = path.join(root, "auth.json");
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        "stored-only": { type: "api_key", key: "stored-sk-123" },
        "stored-over-fallback": { type: "api_key", key: "stored-sk-456" },
      }),
      { mode: 0o600 },
    );

    const sharedBase = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      allowModelNetwork: false,
    });
    const overlay1 = createWindowModelRuntime(sharedBase, baseHelpers());
    const overlay2 = createWindowModelRuntime(sharedBase, baseHelpers());

    overlay1.registerProvider("stored-only", {
      baseUrl: "https://api.example.test",
      api: "test-apikey-api" as piAi.Api,
      models: [sampleModelSpec],
    });
    overlay1.registerProvider("stored-over-fallback", {
      apiKey: "fallback-key",
      baseUrl: "https://api.example.test",
      api: "test-apikey-api" as piAi.Api,
      models: [sampleModelSpec],
    });
    overlay2.registerProvider("stored-only", {
      baseUrl: "https://api.example.test",
      api: "test-apikey-api" as piAi.Api,
      models: [sampleModelSpec],
    });

    expect(overlay1.hasConfiguredAuth("stored-only")).toBe(true);
    expect(overlay1.isUsingOAuth("stored-only")).toBe(false);
    expect(overlay1.getProviderAuthStatus("stored-only")).toEqual({
      configured: true,
      source: "stored",
    });
    expect((await overlay1.getAuth("stored-only"))?.auth.apiKey).toBe("stored-sk-123");

    // Stored credential owns the provider over static/fallback ext.apiKey.
    expect(overlay1.getProviderAuthStatus("stored-over-fallback")).toEqual({
      configured: true,
      source: "stored",
    });
    expect((await overlay1.getAuth("stored-over-fallback"))?.auth.apiKey).toBe("stored-sk-456");

    // Runtime API keys remain window-isolated and do not touch auth.json.
    await overlay1.setRuntimeApiKey("stored-only", "runtime-win1-key");
    expect(overlay1.getProviderAuthStatus("stored-only")).toEqual({
      configured: true,
      source: "runtime",
    });
    expect((await overlay1.getAuth("stored-only"))?.auth.apiKey).toBe("runtime-win1-key");
    expect((await overlay2.getAuth("stored-only"))?.auth.apiKey).toBe("stored-sk-123");

    await overlay1.removeRuntimeApiKey("stored-only");
    expect(overlay1.getProviderAuthStatus("stored-only")).toEqual({
      configured: true,
      source: "stored",
    });
    expect((await overlay1.getAuth("stored-only"))?.auth.apiKey).toBe("stored-sk-123");
  });

  it("supports login and logout on locally registered providers and propagates via shared auth.json", async () => {
    const root = makeTempDir("pf-wmr-login-");
    const authPath = path.join(root, "auth.json");
    fs.writeFileSync(authPath, "{}", { mode: 0o600 });

    const sharedBase = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      allowModelNetwork: false,
    });
    const overlay1 = createWindowModelRuntime(sharedBase, baseHelpers());
    const overlay2 = createWindowModelRuntime(sharedBase, baseHelpers());

    const config = {
      baseUrl: "https://api.example.test",
      api: "test-login-api" as piAi.Api,
      models: [sampleModelSpec],
      oauth: {
        name: "Login Slot",
        isSubscription: true,
        login: async () => ({
          access: "logged-in-tok",
          refresh: "logged-in-ref",
          expires: Date.now() + 3_600_000,
        }),
        refreshToken: async (cred: piAi.OAuthCredential) => cred,
        getApiKey: (cred: piAi.OAuthCredential) => cred.access,
      },
    };
    overlay1.registerProvider("login-slot", config);
    overlay2.registerProvider("login-slot", config);

    expect(overlay1.hasConfiguredAuth("login-slot")).toBe(false);
    expect(await overlay1.getAuth("login-slot")).toBeUndefined();

    const cred = await overlay1.login("login-slot", "oauth", {
      notify: () => undefined,
      prompt: async () => "",
    });
    expect(cred.type).toBe("oauth");
    expect(overlay1.hasConfiguredAuth("login-slot")).toBe(true);
    expect(overlay1.isUsingOAuth("login-slot")).toBe(true);
    expect(overlay1.getProviderAuthStatus("login-slot")).toEqual({
      configured: true,
      source: "stored",
    });
    expect((await overlay1.getAuth("login-slot"))?.auth.apiKey).toBe("logged-in-tok");
    // Another window reading from the shared store immediately sees the new login.
    expect((await overlay2.getAuth("login-slot"))?.auth.apiKey).toBe("logged-in-tok");

    await overlay1.logout("login-slot");
    expect(overlay1.hasConfiguredAuth("login-slot")).toBe(false);
    expect(await overlay1.getAuth("login-slot")).toBeUndefined();
    expect(await overlay2.getAuth("login-slot")).toBeUndefined();
  });

  it("preserves base provider auth when an extension wraps streamSimple without overriding auth", async () => {
    const root = makeTempDir("pf-wmr-wrap-base-");
    const authPath = path.join(root, "auth.json");
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        "base-wrapped": { type: "api_key", key: "base-stored-key" },
      }),
      { mode: 0o600 },
    );

    const sharedBase = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      allowModelNetwork: false,
    });
    const baseApi = "base-wrapped-api" as piAi.Api;
    const baseModel: piAi.Model<piAi.Api> = {
      ...sampleModelSpec,
      id: "wrapped-model",
      api: baseApi,
      provider: "base-wrapped",
      baseUrl: "https://api.example.test",
    };
    sharedBase.registerNativeProvider({
      id: "base-wrapped",
      name: "Base Wrapped",
      baseUrl: "https://api.example.test",
      auth: {
        apiKey: {
          name: "API key",
          resolve: async ({ credential }) =>
            credential?.key ? { auth: { apiKey: credential.key }, source: "stored credential" } : undefined,
        },
      },
      getModels: () => [baseModel],
      stream: () => {
        throw new Error("unexpected base stream");
      },
      streamSimple: () => {
        throw new Error("unexpected base streamSimple");
      },
    });
    await sharedBase.refresh({ allowNetwork: false, providers: ["base-wrapped"] });

    const overlay = createWindowModelRuntime(sharedBase, baseHelpers());
    const seenKeys: Array<string | undefined> = [];
    overlay.registerProvider("base-wrapped", {
      api: baseApi,
      streamSimple: makeEchoApiKeyStream(seenKeys),
    });

    expect(overlay.hasConfiguredAuth("base-wrapped")).toBe(true);
    expect(overlay.getProviderAuthStatus("base-wrapped")).toEqual({
      configured: true,
      source: "stored",
    });
    const reply = await overlay.completeSimple(overlay.getModel("base-wrapped", "wrapped-model")!, {
      messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
    });
    expect(seenKeys).toEqual(["base-stored-key"]);
    expect((reply.content[0] as { text: string }).text).toBe("key:base-stored-key");
  });
});
