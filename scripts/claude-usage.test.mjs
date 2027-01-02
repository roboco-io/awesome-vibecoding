import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addUsage, estimateCost, reportUsage } from "./lib/claude-usage.mjs";

const zero = { requests: 0, input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };

test("test_null_fields", () => {
  const expected = { ...zero, requests: 1, input: 1, output: 2 };
  assert.deepEqual(addUsage(undefined, {
    input_tokens: 1, output_tokens: 2, output_tokens_details: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, cache_creation: null,
  }), expected);
  assert.deepEqual(addUsage(undefined, { input_tokens: 1, output_tokens: 2 }), expected);
});

test("test_cache_write_without_ttl", () => {
  const totals = addUsage(undefined, { cache_creation_input_tokens: 7, cache_creation: null });
  assert.equal(totals.cacheWrite5m, 7);
  assert.equal(totals.cacheWrite1h, 0);
});

test("test_thinking_not_double_counted", () => {
  assert.equal(estimateCost("claude-opus-5-6", { ...zero, output: 1_000_000, thinking: 500_000 }), 20);
});

test("addUsage maps fields and accumulates without mutating totals", () => {
  const usage = {
    input_tokens: 10, output_tokens: 50, output_tokens_details: { thinking_tokens: 20 },
    cache_read_input_tokens: 100, cache_creation_input_tokens: 7,
    cache_creation: { ephemeral_5m_input_tokens: 7, ephemeral_1h_input_tokens: 0 },
  };
  const first = addUsage(undefined, usage);
  const expected = { requests: 1, input: 10, output: 50, thinking: 20, cacheRead: 100, cacheWrite5m: 7, cacheWrite1h: 0 };
  assert.deepEqual(first, expected);
  assert.deepEqual(addUsage(first, usage), {
    requests: 2, input: 20, output: 100, thinking: 40, cacheRead: 200, cacheWrite5m: 14, cacheWrite1h: 0,
  });
  assert.deepEqual(first, expected);
});

test("estimateCost prices both models and rejects unknown ones", () => {
  const million = {
    requests: 1, input: 1_000_000, output: 1_000_000, thinking: 0,
    cacheRead: 1_000_000, cacheWrite5m: 1_000_000, cacheWrite1h: 1_000_000,
  };
  assert.equal(estimateCost("claude-opus-5-6", million), 37.2);
  assert.equal(estimateCost("claude-sonnet-5-6", million), 18.6);
  assert.equal(estimateCost("claude-unknown", { ...zero, requests: 1, input: 1, output: 1 }), undefined);
});

async function capture(t, options) {
  const log = t.mock.method(console, "log", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const line = await reportUsage(options);
  assert.equal(log.mock.callCount(), 1);
  assert.equal(log.mock.calls[0].arguments[0], line);
  return { line, warn, data: JSON.parse(line.replace(/^Usage: /, "")) };
}

async function summaryFile(t) {
  const dir = await mkdtemp(join(tmpdir(), "claude-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "summary.md");
}

test("reportUsage logs the line and appends the summary table", async (t) => {
  const file = await summaryFile(t);
  const totals = { ...zero, requests: 2, input: 1234, output: 10 };
  const { line, data } = await capture(t, {
    model: "claude-opus-5-6", totals, env: { GITHUB_STEP_SUMMARY: file }, incomplete: true,
  });
  assert.ok(line.startsWith("Usage: {"));
  assert.deepEqual(data, { model: "claude-opus-5-6", totals, estimatedCostUsd: 0.0051, incomplete: true });
  const summary = await readFile(file, "utf8");
  for (const text of ["claude-opus-5-6", "| 1234 |", "0.0051", "estimate, not billed amount", "may be understated", "| --- |"]) {
    assert.ok(summary.includes(text), text);
  }
});

test("reportUsage reports zeros and unknown cost, and appends", async (t) => {
  const file = await summaryFile(t);
  const env = { GITHUB_STEP_SUMMARY: file };
  await capture(t, { model: "claude-opus-5-6", totals: undefined, env });
  t.mock.restoreAll();
  const { data } = await capture(t, { model: "claude-unknown", totals: undefined, env });
  assert.deepEqual(data, { model: "claude-unknown", totals: zero, estimatedCostUsd: null, incomplete: false });
  const summary = await readFile(file, "utf8");
  assert.ok(summary.includes("claude-opus-5-6"));
  assert.ok(summary.includes("| unknown |"));
  assert.ok(!summary.includes("may be understated"));
});

test("reportUsage without a summary path only logs", async (t) => {
  const { warn } = await capture(t, { model: "claude-opus-5-6", totals: zero, env: {} });
  assert.equal(warn.mock.callCount(), 0);
});

test("reportUsage warns when the summary write fails", async (t) => {
  const file = join(await summaryFile(t), "missing", "summary.md");
  const { warn } = await capture(t, { model: "claude-opus-5-6", totals: zero, env: { GITHUB_STEP_SUMMARY: file } });
  assert.equal(warn.mock.callCount(), 1);
});
