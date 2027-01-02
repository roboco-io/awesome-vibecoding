import { getModel } from "@earendil-works/pi-ai/compat";

export const DEEPSEEK_DEFAULT_MODEL = "deepseek-v4-flash";

const CLAUDE = { model: "claude-opus-5-6", maxTokens: 16384, effort: "medium", baseUrl: "https://api.anthropic.com" };
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const FEDERATION = {
  federationRuleId: "ANTHROPIC_FEDERATION_RULE_ID", organizationId: "ANTHROPIC_ORGANIZATION_ID",
  serviceAccountId: "ANTHROPIC_SERVICE_ACCOUNT_ID", workspaceId: "ANTHROPIC_WORKSPACE_ID",
};
const WIF_NAMES = [...Object.values(FEDERATION), "ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"];

const PROVIDERS = {
  deepseek: { catalog: "deepseek", template: "deepseek-flash", model: DEEPSEEK_DEFAULT_MODEL, key: "DEEPSEEK_API_KEY", baseUrl: "https://api.deepseek.com" },
  kimi: { catalog: "moonshotai", model: "kimi-k3", key: "KIMI_API_KEY", baseUrl: "https://api.moonshot.ai/v1" },
  qwen: { catalog: "qwen-token-plan", model: "qwen3.8-max", key: "DASHSCOPE_API_KEY", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1" },
};

export function providerName(env) {
  const name = env.AI_PROVIDER || "claude";
  return name === "claude" || Object.hasOwn(PROVIDERS, name) ? name : "unknown";
}

export function defaultMaxTokens(env) {
  return providerName(env) === "claude" ? CLAUDE.maxTokens : 8192;
}

export function fallbackEnvironment(env) {
  const provider = env.AI_FALLBACK_PROVIDER;
  if (!provider || provider === providerName(env)) return;
  let names;
  if (provider === "claude") names = WIF_NAMES;
  else if (Object.hasOwn(PROVIDERS, provider)) names = [PROVIDERS[provider].key];
  else return;
  if (names.some(name => !env[name]?.trim())) return;
  // Whitelist only the fallback credentials, research access and numeric budgets.
  return {
    AI_PROVIDER: provider, ...Object.fromEntries(names.map(name => [name, env[name]])),
    ...(provider === "claude" ? { AI_EFFORT: env.AI_EFFORT } : {}), EXA_API_KEY: env.EXA_API_KEY,
    // The Claude engine appends its usage table here.
    ...(provider === "claude" && env.GITHUB_STEP_SUMMARY ? { GITHUB_STEP_SUMMARY: env.GITHUB_STEP_SUMMARY } : {}),
    AI_MAX_TURNS: env.AI_MAX_TURNS, AI_MAX_TOKENS: env.AI_MAX_TOKENS,
    AI_TIMEOUT_SECONDS: env.AI_TIMEOUT_SECONDS,
  };
}

function positiveInteger(env, name, fallback, max) {
  const value = Number(env[name] || fallback);
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} must be an integer from 1 to ${max}`);
  return value;
}

function modelId(env, fallback) {
  const id = env.AI_MODEL || fallback;
  if (!/^[a-zA-Z0-9._:/-]+$/.test(id)) throw new Error("Invalid AI_MODEL");
  return id;
}

function budgets(env) {
  return {
    maxTurns: positiveInteger(env, "AI_MAX_TURNS", 30, 100),
    timeoutMs: positiveInteger(env, "AI_TIMEOUT_SECONDS", 600, 1800) * 1000,
  };
}

const maxTokens = env => positiveInteger(env, "AI_MAX_TOKENS", defaultMaxTokens(env), 32768);

function claudeConfig(env) {
  // No base URL override: the identity token must only reach Anthropic.
  if (env.AI_BASE_URL) throw new Error("AI_BASE_URL is not supported with provider claude");
  for (const name of WIF_NAMES) if (!env[name]?.trim()) throw new Error(`Missing ${name}`);
  const effort = env.AI_EFFORT || CLAUDE.effort;
  if (!EFFORTS.includes(effort)) throw new Error(`AI_EFFORT must be one of ${EFFORTS.join(", ")}`);
  return {
    provider: "claude", ...budgets(env), effort, baseUrl: CLAUDE.baseUrl,
    model: { id: modelId(env, CLAUDE.model), maxTokens: maxTokens(env) },
    federation: Object.fromEntries(Object.entries(FEDERATION).map(([field, name]) => [field, env[name].trim()])),
  };
}

export function resolveConfig(env = process.env) {
  const provider = env.AI_PROVIDER || "claude";
  if (provider === "claude") return claudeConfig(env);
  const preset = PROVIDERS[provider];
  if (!preset) throw new Error("AI_PROVIDER must be claude, deepseek, kimi, or qwen");
  if (!env[preset.key]?.trim()) throw new Error(`Missing ${preset.key}`);
  // Pi 1.x renamed the Flash catalog entry. Keep the configured API model ID.
  const template = getModel(preset.catalog, preset.template ?? preset.model);
  if (!template) throw new Error(`Pi catalog is missing ${preset.model}`);
  const baseUrl = env.AI_BASE_URL || preset.baseUrl;
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("AI_BASE_URL must be an HTTPS API base URL without credentials, query, or fragment");
  }
  const id = modelId(env, preset.model);
  return {
    provider, apiKey: env[preset.key],
    ...budgets(env),
    model: {
      ...structuredClone(template), id, name: id, provider: "automation", baseUrl,
      maxTokens: maxTokens(env),
      compat: { ...template.compat, ...(provider === "kimi" && id.startsWith("kimi-k3") ? { maxTokensField: "max_completion_tokens" } : {}) },
    },
  };
}
