import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CURATION_CHECKS } from "./lib/curation.mjs";
import { runAutomation } from "./lib/pi-runner.mjs";
import { README_FILES } from "./lib/readme-updates.mjs";
import { SECURITY_FLAGS } from "./lib/registration-policy.mjs";

// The whole path runs for real: runner, engine, default client, WIF exchange. Only fetch is fake.
const IDENTITY_TOKEN = "identity-token-secret";
const ACCESS_TOKEN = "access-token-secret";
const url = "https://new.example/";

const source = "# Resources\n\n<!-- catalog:context -->\n| Tool | Description |\n|---|---|\n| [Old](https://old.example/) | Existing |\n<!-- /catalog:context -->\n";
const files = {
  ...Object.fromEntries(README_FILES.map(file => [file, source])),
  "docs/verified-catalog.md": "# Verified\n", "docs/catalog-history.md": "# History\n",
  "data/catalog-status.json": JSON.stringify({ resources: [{ id: "resource-old", name: "Old", url: "https://old.example/", aliases: ["https://old.example/"], category: "context", status: "active", location: "shortlist" }] }, null, 2) + "\n",
};

const proposal = {
  status: "processed", reason: "Added New", evidenceUrls: [url],
  checks: Object.fromEntries(CURATION_CHECKS.map(check => [check, true])),
  edits: README_FILES.map(file => ({ file, oldText: "| [Old](https://old.example/) | Existing |", newText: `| [Old](https://old.example/) | Existing |\n| [New](${url}) | New resource |` })),
  placement: "readme", resource: { id: "resource-new", name: "New", category: "context" },
  scores: { activity: 2, documentation: 2, access: 1, independent_sources: 1, category_fit: 2 },
  security: { storesThirdPartyCredentials: false, relaysCredentials: false, handlesPayments: false, executesRemoteCommands: false, officialVendor: false, evidenceUrls: [url] },
};
const facts = {
  checks: Object.fromEntries(CURATION_CHECKS.map(check => [check, "yes"])),
  risks: Object.fromEntries(SECURITY_FLAGS.map(flag => [flag, "no"])),
  context: "none", editorial: "standard", exclusion: "none", primary: url, independent: "",
  reason: "Only search evidence was read.", next: "Fetch the primary page.",
};

const json = body => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
// The Messages API answers with server-sent events.
function sse({ content, stop_reason, ...message }) {
  const events = [{ type: "message_start", message: { ...message, content: [], stop_reason: null } }];
  content.forEach((block, index) => {
    const tool = block.type === "tool_use";
    events.push(
      { type: "content_block_start", index, content_block: tool ? { ...block, input: {} } : { type: "text", text: "" } },
      { type: "content_block_delta", index, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text } },
      { type: "content_block_stop", index },
    );
  });
  events.push({ type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: message.usage.output_tokens } }, { type: "message_stop" });
  const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}
const toolUse = (id, name, input) => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input }] });

async function setup(t, { submitted = proposal, finalReason = "end_turn" } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "claude-e2e-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "docs")); await mkdir(join(cwd, "data"));
  for (const [file, text] of Object.entries(files)) await writeFile(join(cwd, file), text);

  const output = [];
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, (...args) => output.push(args.join(" ")));
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const target = String(input);
    const headers = new Headers(init.headers);
    if (target.startsWith("https://gh.example/token")) return json({ value: IDENTITY_TOKEN });
    if (target === "https://api.anthropic.com/v1/oauth/token") {
      assert.equal(JSON.parse(init.body).assertion, IDENTITY_TOKEN);
      return json({ access_token: ACCESS_TOKEN, token_type: "Bearer", expires_in: 3600 });
    }
    if (target === "https://api.exa.ai/search") return json({ results: [{ url, title: "New", text: "Official docs" }] });
    assert.ok(target.startsWith("https://api.anthropic.com/v1/messages"), `unexpected request ${target}`);
    assert.equal(headers.get("authorization"), `Bearer ${ACCESS_TOKEN}`);
    assert.equal(headers.get("x-api-key"), null);
    const body = JSON.parse(init.body);
    requests.push(body);
    const replies = [
      toolUse("search-1", "search_web", { query: "New official docs" }),
      toolUse("submit-1", "submit_result", submitted),
      { stop_reason: finalReason, content: [{ type: "text", text: "Done" }] },
    ];
    return sse({
      id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model,
      usage: { input_tokens: 10, output_tokens: 5 }, ...replies[requests.length - 1],
    });
  });

  const summary = join(cwd, "summary.md");
  const env = {
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_x", ANTHROPIC_ORGANIZATION_ID: "org-x",
    ANTHROPIC_SERVICE_ACCOUNT_ID: "svac_x", ANTHROPIC_WORKSPACE_ID: "wrkspc_x",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://gh.example/token?v=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token-secret",
    EXA_API_KEY: "test-only", AI_TIMEOUT_SECONDS: "5", GITHUB_STEP_SUMMARY: summary,
  };
  const run = options => runAutomation({ cwd, env, prompt: "Add New", requiredUrl: url, ...options });
  const captured = async () => `${output.join("\n")}\n${await readFile(summary, "utf8")}`;
  const assertUnchanged = async () => { for (const [file, text] of Object.entries(files)) assert.equal(await readFile(join(cwd, file), "utf8"), text); };
  return { cwd, requests, run, captured, assertUnchanged };
}

test("test_claude_end_to_end: search, submit and finish write the READMEs and the registry", async t => {
  const { cwd, requests, run } = await setup(t);
  const added = await run({ approved: true, issueUrl: "https://github.com/o/r/issues/1" });
  assert.equal(added.status, "processed");
  assert.equal(requests.length, 3);
  assert.equal(requests[0].model, "claude-opus-5-6");
  assert.deepEqual(requests[0].tools.map(tool => tool.name).sort(), ["lookup_resource", "read_readme", "search_web", "submit_result"]);
  for (const file of README_FILES) assert.match(await readFile(join(cwd, file), "utf8"), /new\.example/);
  const entry = JSON.parse(await readFile(join(cwd, "data/catalog-status.json"), "utf8")).resources.find(r => r.url === url);
  assert.deepEqual([entry.location, entry.review_issue], ["shortlist", "https://github.com/o/r/issues/1"]);
});

test("test_claude_failure_writes_nothing: a refusal after an accepted submission", async t => {
  const { requests, run, assertUnchanged } = await setup(t, { finalReason: "refusal" });
  await assert.rejects(run({ approved: true }), { message: "Claude response failed: refusal" });
  assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /accepted/);
  await assertUnchanged();
});

test("a held review through Claude returns a recommendation and writes nothing", async t => {
  const { run, assertUnchanged } = await setup(t, { submitted: facts });
  const review = await run({ heldReview: true });
  assert.equal(review.decision, "evidence_required");
  assert.ok(review.gaps.includes("primary"));
  await assertUnchanged();
});

for (const finalReason of ["end_turn", "refusal"]) {
  test(`test_secrets_absent: logs and job summary after ${finalReason}`, async t => {
    const { run, captured } = await setup(t, { finalReason });
    await run({ approved: true }).catch(error => console.error(error.stack));
    const text = await captured();
    assert.match(text, /Usage: /);
    assert.match(text, /estimate, not billed amount/);
    for (const secret of [IDENTITY_TOKEN, ACCESS_TOKEN, "request-token-secret"]) assert.ok(!text.includes(secret), `leaked ${secret}`);
  });
}
