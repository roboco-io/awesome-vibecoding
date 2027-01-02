import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyReviewError, runHeldReview, writeHeldRecord } from "./lib/held-run.mjs";

const FALLBACK = { AI_FALLBACK_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "test-only" };

async function attemptsFor(env, message) {
  const attempts = [], envs = [];
  const run = async opts => { envs.push(opts.env); throw new Error(message); };
  await assert.rejects(runHeldReview(run, { env }, attempts), { message });
  return { attempts, envs };
}

test("test_credit_no_retry_without_fallback", async () => {
  const message = "Claude response failed: credit";
  assert.equal((await attemptsFor({}, message)).attempts.length, 1);
  assert.deepEqual((await attemptsFor(FALLBACK, message)).attempts.map(a => [a.provider, a.error]),
    [["claude", "model_credit"], ["deepseek", "model_credit"]]);
});

test("test_auth_never_retries", async () => {
  for (const message of ["Claude response failed: token_exchange", "GitHub identity token response is invalid"]) {
    assert.equal((await attemptsFor(FALLBACK, message)).attempts.length, 1);
  }
});

test("test_length_doubles", async () => {
  for (const [env, prefix, tokens] of [[{}, "Claude", "32768"], [{ AI_PROVIDER: "deepseek" }, "Pi", "16384"]]) {
    const { envs } = await attemptsFor(env, `${prefix} response failed: length`);
    assert.equal(envs.length, 2);
    assert.equal(envs[1].AI_MAX_TOKENS, tokens);
  }
});

test("Pi and Claude messages classify alike", () => {
  const cases = {
    "response failed: authentication": "model_request", "response failed: invalid_request": "model_request",
    "response failed: aborted": "model_request", "response failed: rate_limit": "model_rate_limit",
    "response failed: length": "model_length", "response failed: error": "model_response",
    "response failed: connection": "model_response", "execution timeout": "model_timeout",
    "turn limit exceeded": "model_incomplete", "finished without submitting a result": "model_incomplete",
    "did not complete successfully (x)": "model_incomplete",
  };
  for (const prefix of ["Pi", "Claude"]) {
    for (const [suffix, category] of Object.entries(cases)) {
      assert.equal(classifyReviewError(new Error(`${prefix} ${suffix}`)), category, `${prefix} ${suffix}`);
    }
  }
});

test("Claude-only failures and configuration errors", () => {
  for (const [message, category] of [["Claude response failed: credit", "model_credit"],
    ["Claude response failed: token_exchange", "model_auth"],
    ["GitHub identity token request failed (HTTP 500)", "model_auth"],
    ["Claude response failed: refusal", "model_refusal"], ["Claude response failed: context", "model_refusal"],
    ["Missing ANTHROPIC_FEDERATION_RULE_ID", "configuration"], ["AI_EFFORT must be one of low", "configuration"]]) {
    assert.equal(classifyReviewError(new Error(message)), category, message);
  }
});

test("a refusal gets a second attempt only through a configured fallback", async () => {
  for (const reason of ["refusal", "context"]) {
    assert.equal((await attemptsFor({}, `Claude response failed: ${reason}`)).attempts.length, 1);
    assert.equal((await attemptsFor(FALLBACK, `Claude response failed: ${reason}`)).attempts.length, 2);
  }
});

test("the held record redacts the identity request token", async t => {
  const dir = await mkdtemp(join(tmpdir(), "held-run-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeHeldRecord({ RUNNER_TEMP: dir, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-request-secret" },
    [], { result: "saw gh-request-secret" });
  const file = await readFile(join(dir, "held-review.json"), "utf8");
  assert.doesNotMatch(file, /gh-request-secret/);
  assert.match(file, /saw \[redacted\]/);
});
