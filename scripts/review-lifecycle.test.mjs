import test from "node:test";
import assert from "node:assert/strict";
import { lifecycle, plan, marker, requestMarker } from "./review-lifecycle.cjs";

const day = 86400000;
const start = Date.parse("2026-12-01T00:00:00Z");
const at = days => new Date(start + day * days).toISOString();
const labels = (...names) => names.map(name => ({ name }));
const issue = { number: 42, state: "open", user: { id: 7 }, labels: labels("needs-review", "awaiting-author"), updated_at: at(0) };
const bot = { login: "github-actions[bot]", id: 9 };
const request = { user: bot, id: 10, body: requestMarker, created_at: at(0) };
const reminder = { user: bot, id: 11, body: marker("reminder", 10), created_at: at(14) };
const reply = { user: issue.user, id: 13, body: "Here is the documentation" };
const now = start + day * 30;

test("time starts at the request and neither old issues nor maintainer holds expire", () => {
  assert.equal(plan(issue, [], now), "ignore");
  assert.equal(plan(issue, [{ ...request, user: issue.user }], now), "ignore");
  assert.equal(plan(issue, [request], start + 14 * day - 1), "wait");
  assert.equal(plan(issue, [request], start + 14 * day), "remind");
  assert.equal(plan(issue, [request], now), "remind");
  assert.equal(plan(issue, [request, { ...reminder, created_at: at(30) }], now), "wait");
  assert.equal(plan(issue, [request, reminder], now - 1), "wait");
  assert.equal(plan(issue, [request, reminder], now), "expire");
  assert.equal(plan({ ...issue, labels: labels("needs-review") }, [request, reminder], now), "ignore");
  assert.equal(plan(issue, [request, reminder, { ...reply, user: { id: 5 }, author_association: "MEMBER" }], now), "maintainer");
  assert.equal(plan(issue, [request, reminder, reply], now), "reply");
  assert.equal(plan(issue, [request, reminder], now, { edited: true }), "reply");
});

test("only timed-out submissions can reopen and only after an author response", () => {
  const closed = { ...issue, state: "closed", state_reason: "not_planned", closed_by: bot, labels: labels("needs-review", "review-expired") };
  const expired = { user: bot, id: 12, body: marker("expired", 10) };
  const events = [request, reminder, expired];
  assert.equal(plan(closed, events, now), "ignore");
  assert.equal(plan(closed, [...events, { ...reply, user: { id: 5 } }], now), "ignore");
  assert.equal(plan(closed, [...events, reply], now), "reopen");
  assert.equal(plan({ ...closed, state_reason: "completed" }, [...events, reply], now), "ignore");
  assert.equal(plan({ ...closed, closed_by: issue.user }, [...events, reply], now), "ignore");
  assert.equal(plan({ ...closed, labels: labels("needs-review") }, [...events, reply], now), "ignore");
  assert.equal(plan(closed, [request, reply], now), "ignore");
});

test("a request cannot be replayed against changed, closed or previously contacted issues", () => {
  const opts = { request: { updatedAt: at(0), question: "Public source?" } };
  const pending = { ...issue, labels: labels("needs-review") };
  assert.equal(plan(pending, [], now, opts), "request");
  assert.equal(plan({ ...pending, updated_at: at(1) }, [], now, opts), "changed");
  assert.equal(plan(pending, [request], now, opts), "ignore");
  assert.equal(plan({ ...pending, state: "closed" }, [], now, opts), "ignore");
  assert.equal(plan({ ...pending, pull_request: {} }, [], now, opts), "ignore");
});

test("the sweep rechecks replies before closing and never submits an approval", async () => {
  let calls = 0;
  const github = { rest: { issues: { get: async () => ({ data: issue }) } },
    paginate: async () => ++calls === 1 ? [request, reminder] : [request, reminder, reply] };
  const summary = { addHeading: () => summary, addRaw: () => summary, write() {} };
  const core = { summary, setOutput: (_, value) => assert.equal(value, "[]") };
  await lifecycle(github, { payload: { issue }, eventName: "issue_comment" }, core, "", now);
  assert.equal(calls, 2);
});

test("the actual GitHub adapter sends one request, reminds once, expires and reopens on a later reply", async () => {
  let current = { ...issue, labels: labels("needs-review") };
  const comments = [];
  let time = start;
  let output;
  const api = {
    get: async () => ({ data: current }),
    addLabels: async opts => { current.labels.push(...labels(...opts.labels)); },
    removeLabel: async opts => { current.labels = current.labels.filter(l => l.name !== opts.name); },
    createComment: async opts => comments.push({ user: bot, id: 10 + comments.length, body: opts.body, created_at: new Date(time).toISOString() }),
    update: async opts => { current = { ...current, ...opts, closed_by: bot }; },
  };
  const github = { rest: { issues: api }, paginate: async () => comments };
  const summary = { addHeading: () => summary, addRaw: () => summary, write() {} };
  const core = { summary, setOutput: (_, value) => { output = value; } };
  const run = raw => lifecycle(github, { eventName: "workflow_dispatch", payload: { issue: current } }, core, raw, time);
  const input = JSON.stringify({ 42: { question: "Link?", updatedAt: at(0) } });
  await run(input); await run(input);
  assert.equal(comments.length, 1);
  time += 14 * day;
  await run(); await run();
  assert.equal(comments.length, 2);
  time += 16 * day;
  await run();
  assert.equal(current.state, "closed");
  assert.deepEqual(current.labels, labels("needs-review", "review-expired"));
  comments.push(reply);
  await run();
  assert.equal(current.state, "open");
  assert.deepEqual(current.labels, labels("needs-review"));
  assert.equal(output, "[42]");
  await run(input);
  assert.equal(comments.length, 4);
});
