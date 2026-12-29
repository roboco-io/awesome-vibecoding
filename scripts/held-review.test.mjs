import test from "node:test";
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

test("held submissions produce only a report, with escaped untrusted text", async () => {
  const env = { ISSUE_NUMBER: "66", GITHUB_REPOSITORY: "roboco-io/awesome-vibecoding",
    ISSUE_BODY: primary, HELD_REVIEW: "true", RUNNER_TEMP: "/not-a-runner", GITHUB_OUTPUT: "/not-a-runner/output" };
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
