import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { weeklyReport } from "./weekly-review-report.cjs";

const now = new Date("2026-12-28T01:17:00Z");
const start = "2026-12-21T01:17:00.000Z";
const old = "2026-12-21T01:16:59Z";
const repo = { owner: "example", repo: "demo" };
const issue = (number, state, labels, fields = {}) => ({
  number, state, created_at: old, closed_at: start, state_reason: "not_planned",
  labels: labels.map(name => ({ name })), title: "<script>@attacker</script>", ...fields,
});

function mockClient({ open = [], closed = [], runs = [] } = {}) {
  const rest = { issues: { listForRepo: Symbol() }, actions: { listWorkflowRuns: Symbol() } };
  const calls = [];
  return { rest, calls, async paginate(method, params) {
    calls.push(params);
    assert.equal(params.per_page, 100);
    if (method === rest.issues.listForRepo) {
      if (params.state === "open") return open;
      assert.equal(params.state, "closed");
      assert.equal(params.since, start);
      return closed;
    }
    assert.equal(method, rest.actions.listWorkflowRuns);
    assert.equal(params.created, ">=" + start);
    return params.workflow_id === "reassess.yml" ? runs : [];
  } };
}

test("weekly issue counts separate new submissions, terminal states and open queues", async () => {
  const client = mockClient({
    open: [
      issue(1, "open", ["awaiting-author", "needs-review"]),
      issue(2, "open", ["needs-review"], { created_at: start }),
      issue(3, "open", ["needs-review"], { pull_request: {} }),
      issue(4, "open", []),
    ],
    closed: [
      issue(5, "closed", ["review-expired"]),
      issue(6, "closed", [], { state_reason: "completed", created_at: start }),
      issue(7, "closed", []),
      issue(8, "closed", ["invalid"]),
      issue(9, "closed", [], { closed_at: old }),
      issue(10, "closed", [], { closed_at: now.toISOString() }),
      issue(11, "closed", [], { state_reason: null }),
      issue(1, "closed", []),
    ],
  });
  const text = await weeklyReport(client, repo, now);
  for (const [name, id] of [["Timed out", 5], ["Completed", 6], ["Rejected (not planned)", 7],
    ["Duplicate or invalid", 8], ["Other closure", 11], ["Awaiting author", 1], ["Awaiting maintainer", 2], ["Other open", 4]]) {
    assert.ok(text.includes(`| ${name} | 1 | [#${id}](https://github.com/example/demo/issues/${id}) |`), name);
  }
  assert.match(text, /\| New \| 2 \|/);
  assert.doesNotMatch(text, /@attacker|#3\]|#9\]|#10\]/);
  assert.equal(client.calls.length, 5);
});

test("review outcomes use numeric IDs and bound the link list without truncating totals", async () => {
  const runs = ["success", "timed_out", "failure", "cancelled", null].map((conclusion, id) => ({ id: id + 1, conclusion, created_at: start }));
  runs.push(runs[0], { id: 98, created_at: old, conclusion: "failure" },
    { id: "[Injected](https://invalid.example)", created_at: start, conclusion: "failure" });
  const open = Array.from({ length: 125 }, (_, i) => issue(200 + i, "open", ["needs-review"]));
  const text = await weeklyReport(mockClient({ open, runs }), repo, now);
  assert.match(text, /reassess.yml\) \| 1 \| 2 \| 2 \|/);
  assert.match(text, /actions\/runs\/2\).*actions\/runs\/3\)/);
  assert.match(text, /Awaiting maintainer \| 125 \| .*\+ 105 more/);
  assert.doesNotMatch(text, /Injected|invalid.example|runs\/98/);
});

test("weekly summary runs Mondays on main with read-only permissions", async () => {
  const data = parse(await readFile(new URL("../.github/workflows/weekly-review-report.yml", import.meta.url), "utf8"));
  assert.deepEqual(data.permissions, { contents: "read", actions: "read", issues: "read" });
  assert.equal(data.jobs.report.if, "github.ref == 'refs/heads/main'");
  assert.equal(data.jobs.report.steps[0].with["persist-credentials"], false);
  assert.deepEqual(data.on.schedule, [{ cron: "17 1 * * 1" }]);
  assert.ok("workflow_dispatch" in data.on);
});
