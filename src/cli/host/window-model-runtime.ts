import { execSync } from "node:child_process";
import type {
  AnyModel,
  Api,
  AssistantImages,
  AssistantMessage,
  AssistantMessageEventStream,
  AuthCheck,
  AuthInteraction,
  AuthOperationOptions,
  AuthResult,
  AuthType,
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierResult,
  Context,
  Credential,
  CredentialInfo,
  CredentialStore,
  DeferredHandle,
  ImageApi,
  ImageModel,
  ImagesContext,
  LoginOptions,
  Message,
  Model,
  ModelsApiStreamOptions,
  ModelsClassifierOptions,
  ModelsDeferredCancelOptions,
  ModelsDeferredFetchOptions,
  ModelsError as ModelsErrorType,
  ModelsImagesOptions,
  ModelsRefreshOptions,
  ModelsRefreshResult,
  ModelsSimpleStreamOptions,
  ModelThinkingLevel,
  ModelType,
  ModelTypeMap,
  OAuthCredential,
  Provider,
  ProviderHeaders,
  RefreshModelsContext,
} from "@earendil-works/pi-ai";
import type {
  ModelRoute,
  ModelRouteReason,
  ModelRouteRequest,
  ModelRuntime,
  VirtualModelDefinition,
} from "@earendil-works/pi-coding-agent";

type ProviderConfigInput = Parameters<ModelRuntime["registerProvider"]>[1];
type AuthStatus = ReturnType<ModelRuntime["getProviderAuthStatus"]>;
type CompatibilityRequestConfig = ReturnType<ModelRuntime["getCompatibilityRequestConfig"]>;
type ModelRuntimeAuthOverrides = Parameters<ModelRuntime["getAuth"]>[1];
type ProviderModelConfig = NonNullable<ProviderConfigInput["models"]>[number];
type ExtensionOAuthConfig = NonNullable<ProviderConfigInput["oauth"]>;

export interface WindowModelRuntimeHelpers {
  isModelType: typeof import("@earendil-works/pi-ai").isModelType;
  lazyStream: typeof import("@earendil-works/pi-ai").lazyStream;
  normalizeContext: typeof import("@earendil-works/pi-ai").normalizeContext;
  clampThinkingLevel: typeof import("@earendil-works/pi-ai").clampThinkingLevel;
  ModelsError: typeof ModelsErrorType;
  createModels: typeof import("@earendil-works/pi-ai").createModels;
  getApiProvider?: typeof import("@earendil-works/pi-ai/compat").getApiProvider;
  credentials?: CredentialStore;
}

function isCredentialStore(value: unknown): value is CredentialStore {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as CredentialStore).read === "function" &&
    typeof (value as CredentialStore).list === "function" &&
    typeof (value as CredentialStore).modify === "function" &&
    typeof (value as CredentialStore).delete === "function"
  );
}

function resolveBackingCredentials(
  base: ModelRuntime,
  helpers: WindowModelRuntimeHelpers,
): CredentialStore | undefined {
  if (helpers.credentials) return helpers.credentials;
  const baseCredentials = Reflect.get(base as object, "credentials");
  return isCredentialStore(baseCredentials) ? baseCredentials : undefined;
}

const VIRTUAL_MODEL_API = "pi-virtual" as Api;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
const commandResultCache = new Map<string, string>();

type TemplatePart = { type: "literal"; value: string } | { type: "env"; name: string };

function parseTemplate(config: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  const pushLiteral = (value: string): void => {
    if (!value) return;
    const prev = parts[parts.length - 1];
    if (prev?.type === "literal") prev.value += value;
    else parts.push({ type: "literal", value });
  };
  let i = 0;
  while (i < config.length) {
    const dollar = config.indexOf("$", i);
    if (dollar < 0) {
      pushLiteral(config.slice(i));
      break;
    }
    pushLiteral(config.slice(i, dollar));
    const next = config[dollar + 1];
    if (next === "$" || next === "!") {
      pushLiteral(next);
      i = dollar + 2;
      continue;
    }
    if (next === "{") {
      const end = config.indexOf("}", dollar + 2);
      if (end < 0) {
        pushLiteral("$");
        i = dollar + 1;
        continue;
      }
      const name = config.slice(dollar + 2, end);
      if (ENV_VAR_NAME_RE.test(name)) parts.push({ type: "env", name });
      else pushLiteral(config.slice(dollar, end + 1));
      i = end + 1;
      continue;
    }
    const match = config.slice(dollar + 1).match(ENV_VAR_NAME_PREFIX_RE);
    if (match) {
      parts.push({ type: "env", name: match[0] });
      i = dollar + 1 + match[0].length;
      continue;
    }
    pushLiteral("$");
    i = dollar + 1;
  }
  return parts;
}

function getConfigEnvVarNames(config: string): string[] {
  if (config.startsWith("!")) return [];
  const names: string[] = [];
  for (const part of parseTemplate(config)) {
    if (part.type === "env" && !names.includes(part.name)) names.push(part.name);
  }
  return names;
}

function resolveEnvVar(name: string, env?: Record<string, string>): string | undefined {
  return env?.[name] || process.env[name] || undefined;
}

function isConfigValueConfigured(config: string, env?: Record<string, string>): boolean {
  if (config.startsWith("!")) return true;
  return getConfigEnvVarNames(config).every((name) => resolveEnvVar(name, env) !== undefined);
}

function resolveConfigValueOrThrow(config: string, label: string, env?: Record<string, string>): string {
  if (config.startsWith("!")) {
    const cmd = config.slice(1);
    const cached = commandResultCache.get(cmd);
    if (cached !== undefined) return cached;
    const output = execSync(cmd, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (!output) throw new Error(`Command for ${label} produced empty output`);
    commandResultCache.set(cmd, output);
    return output;
  }
  let resolved = "";
  for (const part of parseTemplate(config)) {
    if (part.type === "literal") {
      resolved += part.value;
      continue;
    }
    const value = resolveEnvVar(part.name, env);
    if (value === undefined) {
      throw new Error(`Missing environment variable "${part.name}" for ${label}`);
    }
    resolved += value;
  }
  return resolved;
}

function resolveHeadersOrThrow(
  headers: Record<string, string> | undefined,
  label: string,
  env?: Record<string, string>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = resolveConfigValueOrThrow(value, `header "${key}" of ${label}`, env);
  }
  return out;
}

function mergeHeaders(
  base: ProviderHeaders | undefined,
  override: ProviderHeaders | undefined,
): ProviderHeaders | undefined {
  if (!base && !override) return undefined;
  const merged: Record<string, string> = { ...(base as Record<string, string> | undefined) };
  for (const [name, value] of Object.entries((override ?? {}) as Record<string, string>)) {
    const lower = name.toLowerCase();
    for (const existing of Object.keys(merged)) {
      if (existing.toLowerCase() === lower) delete merged[existing];
    }
    merged[name] = value;
  }
  return merged;
}

function withConfiguredAuth(
  auth: { apiKey?: string; headers?: ProviderHeaders; baseUrl?: string },
  headers: Record<string, string> | undefined,
  authHeader: boolean,
): { apiKey?: string; headers?: ProviderHeaders; baseUrl?: string } {
  let mergedHeaders = auth.headers || headers ? mergeHeaders(auth.headers, headers) : undefined;
  if (authHeader) {
    if (!auth.apiKey) throw new Error("authHeader requires a resolved API key");
    mergedHeaders = mergeHeaders(mergedHeaders, { Authorization: `Bearer ${auth.apiKey}` });
  }
  return { ...auth, ...(mergedHeaders ? { headers: mergedHeaders } : {}) };
}

function getAllProviderModels(provider: Provider | undefined): readonly AnyModel[] {
  return provider ? (provider.getAllModels?.() ?? provider.getModels()) : [];
}

function isVirtualModel(model: { api: string }): boolean {
  return model.api === VIRTUAL_MODEL_API;
}

function createVirtualModelEntry(definition: Omit<VirtualModelDefinition, "route">): Model<Api> {
  const levels = definition.thinkingLevels?.length ? definition.thinkingLevels : (["off"] as const);
  const reasoning = levels.some((level) => level !== "off");
  const thinkingLevelMap = reasoning
    ? Object.fromEntries(levels.filter((level) => level !== "off").map((level) => [level, level]))
    : undefined;
  return {
    id: definition.id,
    name: definition.name,
    api: VIRTUAL_MODEL_API,
    provider: definition.provider,
    baseUrl: "",
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: [...(definition.input ?? ["text", "image"])],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: definition.contextWindow ?? 0,
    maxTokens: definition.maxTokens ?? 0,
  } as Model<Api>;
}

function findLatestResponse(messages: readonly Message[]): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    const assistant = msg as AssistantMessage;
    if (assistant.stopReason === "error" || assistant.stopReason === "aborted") continue;
    if (isVirtualModel({ api: assistant.api })) continue;
    return assistant;
  }
  return undefined;
}

function adaptOAuth(config: ExtensionOAuthConfig): NonNullable<Provider["auth"]["oauth"]> {
  return {
    name: config.name,
    ...(config.isSubscription !== undefined ? { isSubscription: config.isSubscription } : {}),
    login: async (callbacks) => {
      const credential = await config.login({
        onAuth: (info) => callbacks.notify({ type: "auth_url", ...info }),
        onDeviceCode: (info) => callbacks.notify({ type: "device_code", ...info }),
        onPrompt: (prompt) => callbacks.prompt({ type: "text", ...prompt }),
        onProgress: (message) => callbacks.notify({ type: "progress", message }),
        onManualCodeInput: () => callbacks.prompt({ type: "manual_code", message: "Paste the authorization code" }),
        onSelect: (prompt) => callbacks.prompt({ type: "select", ...prompt }),
        ...(callbacks.signal ? { signal: callbacks.signal } : {}),
      });
      return { ...credential, type: "oauth" as const };
    },
    refresh: async (credential, signal) => ({
      ...(await config.refreshToken(credential, signal)),
      type: "oauth" as const,
    }),
    toAuth: async (credential) => ({ apiKey: config.getApiKey(credential) }),
  };
}

function mergeVirtualModelsIntoProvider(
  providerId: string,
  provider: Provider | undefined,
  virtualModels: readonly Model<Api>[],
  isModelType: WindowModelRuntimeHelpers["isModelType"],
): Provider | undefined {
  if (virtualModels.length === 0) return provider;
  const virtualIds = new Set(virtualModels.map((m) => m.id));
  const mergeList = (baseModels: readonly AnyModel[]): AnyModel[] => {
    const filtered = baseModels.filter((m) => !(isModelType(m, "chat") && virtualIds.has(m.id)));
    return [...filtered, ...virtualModels];
  };
  if (!provider) {
    return {
      id: providerId,
      name: providerId,
      auth: {
        apiKey: {
          name: "Virtual",
          check: async () => ({ type: "api_key", source: "virtual" }),
          resolve: async () => ({ auth: {}, source: "virtual" }),
        },
      },
      getModels: () => [...virtualModels],
      getAllModels: () => [...virtualModels],
      stream: () => {
        throw new Error(`Virtual provider ${providerId} must route models before streaming`);
      },
      streamSimple: () => {
        throw new Error(`Virtual provider ${providerId} must route models before streaming`);
      },
    } as Provider;
  }
  return {
    ...provider,
    getModels: () => mergeList(provider.getModels()).filter((m): m is Model<Api> => isModelType(m, "chat")),
    getAllModels: () => mergeList(getAllProviderModels(provider)),
  };
}

/**
 * Per-window `ModelRuntime` overlay over a daemon-shared `ModelRuntime`.
 *
 * Isolates extension provider registrations (`registerProvider`,
 * `registerNativeProvider`, `unregisterProvider`, `registerVirtualModel`,
 * `unregisterVirtualModel`) and their streaming/auth state per window while
 * reusing the shared runtime's model catalog, credential store, and cached
 * availability snapshot across concurrent windows.
 */
export function createWindowModelRuntime(
  base: ModelRuntime,
  helpers: WindowModelRuntimeHelpers,
): ModelRuntime {
  const {
    isModelType,
    lazyStream,
    normalizeContext,
    clampThinkingLevel,
    ModelsError,
    createModels,
    getApiProvider,
  } = helpers;

  const extensionConfigs = new Map<string, ProviderConfigInput>();
  const nativeProviders = new Map<string, Provider>();
  const unregisteredProviders = new Set<string>();
  const localVirtualModels = new Map<
    string,
    Map<string, { model: Model<Api>; route: VirtualModelDefinition["route"] }>
  >();
  const unregisteredVirtualModels = new Set<string>();
  const composedProviders = new Map<string, Provider>();
  const compositionErrors = new Map<string, string>();
  const localConfigured = new Set<string>();
  const localStoredProviders = new Set<string>();
  const localAuth = new Map<string, AuthCheck | undefined>();
  const localRuntimeApiKeys = new Map<string, string>();
  const pendingCredentialModifications = new Set<Promise<void>>();

  const backingCredentials = resolveBackingCredentials(base, helpers);
  const windowCredentials: CredentialStore = {
    async read(providerId, options) {
      options?.signal?.throwIfAborted();
      const runtimeKey = localRuntimeApiKeys.get(providerId);
      if (runtimeKey) {
        return { type: "api_key", key: runtimeKey };
      }
      return backingCredentials ? backingCredentials.read(providerId, options) : undefined;
    },
    async list(options) {
      const baseEntries = backingCredentials ? await backingCredentials.list(options) : [];
      options?.signal?.throwIfAborted();
      const entries = new Map<string, CredentialInfo>(
        baseEntries.map((entry) => [entry.providerId, entry]),
      );
      for (const providerId of localRuntimeApiKeys.keys()) {
        entries.set(providerId, { providerId, type: "api_key" });
      }
      return [...entries.values()];
    },
    modify(providerId, fn, options) {
      if (!backingCredentials) {
        return Promise.reject(
          new ModelsError("auth", `Credential store is unavailable for ${providerId}`),
        );
      }
      const modification = backingCredentials.modify(providerId, fn, options);
      const pending = modification.then(
        () => undefined,
        () => undefined,
      );
      pendingCredentialModifications.add(pending);
      void pending.finally(() => pendingCredentialModifications.delete(pending));
      return modification;
    },
    async delete(providerId, options) {
      options?.signal?.throwIfAborted();
      if (backingCredentials) {
        await backingCredentials.delete(providerId, options);
      }
      localRuntimeApiKeys.delete(providerId);
    },
  };
  const localModels = createModels({ credentials: windowCredentials });

  const hasLocalProvider = (providerId: string): boolean => composedProviders.has(providerId);
  const isProviderHidden = (providerId: string): boolean =>
    unregisteredProviders.has(providerId) && !composedProviders.has(providerId);

  const overridesAuth = (providerId: string): boolean => {
    if (nativeProviders.has(providerId)) return true;
    const ext = extensionConfigs.get(providerId);
    return Boolean(ext && (ext.apiKey !== undefined || ext.oauth !== undefined));
  };

  const buildExtensionModels = (
    providerId: string,
    baseModels: readonly AnyModel[],
    ext: ProviderConfigInput,
  ): AnyModel[] => {
    if (!ext.models) {
      return ext.baseUrl
        ? baseModels.map((model) => ({ ...model, baseUrl: ext.baseUrl! }))
        : [...baseModels];
    }
    return ext.models.map((definition: ProviderModelConfig) => {
      const type = definition.type ?? "chat";
      const candidates = baseModels.filter((model) => isModelType(model, type));
      const defaults =
        candidates.find((model) => model.id === definition.id) ??
        (definition.api ? candidates.find((model) => model.api === definition.api) : undefined) ??
        (type === "chat" ? candidates.find((model) => model.api === "openai-completions") : undefined) ??
        candidates[0];
      const api = definition.api ?? (type === "chat" ? ext.api : undefined) ?? defaults?.api;
      if (!api) {
        throw new Error(
          `Provider ${providerId}, model ${definition.id}: no "api" specified. Set it at model level${type === "chat" ? " or provider level" : ""}.`,
        );
      }
      const baseUrl = definition.baseUrl ?? ext.baseUrl ?? defaults?.baseUrl;
      if (!baseUrl) {
        throw new Error(`Provider ${providerId}: "baseUrl" is required when defining custom models.`);
      }
      return { ...definition, api, provider: providerId, baseUrl, headers: undefined } as unknown as AnyModel;
    });
  };

  const composeExtensionProvider = (
    providerId: string,
    baseProvider: Provider | undefined,
    ext: ProviderConfigInput,
  ): Provider => {
    let refreshedModels: ProviderModelConfig[] | undefined;
    let oauthCredential: OAuthCredential | undefined;
    const currentExt = (): ProviderConfigInput =>
      refreshedModels ? { ...ext, models: refreshedModels } : ext;

    const getAllModels = (): AnyModel[] => {
      let models = buildExtensionModels(providerId, getAllProviderModels(baseProvider), currentExt());
      if (oauthCredential && ext.oauth?.modifyModels) {
        const chats = models.filter((m): m is Model<Api> => isModelType(m, "chat"));
        const others = models.filter((m) => !isModelType(m, "chat"));
        models = [...ext.oauth.modifyModels(chats, oauthCredential), ...others];
      }
      return models;
    };

    // Validate eagerly so a bad registration throws before committing.
    getAllModels();

    const inheritedApiKey = baseProvider?.auth.apiKey;
    const oauth = ext.oauth ? adaptOAuth(ext.oauth) : baseProvider?.auth.oauth;
    const rawKey = ext.apiKey;
    const rawHeaders = ext.headers;
    const authHeader = ext.authHeader ?? false;

    const apiKeyAuth =
      !inheritedApiKey && rawKey === undefined && oauth
        ? undefined
        : {
            name: inheritedApiKey?.name ?? "API key",
            login:
              inheritedApiKey?.login ??
              (async (interaction: Parameters<NonNullable<NonNullable<Provider["auth"]["apiKey"]>["login"]>>[0]) => ({
                type: "api_key" as const,
                key: await interaction.prompt({ type: "secret", message: "Enter API key" }),
              })),
            check: async (
              input: Parameters<NonNullable<NonNullable<Provider["auth"]["apiKey"]>["check"]>>[0],
            ): Promise<AuthCheck | undefined> => {
              if (input.credential) {
                if (inheritedApiKey?.check) return inheritedApiKey.check(input);
                if (input.credential.key) return { type: "api_key", source: "stored credential" };
                const resolved = await inheritedApiKey?.resolve(input);
                return resolved ? { type: "api_key", ...(resolved.source !== undefined ? { source: resolved.source } : {}) } : undefined;
              }
              if (rawKey !== undefined) {
                if (rawKey.startsWith("!")) return { type: "api_key", source: "configured API key" };
                for (const envName of getConfigEnvVarNames(rawKey)) {
                  if ((await input.ctx.env(envName)) === undefined) return undefined;
                }
                return { type: "api_key", source: "configured API key" };
              }
              if (inheritedApiKey?.check) return inheritedApiKey.check(input);
              const resolved = await inheritedApiKey?.resolve(input);
              return resolved ? { type: "api_key", ...(resolved.source !== undefined ? { source: resolved.source } : {}) } : undefined;
            },
            resolve: async (
              input: Parameters<NonNullable<Provider["auth"]["apiKey"]>["resolve"]>[0],
            ): Promise<AuthResult | undefined> => {
              let result: AuthResult | undefined;
              if (input.credential) {
                result = inheritedApiKey
                  ? await inheritedApiKey.resolve(input)
                  : input.credential.key
                    ? {
                        auth: { apiKey: input.credential.key },
                        ...(input.credential.env ? { env: input.credential.env } : {}),
                        source: "stored credential",
                      }
                    : undefined;
              } else if (rawKey !== undefined) {
                const envMap: Record<string, string> = {};
                for (const name of getConfigEnvVarNames(rawKey)) {
                  const val = await input.ctx.env(name);
                  if (val !== undefined) envMap[name] = val;
                }
                const key = resolveConfigValueOrThrow(rawKey, `API key for provider "${providerId}"`, envMap);
                result = inheritedApiKey
                  ? await inheritedApiKey.resolve({ ...input, credential: { type: "api_key", key } })
                  : { auth: { apiKey: key }, source: "configured API key" };
              } else {
                result = await inheritedApiKey?.resolve(input);
              }
              if (!result) return undefined;
              const envMap: Record<string, string> = {
                ...(input.credential?.env ?? {}),
                ...(result.env ?? {}),
              };
              if (rawHeaders) {
                for (const val of Object.values(rawHeaders)) {
                  for (const name of getConfigEnvVarNames(val)) {
                    if (envMap[name] === undefined) {
                      const envVal = await input.ctx.env(name);
                      if (envVal !== undefined) envMap[name] = envVal;
                    }
                  }
                }
              }
              const headers = resolveHeadersOrThrow(rawHeaders, `provider "${providerId}"`, envMap);
              return { ...result, auth: withConfiguredAuth(result.auth, headers, authHeader) };
            },
          };

    const oauthAuth = oauth
      ? {
          ...oauth,
          toAuth: async (credential: OAuthCredential) => {
            const auth = await oauth.toAuth(credential);
            const env =
              typeof credential.env === "object" && credential.env !== null
                ? (credential.env as Record<string, string>)
                : undefined;
            const headers = resolveHeadersOrThrow(rawHeaders, `provider "${providerId}"`, env);
            return withConfiguredAuth(auth, headers, authHeader);
          },
        }
      : undefined;

    if (!apiKeyAuth && !oauthAuth) {
      throw new Error(`Provider ${providerId}: no authentication method configured.`);
    }

    const supportsBaseApi = (model: Model<Api>): boolean =>
      baseProvider?.getModels().some((entry) => entry.api === model.api) ?? false;

    const streamWith = (
      model: Model<Api>,
      context: Parameters<Provider["stream"]>[1],
      options: Parameters<Provider["stream"]>[2],
      simple: boolean,
    ): AssistantMessageEventStream =>
      lazyStream(
        model,
        async () => {
          if (ext.streamSimple && model.api === ext.api) {
            return ext.streamSimple(model, context, options as Parameters<NonNullable<ProviderConfigInput["streamSimple"]>>[2]);
          }
          if (baseProvider && supportsBaseApi(model)) {
            return simple
              ? baseProvider.streamSimple(model, context, options as Parameters<Provider["streamSimple"]>[2])
              : baseProvider.stream(model, context, options);
          }
          const apiProvider = getApiProvider?.(model.api);
          if (!apiProvider) {
            throw new Error(`No API provider registered for api: ${model.api}`);
          }
          return simple
            ? apiProvider.streamSimple(model, context, options as never)
            : apiProvider.stream(model, context, options as never);
        },
        undefined,
        options?.signal,
      );

    const resolvedBaseUrl = ext.baseUrl ?? baseProvider?.baseUrl;
    const provider: Provider = {
      id: providerId,
      name: ext.name ?? baseProvider?.name ?? ext.oauth?.name ?? providerId,
      ...(resolvedBaseUrl !== undefined ? { baseUrl: resolvedBaseUrl } : {}),
      ...(baseProvider?.headers ? { headers: baseProvider.headers } : {}),
      auth: {
        ...(apiKeyAuth ? { apiKey: apiKeyAuth } : {}),
        ...(oauthAuth ? { oauth: oauthAuth } : {}),
      },
      getModels: () => getAllModels().filter((m): m is Model<Api> => isModelType(m, "chat")),
      getAllModels,
      ...(ext.refreshModels || ext.oauth?.modifyModels
        ? {}
        : baseProvider?.refreshModelsAuth
          ? { refreshModelsAuth: baseProvider.refreshModelsAuth }
          : {}),
      ...(baseProvider?.refreshModels || ext.refreshModels || ext.oauth?.modifyModels
        ? {
            refreshModels: async (context: RefreshModelsContext) => {
              await baseProvider?.refreshModels?.(context);
              const refreshed = ext.refreshModels ? await ext.refreshModels(context) : undefined;
              if (context.signal.aborted) return;
              const nextOAuth = context.credential?.type === "oauth" ? context.credential : undefined;
              await context.publish({
                update: () => {
                  if (refreshed) {
                    buildExtensionModels(providerId, getAllProviderModels(baseProvider), {
                      ...ext,
                      models: refreshed,
                    });
                    refreshedModels = refreshed;
                  }
                  oauthCredential = nextOAuth;
                },
              });
            },
          }
        : {}),
      ...(baseProvider?.filterModels ? { filterModels: baseProvider.filterModels } : {}),
      ...(baseProvider?.filterAllModels ? { filterAllModels: baseProvider.filterAllModels } : {}),
      stream: (model, context, options) => streamWith(model, context, options, false),
      streamSimple: (model, context, options) => streamWith(model, context, options, true),
    };

    if (baseProvider?.fetchDeferred) {
      provider.fetchDeferred = (model, handle, options) => baseProvider.fetchDeferred!(model, handle, options);
    }
    if (baseProvider?.cancelDeferred) {
      provider.cancelDeferred = (model, handle, options) => baseProvider.cancelDeferred!(model, handle, options);
    }
    if (baseProvider?.generateImages || Object.keys(ext.images ?? {}).length > 0) {
      provider.generateImages = (model, context, options) => {
        const impl = ext.images?.[model.api];
        if (impl) return impl.generateImages(model, context, options);
        if (baseProvider?.generateImages) return baseProvider.generateImages(model, context, options);
        throw new ModelsError("provider", `Provider ${providerId} has no image implementation for "${model.api}"`);
      };
    }
    if (baseProvider?.classify || Object.keys(ext.classifiers ?? {}).length > 0) {
      provider.classify = (model, context, options) => {
        const impl = ext.classifiers?.[model.api];
        if (impl) return impl.classify(model, context, options);
        if (baseProvider?.classify) return baseProvider.classify(model, context, options);
        throw new ModelsError("provider", `Provider ${providerId} has no classifier implementation for "${model.api}"`);
      };
    }

    return provider;
  };

  const recomposeProvider = (providerId: string): Provider | undefined => {
    const ext = extensionConfigs.get(providerId);
    const native = nativeProviders.get(providerId);
    const virtuals = [...(localVirtualModels.get(providerId)?.values() ?? [])].map((e) => e.model);

    if (!ext && !native && virtuals.length === 0) {
      composedProviders.delete(providerId);
      localModels.deleteProvider(providerId);
      compositionErrors.delete(providerId);
      return undefined;
    }

    const baseProvider = unregisteredProviders.has(providerId) ? undefined : base.getProvider(providerId);
    let provider: Provider | undefined;
    if (native) {
      provider = native;
      compositionErrors.delete(providerId);
    } else if (ext) {
      try {
        provider = composeExtensionProvider(providerId, baseProvider, ext);
        compositionErrors.delete(providerId);
      } catch (error) {
        compositionErrors.set(providerId, error instanceof Error ? error.message : String(error));
        provider = baseProvider;
      }
    } else {
      provider = baseProvider;
    }

    const withVirtuals = mergeVirtualModelsIntoProvider(providerId, provider, virtuals, isModelType);
    if (withVirtuals) {
      composedProviders.set(providerId, withVirtuals);
      localModels.setProvider(withVirtuals);
    } else {
      composedProviders.delete(providerId);
      localModels.deleteProvider(providerId);
    }
    return withVirtuals;
  };

  const markProvisionalLocalAuth = (providerId: string): void => {
    const provider = composedProviders.get(providerId);
    if (!provider) {
      localConfigured.delete(providerId);
      localAuth.delete(providerId);
      localStoredProviders.delete(providerId);
      return;
    }
    if (localRuntimeApiKeys.has(providerId)) {
      if (provider.auth.apiKey) {
        localConfigured.add(providerId);
        localAuth.set(providerId, { type: "api_key", source: "runtime" });
      } else {
        localConfigured.delete(providerId);
        localAuth.delete(providerId);
      }
      return;
    }
    const baseStatus = base.getProviderAuthStatus(providerId);
    const hasStored = localStoredProviders.has(providerId) || baseStatus.source === "stored";
    if (hasStored) {
      localStoredProviders.add(providerId);
      const provisionalType =
        provider.auth.oauth && (!provider.auth.apiKey || base.isUsingOAuth(providerId))
          ? "oauth"
          : "api_key";
      localConfigured.add(providerId);
      const existing = localAuth.get(providerId);
      const existingCompatible =
        existing &&
        ((existing.type === "oauth" && Boolean(provider.auth.oauth)) ||
          (existing.type === "api_key" && Boolean(provider.auth.apiKey)));
      if (!existingCompatible) {
        localAuth.set(providerId, { type: provisionalType, source: "configured provider" });
      }
      return;
    }
    const ext = extensionConfigs.get(providerId);
    if (ext?.apiKey !== undefined) {
      if (isConfigValueConfigured(ext.apiKey)) {
        localConfigured.add(providerId);
        localAuth.set(providerId, { type: "api_key", source: "configured provider" });
      } else {
        localConfigured.delete(providerId);
        localAuth.delete(providerId);
      }
      return;
    }
    if (localVirtualModels.has(providerId) && !ext && !nativeProviders.has(providerId) && !base.getProvider(providerId)) {
      localConfigured.add(providerId);
      localAuth.set(providerId, { type: "api_key", source: "virtual" });
      return;
    }
    if (!overridesAuth(providerId) && base.hasConfiguredAuth(providerId)) {
      localConfigured.add(providerId);
      if (base.isUsingOAuth(providerId) && !localAuth.get(providerId)) {
        localAuth.set(providerId, { type: "oauth", source: "OAuth" });
      }
      return;
    }
    localConfigured.delete(providerId);
    localAuth.delete(providerId);
  };

  const resolveLocalAuth = async (
    providerOrModel: string | AnyModel,
    overrides?: ModelRuntimeAuthOverrides,
  ): Promise<AuthResult | undefined> => {
    const providerId = typeof providerOrModel === "string" ? providerOrModel : providerOrModel.provider;
    const provider = composedProviders.get(providerId);
    if (!provider) return undefined;

    const localRes =
      typeof providerOrModel === "string"
        ? await localModels.getAuth(providerOrModel, overrides)
        : await localModels.getAuth(providerOrModel, overrides);
    if (localRes) return localRes;

    if (!backingCredentials && !overridesAuth(providerId)) {
      const ext = extensionConfigs.get(providerId);
      const baseRes =
        typeof providerOrModel === "string"
          ? await base.getAuth(providerOrModel, overrides)
          : await base.getAuth(providerOrModel, overrides);
      if (baseRes) {
        const headers = resolveHeadersOrThrow(ext?.headers, `provider "${providerId}"`, {
          ...(baseRes.env ?? {}),
          ...(overrides?.env ?? {}),
        });
        return {
          ...baseRes,
          auth: withConfiguredAuth(baseRes.auth, headers, ext?.authHeader ?? false),
        };
      }
    }

    return undefined;
  };

  const hasBaseRuntimeApiKey = (providerId: string): boolean => {
    if (!backingCredentials) return false;
    const fn = Reflect.get(backingCredentials as object, "hasRuntimeApiKey");
    return typeof fn === "function" && Boolean(fn.call(backingCredentials, providerId));
  };

  const checkLocalAuth = async (
    providerId: string,
    options?: AuthOperationOptions,
  ): Promise<AuthCheck | undefined> => {
    const provider = composedProviders.get(providerId);
    if (!provider) return undefined;

    let check = await localModels.checkAuth(providerId, options);
    if (!check && !backingCredentials && !overridesAuth(providerId)) {
      check = await base.checkAuth(providerId, options);
    }

    let hasStored = false;
    if (backingCredentials && !hasBaseRuntimeApiKey(providerId)) {
      try {
        hasStored = (await backingCredentials.read(providerId, options)) !== undefined;
      } catch (error) {
        if (options?.signal?.aborted) throw error;
        hasStored = localStoredProviders.has(providerId);
      }
    }

    if (composedProviders.get(providerId) !== provider) {
      return check;
    }

    if (hasStored) localStoredProviders.add(providerId);
    else localStoredProviders.delete(providerId);

    if (check) {
      localConfigured.add(providerId);
      localAuth.set(providerId, check);
    } else {
      localConfigured.delete(providerId);
      localAuth.delete(providerId);
    }
    return check;
  };

  const syncLocalProviderOnRegister = async (
    providerId: string,
    provider: Provider,
  ): Promise<void> => {
    if (provider.refreshModels) {
      await localModels.refresh({ allowNetwork: false, providers: [providerId] });
      if (composedProviders.get(providerId) !== provider) return;
    }
    await checkLocalAuth(providerId);
  };

  const getModelHeadersForExtension = (
    model: AnyModel,
    env?: Record<string, string>,
  ): Record<string, string> | undefined => {
    const ext = extensionConfigs.get(model.provider);
    if (!ext?.models) return undefined;
    const def = ext.models.find(
      (entry) => (entry.type ?? "chat") === ((model as { type?: string }).type ?? "chat") && entry.id === model.id,
    );
    return resolveHeadersOrThrow(def?.headers, `model "${model.provider}/${model.id}"`, env);
  };

  const getProviders = (): readonly Provider[] => {
    const seen = new Set<string>();
    const out: Provider[] = [];
    for (const provider of base.getProviders()) {
      if (isProviderHidden(provider.id)) continue;
      seen.add(provider.id);
      out.push(composedProviders.get(provider.id) ?? provider);
    }
    for (const [providerId, provider] of composedProviders) {
      if (!seen.has(providerId)) out.push(provider);
    }
    return out;
  };

  const getProvider = (providerId: string): Provider | undefined => {
    const local = composedProviders.get(providerId);
    if (local) return local;
    if (isProviderHidden(providerId)) return undefined;
    return base.getProvider(providerId);
  };

  const filterUnregisteredVirtual = (models: readonly AnyModel[]): AnyModel[] =>
    unregisteredVirtualModels.size === 0
      ? [...models]
      : models.filter((m) => !(isVirtualModel(m) && unregisteredVirtualModels.has(`${m.provider}\0${m.id}`)));

  const getAllModels = (providerId?: string): readonly AnyModel[] => {
    if (providerId !== undefined) {
      const provider = getProvider(providerId);
      return filterUnregisteredVirtual(getAllProviderModels(provider));
    }
    const out: AnyModel[] = [];
    for (const provider of getProviders()) {
      out.push(...filterUnregisteredVirtual(getAllProviderModels(provider)));
    }
    return out;
  };

  const getModels = (providerId?: string): readonly Model<Api>[] =>
    getAllModels(providerId).filter((m): m is Model<Api> => isModelType(m, "chat"));

  const getModel = (providerId: string, modelId: string): Model<Api> | undefined =>
    getModels(providerId).find((m) => m.id === modelId);

  const getModelsOfType = <TType extends ModelType>(
    type: TType,
    providerId?: string,
  ): readonly ModelTypeMap[TType][] =>
    getAllModels(providerId).filter((m): m is ModelTypeMap[TType] => isModelType(m, type));

  const getModelOfType = <TType extends ModelType>(
    type: TType,
    providerId: string,
    modelId: string,
  ): ModelTypeMap[TType] | undefined => getModelsOfType(type, providerId).find((m) => m.id === modelId);

  const getPhysicalModel = (providerId: string, modelId: string): Model<Api> | undefined => {
    const model = getModel(providerId, modelId);
    return model && !isVirtualModel(model) ? model : undefined;
  };

  const hasConfiguredAuth = (providerId: string): boolean => {
    if (isProviderHidden(providerId)) return false;
    if (hasLocalProvider(providerId)) {
      return localConfigured.has(providerId) || (!overridesAuth(providerId) && base.hasConfiguredAuth(providerId));
    }
    return base.hasConfiguredAuth(providerId);
  };

  const getAuth = async (
    providerOrModel: string | AnyModel,
    overrides?: ModelRuntimeAuthOverrides,
  ): Promise<AuthResult | undefined> => {
    const providerId = typeof providerOrModel === "string" ? providerOrModel : providerOrModel.provider;
    if (isProviderHidden(providerId)) return undefined;
    if (!hasLocalProvider(providerId)) {
      return typeof providerOrModel === "string"
        ? base.getAuth(providerOrModel, overrides)
        : base.getAuth(providerOrModel, overrides);
    }
    const resolution = await resolveLocalAuth(providerOrModel, overrides);
    if (!resolution) return undefined;
    if (typeof providerOrModel === "string") return resolution;
    const modelHeaders = getModelHeadersForExtension(providerOrModel, {
      ...(resolution.env ?? {}),
      ...(overrides?.env ?? {}),
    });
    if (!modelHeaders) return resolution;
    const mergedHeaders = mergeHeaders(resolution.auth.headers, modelHeaders);
    return {
      ...resolution,
      auth: {
        ...resolution.auth,
        ...(mergedHeaders !== undefined ? { headers: mergedHeaders } : {}),
      },
    };
  };

  const prepareLocalRequest = async <T extends AnyModel>(
    model: T,
    options?: {
      apiKey?: string;
      env?: Record<string, string>;
      headers?: ProviderHeaders;
      signal?: AbortSignal;
      transformHeaders?: (headers: ProviderHeaders) => Promise<ProviderHeaders> | ProviderHeaders;
      [key: string]: unknown;
    },
  ): Promise<{ provider: Provider; model: T; options: Record<string, unknown> }> => {
    const provider = composedProviders.get(model.provider);
    if (!provider) throw new ModelsError("provider", `Unknown provider: ${model.provider}`);
    const resolution = await getAuth(model, {
      ...(options?.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      ...(options?.env !== undefined ? { env: options.env } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (!resolution) throw new ModelsError("auth", `Provider is not configured: ${model.provider}`);
    const { transformHeaders, ...rawOptions } = options ?? {};
    const requestModel = resolution.auth.baseUrl ? ({ ...model, baseUrl: resolution.auth.baseUrl } as T) : model;
    let headers = mergeHeaders(resolution.auth.headers, rawOptions.headers);
    if (transformHeaders) headers = await transformHeaders(headers ?? {});
    const env =
      resolution.env || rawOptions.env ? { ...(resolution.env ?? {}), ...(rawOptions.env ?? {}) } : undefined;
    return {
      provider,
      model: requestModel,
      options: {
        ...rawOptions,
        apiKey: rawOptions.apiKey ?? resolution.auth.apiKey,
        ...(headers ? { headers } : {}),
        ...(env ? { env } : {}),
      },
    };
  };

  const resolveModel = async (
    model: Model<Api>,
    messages: readonly Message[],
    options: {
      reason: ModelRouteReason;
      thinkingLevel: ModelThinkingLevel;
      signal?: AbortSignal;
      failed?: AssistantMessage;
      state?: unknown;
    },
  ): Promise<ModelRoute> => {
    const localVirtual = localVirtualModels.get(model.provider)?.get(model.id);
    if (!localVirtual) {
      if (unregisteredVirtualModels.has(`${model.provider}\0${model.id}`)) {
        throw new Error(`Virtual model ${model.provider}/${model.id} is not registered.`);
      }
      return base.resolveModel(model, messages, options);
    }
    const name = `Virtual model ${model.provider}/${model.id}`;
    const { failed, ...request } = options;
    const latest = findLatestResponse(messages);
    const previousModel = latest && getPhysicalModel(latest.provider, latest.model);
    const failedModel = failed && getPhysicalModel(failed.provider, failed.model);
    const route = await localVirtual.route({
      ...request,
      model,
      ...(previousModel
        ? {
            previous: {
              model: previousModel,
              ...(latest?.thinkingLevel !== undefined ? { thinkingLevel: latest.thinkingLevel } : {}),
            },
          }
        : {}),
      ...(failedModel && failed
        ? {
            failed: {
              model: failedModel,
              ...(failed.thinkingLevel !== undefined ? { thinkingLevel: failed.thinkingLevel } : {}),
              message: failed,
            },
          }
        : {}),
      messages,
    });
    const target = getPhysicalModel(route.model.provider, route.model.id);
    const routed = `${name} routed to ${route.model.provider}/${route.model.id}`;
    if (!target) throw new Error(`${routed}, which is not a physical model.`);
    if (!hasConfiguredAuth(target.provider)) throw new Error(`${routed}, which has no credentials.`);
    return {
      model: target,
      thinkingLevel: clampThinkingLevel(target, route.thinkingLevel),
      ...(route.state !== undefined ? { state: route.state } : {}),
    };
  };

  const stream = <TApi extends Api>(
    model: Model<TApi>,
    context: Context,
    options?: ModelsApiStreamOptions<TApi>,
  ): AssistantMessageEventStream => {
    if (isProviderHidden(model.provider)) {
      return lazyStream(
        model,
        async () => {
          throw new ModelsError("provider", `Unknown provider: ${model.provider}`);
        },
        undefined,
        options?.signal,
      );
    }
    if (!hasLocalProvider(model.provider)) {
      return base.stream(model, context, options);
    }
    const transcript = normalizeContext(context);
    return lazyStream(
      model,
      async () => {
        const prepared = await prepareLocalRequest(model, options as Record<string, unknown> | undefined);
        return prepared.provider.stream(prepared.model, transcript, prepared.options as never);
      },
      undefined,
      options?.signal,
    );
  };

  const streamSimple = (
    model: Model<Api>,
    context: Context,
    options?: ModelsSimpleStreamOptions,
  ): AssistantMessageEventStream => {
    if (isVirtualModel(model) && localVirtualModels.get(model.provider)?.has(model.id)) {
      const transcript = normalizeContext(context);
      return lazyStream(
        model,
        async () => {
          const route = await resolveModel(model, transcript.messages, {
            reason: "direct",
            thinkingLevel: options?.reasoning ?? "off",
            ...(options?.signal ? { signal: options.signal } : {}),
          });
          const limit = route.model.maxTokens;
          const maxTokens =
            options?.maxTokens && limit > 0 ? Math.min(options.maxTokens, limit) : options?.maxTokens;
          const reasoning = route.thinkingLevel === "off" ? undefined : route.thinkingLevel;
          const { apiKey, headers, env, ...rest } = options ?? {};
          const nextOptions: ModelsSimpleStreamOptions = {
            ...rest,
            ...(route.model.provider === model.provider && apiKey !== undefined ? { apiKey } : {}),
            ...(route.model.provider === model.provider && headers !== undefined ? { headers } : {}),
            ...(route.model.provider === model.provider && env !== undefined ? { env } : {}),
            ...(maxTokens !== undefined ? { maxTokens } : {}),
            ...(reasoning !== undefined ? { reasoning } : {}),
          };
          return streamSimple(route.model, context, nextOptions);
        },
        undefined,
        options?.signal,
      );
    }
    if (isProviderHidden(model.provider)) {
      return lazyStream(
        model,
        async () => {
          throw new ModelsError("provider", `Unknown provider: ${model.provider}`);
        },
        undefined,
        options?.signal,
      );
    }
    if (!hasLocalProvider(model.provider)) {
      return base.streamSimple(model, context, options);
    }
    const transcript = normalizeContext(context);
    return lazyStream(
      model,
      async () => {
        const prepared = await prepareLocalRequest(model, options as Record<string, unknown> | undefined);
        return prepared.provider.streamSimple(prepared.model, transcript, prepared.options as never);
      },
      undefined,
      options?.signal,
    );
  };

  const overrides: Partial<Record<keyof ModelRuntime, unknown>> = {
    getProviders,
    getProvider,
    getModels,
    getModel,
    getModelsOfType,
    getModelOfType,
    getAllModels,
    getPhysicalModel,
    hasConfiguredAuth,
    getAuth,
    resolveModel,
    stream,
    complete: <TApi extends Api>(model: Model<TApi>, context: Context, options?: ModelsApiStreamOptions<TApi>): Promise<AssistantMessage> =>
      stream(model, context, options).result(),
    streamSimple,
    completeSimple: (model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): Promise<AssistantMessage> =>
      streamSimple(model, context, options).result(),
    streamDeferred: (model: Model<Api>, handle: DeferredHandle, options?: ModelsDeferredFetchOptions): AssistantMessageEventStream => {
      if (!hasLocalProvider(model.provider) && !isProviderHidden(model.provider)) {
        return base.streamDeferred(model, handle, options);
      }
      return lazyStream(
        model,
        async () => {
          const prepared = await prepareLocalRequest(model, options as Record<string, unknown> | undefined);
          if (!prepared.provider.fetchDeferred) {
            throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
          }
          return prepared.provider.fetchDeferred(prepared.model, handle, prepared.options as never);
        },
        undefined,
        options?.signal,
      );
    },
    fetchDeferred: async (model: Model<Api>, handle: DeferredHandle, options?: ModelsDeferredFetchOptions): Promise<AssistantMessage> => {
      if (!hasLocalProvider(model.provider) && !isProviderHidden(model.provider)) {
        return base.fetchDeferred(model, handle, options);
      }
      return (overrides.streamDeferred as ModelRuntime["streamDeferred"])(model, handle, options).result();
    },
    cancelDeferred: async (model: Model<Api>, handle: DeferredHandle, options?: ModelsDeferredCancelOptions): Promise<void> => {
      if (!hasLocalProvider(model.provider) && !isProviderHidden(model.provider)) {
        return base.cancelDeferred(model, handle, options);
      }
      const prepared = await prepareLocalRequest(model, options as Record<string, unknown> | undefined);
      if (!prepared.provider.cancelDeferred) {
        throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
      }
      await prepared.provider.cancelDeferred(prepared.model, handle, prepared.options as never);
    },
    generateImages: async (model: ImageModel<ImageApi>, context: ImagesContext, options?: ModelsImagesOptions): Promise<AssistantImages> => {
      if (!hasLocalProvider(model.provider) && !isProviderHidden(model.provider)) {
        return base.generateImages(model, context, options);
      }
      const prepared = await prepareLocalRequest(model, options as Record<string, unknown> | undefined);
      if (!prepared.provider.generateImages) {
        throw new ModelsError("provider", `Provider ${model.provider} does not support image generation`);
      }
      return prepared.provider.generateImages(prepared.model, context, prepared.options as never);
    },
    classify: async (model: ClassifierModel<ClassifierApi>, context: ClassifierContext, options?: ModelsClassifierOptions): Promise<ClassifierResult> => {
      if (!hasLocalProvider(model.provider) && !isProviderHidden(model.provider)) {
        return base.classify(model, context, options);
      }
      const prepared = await prepareLocalRequest(model, options as Record<string, unknown> | undefined);
      if (!prepared.provider.classify) {
        throw new ModelsError("provider", `Provider ${model.provider} does not support classification`);
      }
      return prepared.provider.classify(prepared.model, context, prepared.options as never);
    },
    checkAuth: async (providerId: string, options?: AuthOperationOptions): Promise<AuthCheck | undefined> => {
      if (isProviderHidden(providerId)) return undefined;
      if (hasLocalProvider(providerId)) return checkLocalAuth(providerId, options);
      return base.checkAuth(providerId, options);
    },
    getAvailableSnapshot: (): readonly Model<Api>[] => {
      const baseAvailable = base
        .getAvailableSnapshot()
        .filter((m) => !hasLocalProvider(m.provider) && !isProviderHidden(m.provider));
      const localAvailable: Model<Api>[] = [];
      for (const providerId of composedProviders.keys()) {
        if (hasConfiguredAuth(providerId)) {
          localAvailable.push(...getModels(providerId));
        }
      }
      return filterUnregisteredVirtual([...baseAvailable, ...localAvailable]) as Model<Api>[];
    },
    getAvailable: async (providerId?: string, options?: AuthOperationOptions): Promise<readonly Model<Api>[]> => {
      const resolveLocalAvailable = async (id: string): Promise<readonly Model<Api>[]> => {
        const check = await checkLocalAuth(id, options);
        if (!check) return [];
        if (backingCredentials || overridesAuth(id)) {
          return filterUnregisteredVirtual(await localModels.getAvailable(id, options)) as Model<Api>[];
        }
        const localAvail = await localModels.getAvailable(id, options);
        return filterUnregisteredVirtual(localAvail.length > 0 ? localAvail : getModels(id)) as Model<Api>[];
      };
      if (providerId !== undefined) {
        if (isProviderHidden(providerId)) return [];
        if (hasLocalProvider(providerId)) {
          return resolveLocalAvailable(providerId);
        }
        return filterUnregisteredVirtual(await base.getAvailable(providerId, options)) as Model<Api>[];
      }
      const localIds = [...composedProviders.keys()];
      const [baseAvailable, localLists] = await Promise.all([
        base.getAvailable(undefined, options),
        Promise.all(localIds.map((id) => resolveLocalAvailable(id))),
      ]);
      const merged = baseAvailable.filter((m) => !hasLocalProvider(m.provider) && !isProviderHidden(m.provider));
      for (const list of localLists) merged.push(...list);
      return filterUnregisteredVirtual(merged) as Model<Api>[];
    },
    getAllAvailable: async (providerId?: string, options?: AuthOperationOptions): Promise<readonly AnyModel[]> => {
      const resolveLocalAllAvailable = async (id: string): Promise<readonly AnyModel[]> => {
        const check = await checkLocalAuth(id, options);
        if (!check) return [];
        if (backingCredentials || overridesAuth(id)) {
          return filterUnregisteredVirtual(await localModels.getAllAvailable(id, options));
        }
        const localAvail = await localModels.getAllAvailable(id, options);
        return filterUnregisteredVirtual(localAvail.length > 0 ? localAvail : getAllModels(id));
      };
      if (providerId !== undefined) {
        if (isProviderHidden(providerId)) return [];
        if (hasLocalProvider(providerId)) {
          return resolveLocalAllAvailable(providerId);
        }
        return filterUnregisteredVirtual(await base.getAllAvailable(providerId, options));
      }
      const localIds = [...composedProviders.keys()];
      const [baseAvailable, localLists] = await Promise.all([
        base.getAllAvailable(undefined, options),
        Promise.all(localIds.map((id) => resolveLocalAllAvailable(id))),
      ]);
      const merged = baseAvailable.filter((m) => !hasLocalProvider(m.provider) && !isProviderHidden(m.provider));
      for (const list of localLists) merged.push(...list);
      return filterUnregisteredVirtual(merged);
    },
    getAvailableOfType: async <TType extends ModelType>(
      type: TType,
      providerId?: string,
      options?: AuthOperationOptions,
    ): Promise<readonly ModelTypeMap[TType][]> => {
      const all = await (overrides.getAllAvailable as ModelRuntime["getAllAvailable"])(providerId, options);
      return all.filter((m): m is ModelTypeMap[TType] => isModelType(m, type));
    },
    getError: (): string | undefined => {
      const errors: string[] = [];
      const baseErr = base.getError();
      if (baseErr) errors.push(baseErr);
      for (const [providerId, err] of compositionErrors) {
        errors.push(`Provider "${providerId}": ${err}`);
      }
      return errors.length > 0 ? errors.join("\n\n") : undefined;
    },
    getRegisteredProviderConfig: (providerId: string): ProviderConfigInput | undefined => {
      if (extensionConfigs.has(providerId)) return extensionConfigs.get(providerId);
      if (nativeProviders.has(providerId) || unregisteredProviders.has(providerId)) return undefined;
      return base.getRegisteredProviderConfig(providerId);
    },
    getRegisteredProviderIds: (): readonly string[] => {
      const ids = new Set<string>();
      for (const id of base.getRegisteredProviderIds()) {
        if (!unregisteredProviders.has(id)) ids.add(id);
      }
      for (const id of extensionConfigs.keys()) ids.add(id);
      for (const id of nativeProviders.keys()) ids.add(id);
      return [...ids];
    },
    getRegisteredNativeProvider: (providerId: string): Provider | undefined => {
      if (nativeProviders.has(providerId)) return nativeProviders.get(providerId);
      if (extensionConfigs.has(providerId) || unregisteredProviders.has(providerId)) return undefined;
      return base.getRegisteredNativeProvider(providerId);
    },
    getCompatibilityRequestConfig: (model: Model<Api>): CompatibilityRequestConfig => {
      const ext = extensionConfigs.get(model.provider);
      if (!ext) return base.getCompatibilityRequestConfig(model);
      const baseCompat = base.getCompatibilityRequestConfig(model);
      const headers = mergeHeaders(
        baseCompat.headers,
        mergeHeaders(
          resolveHeadersOrThrow(ext.headers, `provider "${model.provider}"`),
          getModelHeadersForExtension(model),
        ),
      );
      return {
        ...(headers ? { headers } : {}),
        authHeader: ext.authHeader ?? baseCompat.authHeader,
      };
    },
    isUsingOAuth: (providerId: string): boolean => {
      if (isProviderHidden(providerId)) return false;
      if (hasLocalProvider(providerId)) {
        return localAuth.get(providerId)?.type === "oauth" || (!overridesAuth(providerId) && base.isUsingOAuth(providerId));
      }
      return base.isUsingOAuth(providerId);
    },
    isUsingSubscription: (providerId: string): boolean => {
      if (isProviderHidden(providerId)) return false;
      if (hasLocalProvider(providerId)) {
        const provider = composedProviders.get(providerId);
        return (overrides.isUsingOAuth as ModelRuntime["isUsingOAuth"])(providerId) && provider?.auth.oauth?.isSubscription === true;
      }
      return base.isUsingSubscription(providerId);
    },
    getProviderAuthStatus: (providerId: string): AuthStatus => {
      if (isProviderHidden(providerId)) return { configured: false };
      if (!hasLocalProvider(providerId)) return base.getProviderAuthStatus(providerId);
      if (localRuntimeApiKeys.has(providerId) || hasBaseRuntimeApiKey(providerId)) {
        return { configured: true, source: "runtime" };
      }
      if (localStoredProviders.has(providerId)) {
        return { configured: localConfigured.has(providerId), source: "stored" };
      }
      const ext = extensionConfigs.get(providerId);
      if (ext?.apiKey !== undefined) {
        if (ext.apiKey.startsWith("!")) return { configured: true, source: "models_json_command" };
        const names = getConfigEnvVarNames(ext.apiKey);
        if (names.length > 0) {
          return isConfigValueConfigured(ext.apiKey)
            ? { configured: true, source: "environment", label: names.join(", ") }
            : { configured: false };
        }
        return { configured: true, source: "fallback" };
      }
      if (!overridesAuth(providerId)) return base.getProviderAuthStatus(providerId);
      const check = localAuth.get(providerId);
      return check
        ? { configured: true, source: "environment", ...(check.source !== undefined ? { label: check.source } : {}) }
        : { configured: false };
    },
    setRuntimeApiKey: async (providerId: string, apiKey: string, options?: AuthOperationOptions): Promise<void> => {
      if (hasLocalProvider(providerId)) {
        localRuntimeApiKeys.set(providerId, apiKey);
        await checkLocalAuth(providerId, options);
        return;
      }
      return base.setRuntimeApiKey(providerId, apiKey, options);
    },
    removeRuntimeApiKey: async (providerId: string, options?: AuthOperationOptions): Promise<void> => {
      if (hasLocalProvider(providerId)) {
        localRuntimeApiKeys.delete(providerId);
        await checkLocalAuth(providerId, options);
        return;
      }
      return base.removeRuntimeApiKey(providerId, options);
    },
    listCredentials: (options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> =>
      windowCredentials.list(options),
    settleCredentialWrites: async (): Promise<void> => {
      await Promise.all([...pendingCredentialModifications, base.settleCredentialWrites()]);
    },
    login: async (
      providerId: string,
      type: AuthType,
      interaction: AuthInteraction,
      options?: LoginOptions,
    ): Promise<Credential> => {
      if (isProviderHidden(providerId)) {
        throw new ModelsError("provider", `Unknown provider: ${providerId}`);
      }
      if (!hasLocalProvider(providerId)) {
        return base.login(providerId, type, interaction, options);
      }
      const credential = await localModels.login(providerId, type, interaction, options);
      recomposeProvider(providerId);
      await localModels.refresh({
        allowNetwork: false,
        providers: [providerId],
        ...(interaction.signal ? { signal: interaction.signal } : {}),
      });
      await checkLocalAuth(providerId, interaction.signal ? { signal: interaction.signal } : undefined);
      await base
        .refresh({
          allowNetwork: false,
          providers: [providerId],
          ...(interaction.signal ? { signal: interaction.signal } : {}),
        })
        .catch(() => undefined);
      return credential;
    },
    logout: async (providerId: string, options?: AuthOperationOptions): Promise<void> => {
      if (!hasLocalProvider(providerId)) {
        return base.logout(providerId, options);
      }
      localRuntimeApiKeys.delete(providerId);
      await localModels.logout(providerId, options);
      localStoredProviders.delete(providerId);
      recomposeProvider(providerId);
      await localModels.refresh({
        allowNetwork: false,
        providers: [providerId],
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      await checkLocalAuth(providerId, options);
      await base
        .refresh({
          allowNetwork: false,
          providers: [providerId],
          ...(options?.signal ? { signal: options.signal } : {}),
        })
        .catch(() => undefined);
    },
    refresh: async (options: ModelsRefreshOptions = {}): Promise<ModelsRefreshResult> => {
      const errors = new Map<string, Error>();
      let aborted = options.signal?.aborted ?? false;
      const localTargets = options.providers
        ? options.providers.filter((id) => hasLocalProvider(id))
        : [...composedProviders.keys()];
      const baseTargets = options.providers
        ? options.providers.filter((id) => !hasLocalProvider(id) && !isProviderHidden(id))
        : undefined;

      if (baseTargets === undefined || baseTargets.length > 0) {
        const baseResult = await base.refresh(
          baseTargets ? { ...options, providers: baseTargets } : options,
        );
        aborted = aborted || baseResult.aborted;
        for (const [id, err] of baseResult.errors) {
          if (!hasLocalProvider(id) && !isProviderHidden(id)) errors.set(id, err);
        }
      }

      for (const providerId of localTargets) {
        recomposeProvider(providerId);
      }
      if (localTargets.length > 0) {
        const localRefresh = await localModels.refresh({
          ...options,
          providers: localTargets,
        });
        aborted = aborted || localRefresh.aborted;
        for (const [id, err] of localRefresh.errors) {
          errors.set(id, err);
        }
      }
      await Promise.all(
        localTargets.map(async (providerId) => {
          try {
            await checkLocalAuth(providerId, options.signal ? { signal: options.signal } : undefined);
          } catch (error) {
            if (!options.signal?.aborted) {
              errors.set(providerId, error instanceof Error ? error : new Error(String(error)));
            }
          }
        }),
      );

      return { aborted: aborted || (options.signal?.aborted ?? false), errors };
    },
    registerProvider: (providerId: string, config: ProviderConfigInput): void => {
      if (config.streamSimple && !config.api) {
        throw new Error(`Provider ${providerId}: "api" is required when registering streamSimple.`);
      }
      const previous = extensionConfigs.get(providerId);
      const effective: ProviderConfigInput = { ...previous };
      for (const [key, value] of Object.entries(config)) {
        if (value !== undefined) {
          (effective as Record<string, unknown>)[key] = value;
        }
      }
      const baseProvider = unregisteredProviders.has(providerId) ? undefined : base.getProvider(providerId);
      // Validate composition before mutating window state.
      const composed = composeExtensionProvider(providerId, baseProvider, effective);
      nativeProviders.delete(providerId);
      unregisteredProviders.delete(providerId);
      extensionConfigs.set(providerId, effective);
      const virtuals = [...(localVirtualModels.get(providerId)?.values() ?? [])].map((e) => e.model);
      const finalProvider = mergeVirtualModelsIntoProvider(providerId, composed, virtuals, isModelType)!;
      composedProviders.set(providerId, finalProvider);
      localModels.setProvider(finalProvider);
      compositionErrors.delete(providerId);
      markProvisionalLocalAuth(providerId);
      void syncLocalProviderOnRegister(providerId, finalProvider).catch(() => undefined);
    },
    registerNativeProvider: (provider: Provider): void => {
      if (!provider.id.trim()) {
        throw new Error("Provider id must not be empty.");
      }
      extensionConfigs.delete(provider.id);
      unregisteredProviders.delete(provider.id);
      nativeProviders.set(provider.id, provider);
      const finalProvider = recomposeProvider(provider.id);
      markProvisionalLocalAuth(provider.id);
      if (finalProvider) {
        void syncLocalProviderOnRegister(provider.id, finalProvider).catch(() => undefined);
      }
    },
    unregisterProvider: (providerId: string): void => {
      const wasBaseExtension = base.getRegisteredProviderIds().includes(providerId);
      extensionConfigs.delete(providerId);
      nativeProviders.delete(providerId);
      localRuntimeApiKeys.delete(providerId);
      localConfigured.delete(providerId);
      localStoredProviders.delete(providerId);
      localAuth.delete(providerId);
      compositionErrors.delete(providerId);
      if (wasBaseExtension) {
        unregisteredProviders.add(providerId);
      } else {
        unregisteredProviders.delete(providerId);
      }
      if (recomposeProvider(providerId)) {
        markProvisionalLocalAuth(providerId);
      }
    },
    registerVirtualModel: (definition: VirtualModelDefinition): void => {
      const { provider: providerId, id } = definition;
      if (!providerId.trim() || !id.trim()) {
        throw new Error("Virtual model provider and id must not be empty.");
      }
      const existing = getModel(providerId, id);
      if (existing && !isVirtualModel(existing)) {
        throw new Error(`Virtual model ${providerId}/${id} conflicts with a physical model.`);
      }
      unregisteredVirtualModels.delete(`${providerId}\0${id}`);
      const bucket = localVirtualModels.get(providerId) ?? new Map();
      bucket.set(id, {
        model: createVirtualModelEntry(definition),
        route: (request: ModelRouteRequest) => definition.route(request),
      });
      localVirtualModels.set(providerId, bucket);
      recomposeProvider(providerId);
      markProvisionalLocalAuth(providerId);
    },
    unregisterVirtualModel: (providerId: string, id: string): void => {
      const bucket = localVirtualModels.get(providerId);
      const removedLocal = bucket?.delete(id) ?? false;
      if (bucket && bucket.size === 0) localVirtualModels.delete(providerId);
      const baseExisting = base.getModel(providerId, id);
      if (!removedLocal && baseExisting && isVirtualModel(baseExisting)) {
        unregisteredVirtualModels.add(`${providerId}\0${id}`);
      }
      if (recomposeProvider(providerId)) {
        markProvisionalLocalAuth(providerId);
      }
    },
  };

  return new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && Object.hasOwn(overrides, prop)) {
        return overrides[prop as keyof ModelRuntime];
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
