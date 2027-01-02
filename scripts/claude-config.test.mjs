import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, fallbackEnvironment, defaultMaxTokens, providerName } from "./lib/pi-config.mjs";

const IDS = {
  ANTHROPIC_FEDERATION_RULE_ID: "fdrl_x", ANTHROPIC_ORGANIZATION_ID: "org-x",
  ANTHROPIC_SERVICE_ACCOUNT_ID: "svac_x", ANTHROPIC_WORKSPACE_ID: "wrkspc_x",
};
const WIF = {
  ...IDS, ACTIONS_ID_TOKEN_REQUEST_URL: "https://gh.example/token?v=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t",
};

test("test_base_url_rejected", () => {
  assert.throws(() => resolveConfig({ ...WIF, AI_BASE_URL: "https://evil.example" }), /AI_BASE_URL is not supported/);
});

test("test_missing_wif", () => {
  for (const name of Object.keys(WIF)) {
    for (const value of [undefined, "  "]) {
      assert.throws(() => resolveConfig({ ...WIF, [name]: value }), { message: `Missing ${name}` });
    }
  }
  assert.throws(() => resolveConfig({}), { message: "Missing ANTHROPIC_FEDERATION_RULE_ID" });
});

test("test_effort", () => {
  assert.throws(() => resolveConfig({ ...WIF, AI_EFFORT: "huge" }), /AI_EFFORT must be/);
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    assert.equal(resolveConfig({ ...WIF, AI_EFFORT: effort }).effort, effort);
  }
});

test("Claude is the default provider", () => {
  assert.deepEqual(resolveConfig(WIF), {
    provider: "claude", maxTurns: 30, timeoutMs: 600000, effort: "medium", baseUrl: "https://api.anthropic.com",
    model: { id: "claude-opus-5-6", maxTokens: 16384 },
    federation: { federationRuleId: "fdrl_x", organizationId: "org-x", serviceAccountId: "svac_x", workspaceId: "wrkspc_x" },
  });
  assert.equal(providerName({}), "claude");
  assert.equal(providerName({ AI_PROVIDER: "other" }), "unknown");
});

test("default output budget depends on the provider", () => {
  assert.equal(defaultMaxTokens({}), 16384);
  assert.equal(defaultMaxTokens({ AI_PROVIDER: "deepseek" }), 8192);
});

test("Claude overrides and limits", () => {
  const base = resolveConfig(WIF);
  assert.deepEqual(resolveConfig({ ...WIF, AI_MODEL: "claude-sonnet-5-6" }),
    { ...base, model: { ...base.model, id: "claude-sonnet-5-6" } });
  assert.throws(() => resolveConfig({ ...WIF, AI_MAX_TOKENS: "40000" }), /AI_MAX_TOKENS/);
  assert.throws(() => resolveConfig({ ...WIF, AI_MODEL: "bad model" }), /Invalid AI_MODEL/);
  assert.throws(() => resolveConfig({ AI_PROVIDER: "other" }), { message: "AI_PROVIDER must be claude, deepseek, kimi, or qwen" });
});

test("a Claude fallback carries only WIF, effort, research access and budgets", () => {
  const env = {
    AI_PROVIDER: "deepseek", AI_FALLBACK_PROVIDER: "claude", ...WIF, DEEPSEEK_API_KEY: "secret",
    AI_MODEL: "custom", AI_BASE_URL: "https://custom.example", AI_EFFORT: "high", EXA_API_KEY: "search",
    AI_MAX_TURNS: "10", AI_MAX_TOKENS: "1000", AI_TIMEOUT_SECONDS: "60",
  };
  assert.deepEqual(fallbackEnvironment(env), {
    AI_PROVIDER: "claude", ...WIF, AI_EFFORT: "high", EXA_API_KEY: "search",
    AI_MAX_TURNS: "10", AI_MAX_TOKENS: "1000", AI_TIMEOUT_SECONDS: "60",
  });
  for (const name of Object.keys(WIF)) assert.equal(fallbackEnvironment({ ...env, [name]: undefined }), undefined);
  assert.equal(fallbackEnvironment({ ...WIF, AI_FALLBACK_PROVIDER: "claude" }), undefined);
});

test("a Claude fallback keeps the job summary path", () => {
  const env = { AI_PROVIDER: "deepseek", AI_FALLBACK_PROVIDER: "claude", ...WIF };
  assert.equal(fallbackEnvironment({ ...env, GITHUB_STEP_SUMMARY: "/tmp/summary.md" }).GITHUB_STEP_SUMMARY, "/tmp/summary.md");
  assert.ok(!("GITHUB_STEP_SUMMARY" in fallbackEnvironment(env)));
});
