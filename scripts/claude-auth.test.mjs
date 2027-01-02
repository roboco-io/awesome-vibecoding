import assert from "node:assert/strict";
import { test } from "node:test";
import { createClaudeClient, githubIdentityToken } from "./lib/claude-auth.mjs";

const env = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://gh.example/token?v=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t" };
const config = {
  provider: "claude",
  baseUrl: "https://api.anthropic.com",
  timeoutMs: 600000,
  model: { id: "claude-opus-5-6", maxTokens: 16384 },
  federation: { federationRuleId: "fdrl_x", organizationId: "org-x", serviceAccountId: "svac_x", workspaceId: "wrkspc_x" },
};
const params = { model: "claude-opus-5-6", max_tokens: 16, messages: [{ role: "user", content: "p" }] };
const identityUrl = "https://gh.example/token?v=1&audience=https%3A%2F%2Fapi.anthropic.com";
const json = body => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

function mockFetch(t, { identity, expiresIn = 3600 } = {}) {
  const calls = [];
  let issued = 0;
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const call = { url: String(url), headers: new Headers(init.headers), body: init.body, signal: init.signal };
    calls.push(call);
    if (call.url.startsWith("https://gh.example/")) {
      issued += 1;
      return identity ? identity() : json({ value: `jwt-${issued}` });
    }
    if (call.url === "https://api.anthropic.com/v1/oauth/token") {
      return json({ access_token: `access-${issued}`, token_type: "Bearer", expires_in: expiresIn });
    }
    return json({ id: "msg_1", type: "message", role: "assistant", model: params.model, content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  });
  return calls;
}

function withEnv(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
}

async function failure(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected an error");
}

function assertClean(error, message) {
  assert.equal(error.message, message);
  assert.equal(error.cause, undefined);
  const dump = `${error.stack} ${JSON.stringify(error)}`;
  for (const leak of ["secret", "gh.example", "Bearer t"]) assert.ok(!dump.includes(leak), `leaked ${leak}`);
}

test("test_fresh_token_per_exchange", async t => {
  const calls = mockFetch(t, { expiresIn: 0 });
  const client = createClaudeClient(config, env);
  await client.messages.create(params);
  await client.messages.create(params);
  assert.equal(calls.filter(c => c.url === identityUrl).length, 2);
  const assertions = calls.filter(c => c.url.endsWith("/v1/oauth/token")).map(c => JSON.parse(c.body).assertion);
  assert.deepEqual(assertions, ["jwt-1", "jwt-2"]);
});

test("test_no_token_in_errors", async t => {
  mockFetch(t, { identity: () => new Response("secret", { status: 500 }) });
  const message = "GitHub identity token request failed (HTTP 500)";
  assertClean(await failure(githubIdentityToken(env, globalThis.fetch)), message);
  assertClean(await failure(createClaudeClient(config, env).messages.create(params)), message);
});

test("identity network failures and timeouts hide their details", async () => {
  const network = async () => { throw new TypeError("secret https://gh.example Bearer t", { cause: new Error("secret") }); };
  assertClean(await failure(githubIdentityToken(env, network)), "GitHub identity token request failed (network error)");
  const timeout = async () => { throw new DOMException("secret", "TimeoutError"); };
  assertClean(await failure(githubIdentityToken(env, timeout)), "GitHub identity token request failed (timeout)");
  const badUrl = { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: "secret" };
  assertClean(await failure(githubIdentityToken(badUrl, timeout)), "GitHub identity token request failed (invalid request URL)");
});

test("test_api_key_ignored", async t => {
  withEnv(t, { ANTHROPIC_API_KEY: "sk-bad", ANTHROPIC_AUTH_TOKEN: "auth-bad", ANTHROPIC_BASE_URL: "https://evil.example" });
  const calls = mockFetch(t);
  await createClaudeClient(config, env).messages.create(params);
  const message = calls.at(-1);
  assert.ok(message.url.startsWith("https://api.anthropic.com/v1/messages"));
  assert.equal(message.headers.get("authorization"), "Bearer access-1");
  assert.equal(message.headers.get("x-api-key"), null);
  assert.ok(!calls.some(c => [...c.headers.values(), c.body ?? ""].join(" ").match(/sk-bad|auth-bad/)));
});

test("identity and exchange requests follow the contract", async t => {
  const calls = mockFetch(t);
  await createClaudeClient(config, env).messages.create(params);
  const [identity, exchange] = calls;
  assert.equal(identity.url, identityUrl);
  assert.equal(identity.headers.get("authorization"), "Bearer t");
  assert.ok(identity.signal instanceof AbortSignal);
  assert.equal(exchange.url, "https://api.anthropic.com/v1/oauth/token");
  assert.partialDeepStrictEqual(JSON.parse(exchange.body), {
    assertion: "jwt-1",
    federation_rule_id: "fdrl_x",
    organization_id: "org-x",
    service_account_id: "svac_x",
    workspace_id: "wrkspc_x",
  });
});

test("githubIdentityToken returns the value and rejects bad responses", async () => {
  assert.equal(await githubIdentityToken(env, async () => new Response('{"value":"jwt-1"}')), "jwt-1");
  for (const body of ["{}", '{"value":7}', '{"value":""}', "null", "secret"]) {
    assertClean(await failure(githubIdentityToken(env, async () => new Response(body))), "GitHub identity token response is invalid");
  }
});

test("client uses the configured limits", () => {
  const client = createClaudeClient({ ...config, timeoutMs: 1234 }, env);
  assert.equal(client.baseURL, "https://api.anthropic.com");
  assert.equal(client.timeout, 1234);
  assert.equal(client.maxRetries, 2);
  assert.equal(client.apiKey, null);
  assert.equal(client.authToken, null);
});
