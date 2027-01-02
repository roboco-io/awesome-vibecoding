import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { WorkloadIdentityError } from "@anthropic-ai/sdk/lib/credentials/types";
import { Type } from "typebox";
import { runClaude } from "./lib/claude-engine.mjs";

const usage = { input_tokens: 10, output_tokens: 5 };
const message = (stop_reason, content = [{ type: "text", text: "done" }]) => ({
  id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-6", content, stop_reason, stop_sequence: null, usage,
});
const call = (input, id = "toolu_1") => ({ type: "tool_use", id, name: "lookup", input });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// The Messages API answers with server-sent events.
function events({ content, stop_reason, usage, ...rest }) {
  const out = [{ type: "message_start", message: { ...rest, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } }];
  content.forEach((block, index) => {
    const delta = (value) => out.push({ type: "content_block_delta", index, delta: value });
    const start = (value) => out.push({ type: "content_block_start", index, content_block: value });
    if (block.type === "tool_use") {
      start({ ...block, input: {} });
      delta({ type: "input_json_delta", partial_json: block.partial ?? JSON.stringify(block.input) });
    } else if (block.type === "thinking") {
      start({ type: "thinking", thinking: "", signature: "" });
      delta({ type: "thinking_delta", thinking: block.thinking });
      delta({ type: "signature_delta", signature: block.signature });
    } else {
      start({ type: "text", text: "" });
      delta({ type: "text_delta", text: block.text });
    }
    out.push({ type: "content_block_stop", index });
  });
  out.push({ type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }, { type: "message_stop" });
  return out;
}
const frame = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const eventStream = (body) => new Response(body, { headers: { "content-type": "text/event-stream" } });
const sse = (message) => eventStream(events(message).map(frame).join(""));
// Sends the first events, then the connection drops.
function broken(message, count) {
  const chunks = events(message).slice(0, count).map(frame);
  return eventStream(new ReadableStream({
    pull(controller) {
      if (chunks.length) controller.enqueue(new TextEncoder().encode(chunks.shift()));
      else controller.error(new TypeError("terminated secret"));
    },
  }));
}

function fakeClient(reply, options = {}) {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push(JSON.parse(init.body));
    return reply(requests.length);
  };
  const client = new Anthropic({ apiKey: "dummy", authToken: null, baseURL: "https://api.anthropic.com", maxRetries: 0, fetch, ...options });
  return { client, requests };
}
const script = (...messages) => fakeClient((n) => sse(messages[Math.min(n, messages.length) - 1]));

function lookup(execute) {
  const calls = [];
  const tool = {
    name: "lookup", label: "Lookup", description: "Look up a resource",
    parameters: Type.Object({ query: Type.String({ minLength: 1 }) }),
    execute: async (...args) => {
      calls.push(args);
      return execute ? execute(...args) : { content: [{ type: "text", text: "found" }], details: {} };
    },
  };
  return { tool, calls };
}

const config = (extra = {}) => ({ provider: "claude", effort: "medium", maxTurns: 5, model: { id: "claude-opus-5-6", maxTokens: 16384 }, ...extra });
const run = (client, { tools = [], env = {}, timeoutMs = 2000, ...extra } = {}) =>
  runClaude({ config: config(extra), systemPrompt: "s", prompt: "p", tools, env, timeoutMs, client });

async function failure(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected a rejection");
}

test.beforeEach((t) => {
  t.mock.method(console, "log", () => {});
});

test("test_invalid_tool_input", async () => {
  const { tool, calls } = lookup();
  const { client, requests } = script(message("tool_use", [call({ query: 7, pad: "x" })]), message("end_turn"));
  await run(client, { tools: [tool] });
  assert.equal(calls.length, 0);
  const [result] = requests[1].messages.at(-1).content;
  assert.equal(result.type, "tool_result");
  assert.equal(result.is_error, true);
  assert.match(JSON.stringify(result.content), /query/);
});

test("invalid input error text is capped", async () => {
  const { tool } = lookup();
  tool.parameters = Type.Object(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`field${i}`, Type.String()])));
  const input = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`field${i}`, i]));
  const { client, requests } = script(message("tool_use", [call(input)]), message("end_turn"));
  await run(client, { tools: [tool] });
  const [result] = requests[1].messages.at(-1).content;
  const text = typeof result.content === "string" ? result.content : result.content[0].text;
  assert.ok(text.length <= 1010, String(text.length));
});

test("test_truncated_tool_call", async () => {
  const { tool, calls } = lookup();
  const { client, requests } = script(message("max_tokens", [call({ query: "a" })]));
  const error = await failure(run(client, { tools: [tool] }));
  assert.equal(error.message, "Claude response failed: length");
  assert.equal(calls.length, 0);
  assert.equal(requests.length, 1);
});

test("test_turn_limit", async () => {
  const { tool, calls } = lookup();
  const { client, requests } = fakeClient((n) => sse(message("tool_use", [call({ query: "a" }, `toolu_${n}`)])));
  const error = await failure(run(client, { tools: [tool], maxTurns: 3 }));
  assert.equal(error.message, "Claude turn limit exceeded");
  assert.equal(requests.length, 3);
  assert.equal(calls.length, 2);
});

test("a final answer on the last allowed turn succeeds", async () => {
  const { client } = script(message("end_turn"));
  assert.equal(await run(client, { maxTurns: 1 }), undefined);
});

test("test_timeout_hung_tool", { timeout: 3000 }, async () => {
  const { tool, calls } = lookup(() => new Promise(() => {}));
  const { client, requests } = script(message("tool_use", [call({ query: "a" })]));
  const error = await failure(run(client, { tools: [tool], timeoutMs: 100 }));
  assert.equal(error.message, "Claude execution timeout");
  assert.equal(calls[0][2].aborted, true);
  assert.equal(requests.length, 1);
});

test("a tool that fails after the timeout causes no further request", async () => {
  let reject;
  const { tool } = lookup(() => new Promise((_, no) => { reject = no; }));
  const { client, requests } = script(message("tool_use", [call({ query: "a" })]));
  await failure(run(client, { tools: [tool], timeoutMs: 50 }));
  reject(new Error("late"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(requests.length, 1);
});

test("test_error_hides_body", async () => {
  const { client } = fakeClient(() => json({ type: "error", error: { type: "invalid_request_error", message: "secret" } }, 400));
  const error = await failure(run(client));
  assert.equal(error.message, "Claude response failed: invalid_request");
  assert.equal(error.cause, undefined);
  assert.doesNotMatch(JSON.stringify(error, Object.getOwnPropertyNames(error)), /secret/);
});

test("an unreadable response body is not quoted", async () => {
  const { client } = fakeClient(() => eventStream("secret"));
  const error = await failure(run(client));
  assert.equal(error.message, "Claude response failed: error");
  assert.equal(error.cause, undefined);
});

test("test_usage_on_failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "claude-engine-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const summary = join(dir, "summary.md");
  const { tool } = lookup();
  const { client } = script(message("tool_use", [call({ query: "a" })]), message("refusal"));
  const error = await failure(run(client, { tools: [tool], env: { GITHUB_STEP_SUMMARY: summary } }));
  assert.equal(error.message, "Claude response failed: refusal");
  const line = console.log.mock.calls.map((c) => c.arguments[0]).find((text) => text.startsWith("Usage: "));
  const report = JSON.parse(line.slice("Usage: ".length));
  assert.equal(report.incomplete, true);
  assert.equal(report.totals.requests, 2);
  assert.equal(report.totals.input, 20);
  assert.match(await readFile(summary, "utf8"), /may be understated/);
});

test("two turns: request shape, tool arguments and tool result", async () => {
  const { tool, calls } = lookup();
  const { client, requests } = script(message("tool_use", [call({ query: "a" })]), message("end_turn"));
  assert.equal(await run(client, { tools: [tool] }), undefined);
  const [id, args, signal] = calls[0];
  assert.equal(id, "toolu_1");
  assert.deepEqual(args, { query: "a" });
  assert.ok(signal instanceof AbortSignal);
  const [body] = requests;
  assert.equal(body.model, "claude-opus-5-6");
  assert.equal(body.max_tokens, 16384);
  assert.equal(body.stream, true);
  assert.equal(requests[1].stream, true);
  assert.deepEqual(body.output_config, { effort: "medium" });
  assert.deepEqual(body.cache_control, { type: "ephemeral" });
  assert.equal(body.system, "s");
  assert.deepEqual(body.messages, [{ role: "user", content: "p" }]);
  assert.equal(body.tools[0].name, "lookup");
  assert.equal(body.tools[0].description, "Look up a resource");
  assert.deepEqual(body.tools[0].input_schema, JSON.parse(JSON.stringify(tool.parameters)));
  for (const field of ["thinking", "tool_choice", "temperature", "top_p", "top_k"]) assert.equal(body[field], undefined, field);
  assert.deepEqual(requests[1].messages.at(-1).content, [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "found" }] }]);
  const line = console.log.mock.calls.map((c) => c.arguments[0]).find((text) => text.startsWith("Usage: "));
  assert.equal(JSON.parse(line.slice(7)).incomplete, false);
});

test("HTTP errors map to categories", async () => {
  const cases = [
    [401, "no", "authentication"], [403, "no", "authentication"], [429, "slow", "rate_limit"],
    [400, "Your credit balance is too low", "credit"], [402, "pay", "credit"],
    [404, "no", "invalid_request"], [422, "no", "invalid_request"], [500, "no", "error"], [529, "no", "error"],
  ];
  for (const [status, text, category] of cases) {
    const { client } = fakeClient(() => json({ type: "error", error: { type: "api_error", message: text } }, status));
    assert.equal((await failure(run(client))).message, `Claude response failed: ${category}`, String(status));
  }
});

test("connection failure", async () => {
  const { client } = fakeClient(() => { throw new TypeError("fetch failed"); });
  assert.equal((await failure(run(client))).message, "Claude response failed: connection");
});

test("stop reasons map to categories", async () => {
  const cases = [
    ["refusal", "Claude response failed: refusal"],
    ["model_context_window_exceeded", "Claude response failed: context"],
    ["max_tokens", "Claude response failed: length"],
    ["pause_turn", "Claude did not complete successfully (pause_turn)"],
    ["server_timeout", "Claude did not complete successfully (server_timeout)"],
    ["stop_sequence", "Claude did not complete successfully (stop_sequence)"],
    ["tool_use", "Claude did not complete successfully (tool_use)"],
  ];
  for (const [reason, expected] of cases) {
    const { client, requests } = script(message(reason));
    assert.equal((await failure(run(client))).message, expected, reason);
    assert.equal(requests.length, 1, reason);
  }
});

test("identity and token exchange failures", async () => {
  const credentials = (error) => fakeClient(() => assert.fail("no request expected"), { apiKey: null, credentials: async () => { throw error; } });
  const identity = "GitHub identity token request failed (HTTP 500)";
  const direct = await failure(run(credentials(new Error(identity)).client));
  assert.equal(direct.message, identity);
  assert.equal(direct.cause, undefined);
  const wrapped = await failure(run(credentials(new Error("wrapper", { cause: new Error(identity) })).client));
  assert.equal(wrapped.message, identity);
  const exchange = await failure(run(credentials(new WorkloadIdentityError("Token exchange failed: secret", 401)).client));
  assert.equal(exchange.message, "Claude response failed: token_exchange");
  assert.equal(exchange.cause, undefined);
});

test("no server-side message threads: every request carries the full history", async () => {
  const { tool } = lookup();
  const content = [{ type: "thinking", thinking: "plan", signature: "sig-1" }, call({ query: "a" })];
  const headers = [];
  const { client, requests } = fakeClient((n) => sse(n === 1 ? message("tool_use", content) : message("end_turn")));
  const { fetch } = client;
  client.fetch = (url, init) => {
    headers.push(new Headers(init.headers));
    return fetch.call(undefined, url, init);
  };
  await run(client, { tools: [tool] });
  assert.equal(requests.length, 2);
  assert.equal(headers.length, 2);
  for (const [i, body] of requests.entries()) {
    assert.equal("thread" in body, false);
    assert.equal("previous_message_id" in body, false);
    assert.doesNotMatch(headers[i].get("anthropic-beta") ?? "", /message-threads/);
  }
  const [first, second] = requests.map((body) => body.messages);
  assert.deepEqual(second.slice(0, first.length), first);
  assert.deepEqual(second, [
    { role: "user", content: "p" },
    { role: "assistant", content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "found" }] }] },
  ]);
});

const reported = () => JSON.parse(console.log.mock.calls.map((c) => c.arguments[0]).find((text) => text.startsWith("Usage: ")).slice(7));

test("a stream that breaks after message_start fails cleanly and counts the usage seen", async () => {
  const { tool, calls } = lookup();
  const { client, requests } = fakeClient(() => broken(message("tool_use", [call({ query: "a" })]), 3));
  const error = await failure(run(client, { tools: [tool] }));
  assert.equal(error.message, "Claude response failed: connection");
  assert.equal(error.cause, undefined);
  assert.equal(calls.length, 0);
  assert.equal(requests.length, 1);
  const report = reported();
  assert.equal(report.incomplete, true);
  assert.equal(report.totals.requests, 1);
  assert.equal(report.totals.input, 10);
});

test("a timeout during a stream counts the usage seen", async () => {
  const start = frame(events(message("end_turn"))[0]);
  const { client } = fakeClient(() => eventStream(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(start)) })));
  const error = await failure(run(client, { timeoutMs: 100 }));
  assert.equal(error.message, "Claude execution timeout");
  assert.equal(reported().totals.input, 10);
});

test("an error event inside the stream hides its body", async () => {
  const start = frame(events(message("end_turn"))[0]);
  const overloaded = frame({ type: "error", error: { type: "overloaded_error", message: "secret" } });
  const { client } = fakeClient(() => eventStream(start + overloaded));
  const error = await failure(run(client));
  assert.equal(error.message, "Claude response failed: error");
  assert.equal(error.cause, undefined);
  assert.equal(reported().incomplete, true);
});

test("the SDK logs no response body", async (t) => {
  const printed = [];
  for (const method of ["error", "warn", "info", "debug"]) t.mock.method(console, method, (...args) => printed.push(args.join(" ")));
  const { client } = fakeClient(() => eventStream("event: message_start\ndata: secret\n\n"), { logLevel: "debug" });
  await failure(run(client));
  assert.doesNotMatch(printed.join("\n"), /secret/);
});

test("a truncated tool call in a max_tokens stream runs no tool", async () => {
  const { tool, calls } = lookup();
  const { client, requests } = script(message("max_tokens", [{ ...call({}), partial: '{"query": "a' }]));
  const error = await failure(run(client, { tools: [tool] }));
  assert.equal(error.message, "Claude response failed: length");
  assert.equal(calls.length, 0);
  assert.equal(requests.length, 1);
  assert.equal(reported().totals.output, 5);
});

test("spend limit errors are credit, not rate_limit", async () => {
  for (const error_code of ["enforced_spend_limit_reached", "contract_spend_limit_reached"]) {
    const body = { type: "error", error: { type: "rate_limit_error", message: "limit", details: { error_code } } };
    const { client } = fakeClient(() => json(body, 429));
    assert.equal((await failure(run(client))).message, "Claude response failed: credit", error_code);
  }
});
