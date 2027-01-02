import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import cases from "./fixtures/held-review-2026-12-29.json" with { type: "json" };
import { resolveConfig } from "./lib/pi-config.mjs";
import { runSession } from "./lib/pi-runner.mjs";
import assert from "node:assert/strict";
import { decideReview, reviewSummary } from "./lib/held-review.mjs";
import { processIssue } from "./lib/process-issue.mjs";
import { CURATION_CHECKS } from "./lib/curation.mjs";
import { SECURITY_FLAGS, loadRegistrationPolicy } from "./lib/registration-policy.mjs";
import findings from "../data/review-findings.json" with { type: "json" };

const primary = "https://example.org/";
const independent = "https://other.org/";
const facts = {
  checks: Object.fromEntries(CURATION_CHECKS.map(k => [k, "yes"])),
  risks: Object.fromEntries(SECURITY_FLAGS.map(k => [k, "no"])),
  context: "incidental", editorial: "standard", exclusion: "none", primary, independent,
  reason: "Example text only", next: "Check listing",
};
const ctx = { requiredUrl: primary, policy: await loadRegistrationPolicy(), priorRisks: [],
  fetched: new Set([primary]), searched: new Set([independent]), signals: [{ signal: "billing" }] };
const decide = (f = {}, c = {}) => decideReview({ ...facts, ...f }, { ...ctx, ...c }).decision;

test("only complete observed evidence supports a recommendation", () => {
  assert.equal(decide(), "recommend_listing");
  for (const missing of [{ context: "none" }, { independent: primary }, { independent: "https://invented.com" },
    { checks: {} }, { risks: {} }, { primary: "" }, { editorial: "unknown" }]) {
    assert.equal(decide(missing), "evidence_required");
  }
  assert.equal(decide({ editorial: "affiliate" }), "editorial_review");
  assert.equal(decide({ exclusion: "retired" }), "evidence_required");
  const retired = { exclusion: "retired", checks: { ...facts.checks, not_sunsetting: "no" } };
  assert.equal(decide(retired), "recommend_decline");
  assert.equal(decide(retired, { fetched: new Set() }), "evidence_required");
});

test("prior custody and execution override a clean assessment", () => {
  for (const record of findings) {
    assert.ok(SECURITY_FLAGS.includes(record.risk));
    assert.equal(new URL(record.source).protocol, "https:");
    const outcome = ["relaysCredentials", "storesThirdPartyCredentials"].includes(record.risk) ? "audit_required" : "permission_review";
    assert.equal(decide({}, { priorRisks: [record.risk] }), outcome);
    assert.equal(decide({ risks: { ...facts.risks, [record.risk]: "yes" } }), outcome);
  }
});

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "held-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("held submissions produce only a report, with escaped untrusted text", async t => {
  const env = { ISSUE_NUMBER: "66", GITHUB_REPOSITORY: "roboco-io/awesome-vibecoding",
    ISSUE_BODY: primary, HELD_REVIEW: "true", RUNNER_TEMP: await tempDir(t), GITHUB_OUTPUT: "/not-a-runner/output" };
  const run = async opts => {
    assert.equal(opts.heldReview, true);
    assert.deepEqual(opts.priorRisks, ["relaysCredentials"]);
    return decideReview({ ...facts, reason: "</pre><img>" }, ctx);
  };
  const result = await processIssue({ env, run });
  assert.doesNotMatch(reviewSummary("66", result), /<img>/);
  await assert.rejects(processIssue({ env, approved: true, run }), /Cannot approve/);
});

test("tracking links to the same resource do not count as corroboration", () => {
  const url = "https://github.com/example/demo";
  const variant = url + ".git?utm_source=mirror";
  assert.equal(decide({ primary: url, independent: variant }, {
    requiredUrl: url, fetched: new Set([url, variant]),
  }), "evidence_required");
});

test("only a held model response error gets a single retry", async () => {
  for (const [held, message, expected] of [["true", "Pi response failed: error", 2],
    ["false", "Pi response failed: error", 1], ["true", "Cannot verify previous reviews", 1]]) {
    let calls = 0;
    const run = async () => { calls++; throw new Error(message); };
    await assert.rejects(processIssue({ env: { ISSUE_BODY: primary, HELD_REVIEW: held }, run }), { message });
    assert.equal(calls, expected);
  }
});

// Replay the 2026-12-29 findings offline. The fixtures retain only deviations from
// passing checks / negative risks and whether each evidence requirement was met.
test("recorded cases keep their expected policy decisions and evidence gaps", () => {
  for (const item of cases) {
    const input = { ...facts, checks: { ...facts.checks, ...item.checks }, risks: { ...facts.risks, ...item.risks },
      context: item.context, editorial: item.editorial,
      primary: item.primary ? primary : "", independent: item.independent ? independent : "" };
    const review = decideReview(input, { ...ctx, signals: item.signals.map(signal => ({ signal })),
      priorRisks: findings.filter(record => record.issue === item.issue).map(record => record.risk) });
    assert.equal(review.decision, item.decision, `#${item.issue}`);
    assert.deepEqual(review.gaps, item.gaps, `#${item.issue}`);
  }
});

test("an explicit fallback uses only its own credentials, model and endpoint", async t => {
  const env = { AI_PROVIDER: "deepseek", HELD_REVIEW: "true", ISSUE_NUMBER: "5", ISSUE_BODY: primary, RUNNER_TEMP: await tempDir(t),
    AI_MODEL: "custom", AI_BASE_URL: "https://custom.example", DEEPSEEK_API_KEY: "primary-secret",
    AI_FALLBACK_PROVIDER: "kimi", KIMI_API_KEY: "fallback-secret", EXA_API_KEY: "search-secret" };
  let calls = 0;
  await processIssue({ env, run: async opts => {
    if (!calls++) throw new Error("Pi response failed: rate_limit");
    assert.equal(opts.env.DEEPSEEK_API_KEY, undefined);
    assert.equal(opts.env.EXA_API_KEY, env.EXA_API_KEY);
    const fallback = resolveConfig(opts.env);
    assert.equal(fallback.apiKey, env.KIMI_API_KEY);
    assert.equal(fallback.model.id, "kimi-k3");
    assert.equal(fallback.model.baseUrl, "https://api.moonshot.ai/v1");
    return decideReview(facts, ctx);
  } });
  const file = await readFile(join(env.RUNNER_TEMP, "held-review.json"), "utf8");
  const record = JSON.parse(file);
  assert.equal(record.issue, 5);
  assert.equal(record.status, "success");
  assert.equal(record.result.facts.independent, independent);
  assert.deepEqual(record.attempts, [
    { provider: "deepseek", status: "failure", error: "model_rate_limit" },
    { provider: "kimi", status: "success" },
  ]);
  assert.doesNotMatch(file, /secret/);
});

test("artifact records failures even before a model call without persisting raw errors", async t => {
  const env = { HELD_REVIEW: "true", ISSUE_NUMBER: "9", RUNNER_TEMP: await tempDir(t) };
  const read = async () => JSON.parse(await readFile(join(env.RUNNER_TEMP, "held-review.json"), "utf8"));
  await assert.rejects(processIssue({ env }), /no resource URL/);
  assert.equal((await read()).error, "input");
  assert.deepEqual((await read()).attempts, []);
  env.ISSUE_BODY = primary;
  await assert.rejects(processIssue({ env, run: async () => { throw new Error("secret provider message"); } }));
  const record = await read();
  assert.equal(record.status, "failure");
  assert.equal(record.error, "other");
  assert.equal(record.attempts.length, 1);
  assert.equal(record.result, undefined);
  assert.doesNotMatch(JSON.stringify(record), /secret/);
});

test("research failures never switch model providers, permanent errors do not retry", async () => {
  const env = { HELD_REVIEW: "true", ISSUE_BODY: primary, AI_PROVIDER: "deepseek",
    AI_FALLBACK_PROVIDER: "kimi", KIMI_API_KEY: "test-only" };
  for (const [message, expected] of [["Exa Search failed (HTTP 503)", 2], ["Exa Search failed (HTTP 403)", 1],
    ["Pi response failed: authentication", 1], ["Pi response failed: aborted", 1]]) {
    let calls = 0;
    const run = async opts => {
      calls++;
      assert.equal(opts.env.AI_PROVIDER, "deepseek");
      throw new Error(message);
    };
    await assert.rejects(processIssue({ env, run }), { message });
    assert.equal(calls, expected);
  }
});

test("provider error details are classified without exposing their contents", async () => {
  const session = {
    subscribe(fn) { this.notify = fn; return () => {}; },
    async prompt() { this.notify({ type: "message_end", message: {
      role: "assistant", stopReason: "error", errorMessage: "401 unauthorized, secret",
    } }); },
    async abort() {}, dispose() {},
  };
  await assert.rejects(runSession(session, "test", { heldReview: true, maxTurns: 3, timeoutMs: 500 }),
    { message: "Pi response failed: authentication" });
});
