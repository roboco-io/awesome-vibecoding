import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { parse } from "yaml";
import { links, README_FILES } from "./lib/readme-updates.mjs";

const workflow = async name => parse(await readFile(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8"));

test("workflow comments treat issue and model strings as data, never JavaScript", async () => {
  const data = await workflow("auto-process-issue");
  const steps = data.jobs["validate-and-process"].steps.filter(step => step.uses?.startsWith("actions/github-script") && (step.env?.REASON || step.env?.RESOURCE_URL));
  assert.equal(steps.length, 5);
  for (const step of steps) {
    const comments = [];
    const payload = "https://example.invalid/${globalThis.marker=1}`";
    const context = vm.createContext({
      marker: 0, require: name => name === "fs" ? { readFileSync: file => `comment from ${file}` } : assert.fail(name), process: { env: { REASON: payload, RESOURCE_URL: payload, HTTP_CODE: "000", COMMENT_FILE: "/tmp/c.md" } },
      context: { repo: { owner: "owner", repo: "repo" }, issue: { number: 1 } },
      github: { rest: { issues: { createComment: async value => comments.push(value.body), update: async () => {}, addLabels: async () => {} } } },
    });
    assert.doesNotMatch(step.with.script, /\$\{\{\s*steps\./);
    await vm.runInContext(`(async () => {${step.with.script}})()`, context);
    assert.equal(context.marker, 0);
    assert.ok(comments.some(comment => comment.includes(payload) || comment.includes("comment from /tmp/c.md")));
  }
});

test("issue workflows commit every managed catalog file", async () => {
  for (const name of ["auto-process-issue", "issue-approval"]) {
    const data = await workflow(name);
    const commit = Object.values(data.jobs).flatMap(job => job.steps).find(step => step.id === "commit");
    assert.ok(commit.run.includes("git add README.md README.ko.md README.ja.md docs/verified-catalog.md docs/catalog-history.md data/catalog-status.json"), name);
    assert.equal(commit.env.PLACEMENT, "${{ steps.pi.outputs.placement }}");
    assert.equal(commit.env.REPLACED, "${{ steps.pi.outputs.replaced }}");
    for (const subject of ["Add resource", "Add extended resource", "Replace resource"]) assert.ok(commit.run.includes(`SUBJECT="${subject}"`), `${name}: ${subject}`);
  }
});

test("issue comments come from the generated comment file", async () => {
  for (const [name, stepNames] of [["auto-process-issue", ["Reject - Quality check failed", "Request maintainer review - Uncertain", "Comment on issue"]], ["issue-approval", ["Post review result", "Close issue on success"]]]) {
    const steps = Object.values((await workflow(name)).jobs).flatMap(job => job.steps);
    for (const stepName of stepNames) {
      const step = steps.find(item => item.name === stepName);
      assert.ok(step, `${name}: ${stepName}`);
      assert.equal(step.env.COMMENT_FILE, "${{ steps.pi.outputs.comment_file }}");
      assert.match(step.with.script, /fs\.readFileSync\(process\.env\.COMMENT_FILE, 'utf8'\)/);
    }
  }
});

test("uncertain comment appends only the maintainer mention, not a second approve hint", async () => {
  const step = (await workflow("auto-process-issue")).jobs["validate-and-process"].steps.find(item => item.name === "Request maintainer review - Uncertain");
  const comments = [];
  const context = vm.createContext({
    require: () => ({ readFileSync: () => "generated" }), process: { env: { COMMENT_FILE: "/tmp/c.md" } },
    context: { repo: { owner: "o", repo: "r" }, issue: { number: 1 } },
    github: { rest: { issues: { createComment: async value => comments.push(value.body), addLabels: async () => {} } } },
  });
  await vm.runInContext(`(async () => {${step.with.script}})()`, context);
  assert.equal(comments[0], "generated\n\n@serithemage Could you take a look?");
  assert.doesNotMatch(comments[0].slice("generated".length), /\/approve/);
});

test("all automation entrypoints use registered organization secrets and preserve queued runs", async () => {
  for (const name of ["weekly-update", "auto-process-issue", "issue-approval"]) {
    const data = await workflow(name);
    assert.equal(data.concurrency.queue, "max");
    assert.equal(data.concurrency["cancel-in-progress"], false);
    const steps = Object.values(data.jobs).flatMap(job => job.steps);
    // A queued run's event SHA can predate the prior run's catalog commit.
    assert.equal(steps.find(step => step.uses?.startsWith("actions/checkout@")).with.ref, "main");
    const agent = steps.find(step => /^node scripts\//.test(step.run || ""));
    assert.ok(agent, `${name}: missing agent entrypoint`);
    for (const key of ["DEEPSEEK_API_KEY", "KIMI_API_KEY", "DASHSCOPE_API_KEY", "EXA_API_KEY"]) assert.equal(agent.env[key], `\${{ secrets.${key} }}`);
    assert.equal(agent.env.AI_PROVIDER, "${{ vars.AI_PROVIDER || 'claude' }}");
    assert.doesNotMatch(JSON.stringify(data), /ANTHROPIC_API_KEY|PERPLEXITY_API_KEY|Claude Code/);
  }
});

test("README translations contain the same external links in the same order", async () => {
  const texts = await Promise.all(README_FILES.map(file => readFile(new URL(`../${file}`, import.meta.url), "utf8")));
  const urls = text => [...text.matchAll(/\]\((https?:\/\/[^\s)]+)\)/g)].map(match => match[1]);
  for (const text of texts.slice(1)) {
    assert.deepEqual(urls(text), urls(texts[0]));
    assert.deepEqual(links(text), links(texts[0]));
  }
});

test("HTTP and transport timeouts leave issues open for review", async t => {
  const data = await workflow("auto-process-issue");
  const script = data.jobs["validate-and-process"].steps.find(step => step.id === "validate").run;
  const httpCheck = script.slice(script.indexOf("# Check if URL is reachable"), script.indexOf("# Check for duplicates"));
  const dir = await mkdtemp(join(tmpdir(), "pi-http-check-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  for (const [code, exit] of [["408", "0"], ["200", "28"], ["503", "0"], ["000", "6"]]) {
    await writeFile(output, "");
    const run = spawnSync("bash", ["-e", "-c", 'curl() { printf "%s" "$TEST_HTTP_CODE"; return "$TEST_CURL_EXIT"; }\n' + httpCheck], {
      env: { PATH: process.env.PATH, TEST_HTTP_CODE: code, TEST_CURL_EXIT: exit, URL: "https://example.invalid/", GITHUB_OUTPUT: output },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(await readFile(output, "utf8"), /status=needs_review/, `${code}/${exit} must not reject an issue`);
  }
});

test("rejected suggestions close as not planned and accepted additions close as completed", async () => {
  let checked = 0;
  for (const name of ["auto-process-issue", "issue-approval"]) {
    const data = await workflow(name);
    for (const [jobName, job] of Object.entries(data.jobs)) {
      for (const step of job.steps) {
        const script = step.with?.script;
        if (!script?.includes("state: 'closed'")) continue;
        const updates = [];
        const context = vm.createContext({
          require: () => ({ readFileSync: () => "comment" }),
          process: { env: { REASON: "Out of scope", RESOURCE_URL: "https://example.invalid/", HTTP_CODE: "404", COMMENT_FILE: "/tmp/c.md" } },
          context: { repo: { owner: "owner", repo: "repo" }, issue: { number: 1 }, payload: { issue: { number: 1 }, comment: { body: "/reject Out of scope" } } },
          github: { rest: { issues: { createComment: async () => {}, removeLabel: async () => {}, update: async value => updates.push(value) } } },
        });
        await vm.runInContext(`(async () => {${script.replace("${{ steps.validate.outputs.body_len }}", "5001")}})()`, context);
        assert.equal(updates.length, 1);
        const rejected = step.name.startsWith("Reject") || jobName === "handle-reject";
        assert.equal(updates[0].state_reason, rejected ? "not_planned" : "completed", `${name}: ${step.name}`);
        checked++;
      }
    }
  }
  assert.equal(checked, 8);
});

test("issue prompts describe placement, replacement and manual reasons", async () => {
  const policy = JSON.parse(await readFile(new URL("../data/registration-policy.json", import.meta.url), "utf8"));
  for (const name of ["issue-auto-process", "issue-approval"]) {
    const prompt = await readFile(new URL(`../.github/prompts/${name}.md`, import.meta.url), "utf8");
    for (const word of [...policy.manualReasons, ...policy.scoreItems, "placement", "fetch_page", "90 days", "outgoingUrl", "categoryScores", "listed_on", "security", "storesThirdPartyCredentials", "relaysCredentials", "handlesPayments", "executesRemoteCommands", "officialVendor", "security signal", "verifiedVendors", "acceptedAuditStandards", "hosted credential vault", "Live repository facts", "stale"]) assert.ok(prompt.includes(word), `${name} must mention ${word}`);
  }
});

test("a submitter reply to a held issue triggers a capped re-review through env data", async () => {
  const data = await workflow("auto-process-issue");
  assert.deepEqual(data.on.issue_comment.types, ["created"]);
  const job = data.jobs["validate-and-process"];
  const condition = job.if;
  assert.match(condition, /github\.event_name == 'issues'/);
  assert.match(condition, /github\.event_name == 'issue_comment'/);
  assert.match(condition, /github\.event\.comment\.user\.login == github\.event\.issue\.user\.login/);
  assert.match(condition, /contains\(github\.event\.issue\.labels\.\*\.name, 'needs-review'\)/);
  assert.match(condition, /github\.event\.issue\.pull_request == null/);
  assert.match(condition, /github\.event\.issue\.state == 'open'/);
  assert.match(condition, /!startsWith\(github\.event\.comment\.body, '\/'\)/);
  const gate = job.steps.find(step => step.id === "followup");
  assert.ok(gate, "followup gate step");
  assert.match(gate.if, /issue_comment/);
  assert.match(gate.with.script, /<!-- followup-rerun -->/);
  assert.match(gate.with.script, />= 2/);
  const run = async (comments, body = "fixed") => {
    const posted = [], outputs = {};
    const context = vm.createContext({
      process: { env: { FOLLOWUP_COMMENT: body } }, core: { setOutput: (key, value) => outputs[key] = value },
      context: { repo: { owner: "o", repo: "r" }, issue: { number: 1 } },
      github: { paginate: async () => comments.map(text => ({ body: text })), rest: { issues: { listComments: {}, createComment: async value => posted.push(value.body) } } },
    });
    await vm.runInContext(`(async () => {${gate.with.script}})()`, context);
    return { posted, outputs };
  };
  const marker = "<!-- followup-rerun -->\nx";
  let result = await run([marker]);
  assert.equal(result.posted.length, 1);
  assert.match(result.posted[0], /^<!-- followup-rerun -->\nThe submitter replied, so this request is being reviewed again with the reply included\./);
  assert.equal(result.outputs.proceed, "true");
  result = await run([marker, marker]);
  assert.deepEqual(result.posted, []);
  assert.equal(result.outputs.proceed, "false");
  result = await run([], "x".repeat(2001));
  assert.deepEqual(result.posted, []);
  assert.equal(result.outputs.proceed, "false");
  for (const step of job.steps.filter(item => item.name === "Checkout repository" || item.id === "validate" || item.name === "Request review after failure")) assert.match(step.if, /steps\.followup\.outputs\.proceed != 'false'/, step.name);
  const pi = job.steps.find(step => step.id === "pi");
  assert.equal(pi.env.FOLLOWUP_COMMENT, "${{ github.event.comment.body }}");
  assert.equal(pi.env.GITHUB_TOKEN, "${{ github.token }}");
  assert.doesNotMatch(job.steps.map(step => step.run || "").join("\n"), /github\.event\.comment\.body/);
  assert.equal((await workflow("issue-approval")).jobs["handle-approve"].steps.find(step => step.id === "pi").env.GITHUB_TOKEN, "${{ github.token }}");
});

test("review queue reports are read-only and never infer omitted evidence", async () => {
  const data = await workflow("review-queue");
  assert.deepEqual(data.permissions, { contents: "read", issues: "read" });
  const { reviewQueueItem } = await import("./review-queue.mjs");
  const policy = { securitySignals: ["api key", "credential", "vault"] };
  const url = "https://example.org/";
  const issue = { title: "Example", body: url + "\nNo API key required.", comments: [] };
  assert.equal(reviewQueueItem(issue, policy), "Missing automation response");
  assert.equal(reviewQueueItem({ ...issue, labels: [{ name: "awaiting-author" }] }, policy), "Awaiting submitter evidence");
  issue.comments.push({ author: { login: "github-actions" }, body: [
    "## 🤔 Needs maintainer review — Security-sensitive third-party tool",
    "| Security signal | Found in |", "|---|---|", "| api key | issue |", `| credential | ${url} |`,
  ].join("\n") });
  assert.equal(reviewQueueItem(issue, policy), "Needs source refresh");
  assert.equal(reviewQueueItem(issue, policy, { [url]: "Intro" }), "Needs source refresh");
  assert.equal(reviewQueueItem(issue, policy, { [url]: "Checks wildcard CORS with credentials." }), "Reassess incidental matches");
  assert.equal(reviewQueueItem(issue, policy, { [url]: "Checks wildcard CORS with credentials. Hosted vault." }), "Unresolved signal");
  issue.comments.push({ author: { login: "submitter" }, body: "Correction" });
  assert.equal(reviewQueueItem(issue, policy), "Follow-up pending");
});

test("bulk reassessment isolates open issues and uses the unapproved path", async () => {
  const data = await workflow("reassess");
  assert.deepEqual(data.on.schedule, [{ cron: "37 0 * * *" }]);
  assert.equal(data.on.workflow_dispatch.inputs.numbers.required, false);
  assert.deepEqual(data.permissions, { contents: "read", issues: "read" });
  assert.equal(data.jobs.select.if, "github.ref == 'refs/heads/main'");
  const { steps } = data.jobs.review;
  assert.equal(steps[0].with["persist-credentials"], false);
  const load = steps.find(step => step.id === "issue").with.script;
  assert.match(load, /data.pull_request .*data.state !== 'open'/);
  assert.match(load, /c.user\?\.id === data.user.id/);
  assert.equal(steps.find(step => step.id === "pi").run, "node scripts/auto-process-issue.mjs");
  assert.doesNotMatch(JSON.stringify(steps), /git push|issue-approval|createComment/);
});

test("daily review uses the last successful scheduled start and ignores PRs, closed and unchanged issues", async () => {
  const { jobs } = await workflow("reassess");
  assert.deepEqual(jobs.select.permissions, { actions: "read", issues: "read" });
  assert.match(jobs.review.if, /numbers != '\[\]'/);
  assert.match(jobs.review.if, /inputs.numbers != ''/);
  const script = jobs.select.steps.find(step => step.id === "daily").with.script;
  const until = "2026-12-29T00:37:00Z";
  for (const last of [null, "2026-12-25T00:37:00Z"]) {
    const since = last || "2026-12-28T00:37:00Z";
    const summary = { addHeading: () => summary, addRaw: () => summary, addEOL: () => summary, write() {} };
    let output;
    const core = { summary, setOutput(key, value) { output = value; } };
    const rest = { actions: {
      getWorkflowRun: async () => ({ data: { created_at: until } }),
      listWorkflowRuns: async opts => {
        assert.equal(opts.event, "schedule");
        assert.equal(opts.status, "success");
        return { data: { workflow_runs: last ? [{ created_at: last }] : [] } };
      },
    }, issues: {} };
    const item = { number: 12, updated_at: until, body: "https://example.com", labels: [] };
    let items = [item, item, { ...item, number: 9, labels: [{ name: "awaiting-author" }, { name: "needs-review" }] }, { ...item, number: 8, updated_at: since }, { ...item, number: 2, pull_request: {} },
      { ...item, number: 3, updated_at: "2026-12-30T00:00:00Z" }, { ...item, number: 4, body: "question" },
      { ...item, number: 7, body: "", labels: [{ name: "needs-review" }] }];
    const github = { rest, paginate: async (_, opts) => {
      assert.equal(opts.state, "open");
      assert.equal(opts.since, since);
      return items;
    } };
    const run = () => vm.runInNewContext(`(async () => {${script}})()`, { core, github, context: {} });
    await run();
    assert.equal(output, "[7,12]");
    items = [];
    await run();
    assert.equal(output, "[]");
  }
});

const AGENT_JOBS = [["weekly-update", "update-readme"], ["auto-process-issue", "validate-and-process"], ["issue-approval", "handle-approve"], ["reassess", "review"]];
const ALL_WORKFLOWS = (await readdir(new URL("../.github/workflows/", import.meta.url))).filter(file => /\.ya?ml$/.test(file));

test("test_id_token_scope: only the agent jobs and the reassess caller may mint an identity token", async () => {
  const granted = [];
  for (const file of ALL_WORKFLOWS) {
    const data = await workflow(file.replace(/\.yml$/, ""));
    assert.notEqual(data.permissions?.["id-token"], "write", `${file}: workflow level`);
    assert.notEqual(data.permissions, "write-all", file);
    for (const [name, job] of Object.entries(data.jobs)) {
      assert.notEqual(job.permissions, "write-all", `${file}: ${name}`);
      if (job.permissions?.["id-token"] === "write") granted.push(`${file.replace(/\.yml$/, "")}/${name}`);
    }
  }
  const expected = [...AGENT_JOBS.map(([file, job]) => `${file}/${job}`), "review-lifecycle/reassess"];
  assert.deepEqual(granted.sort(), expected.sort());
});

test("agent jobs keep the permissions they already used", async () => {
  const expected = {
    "weekly-update/update-readme": { contents: "write", "id-token": "write" },
    "auto-process-issue/validate-and-process": { contents: "write", issues: "write", "id-token": "write" },
    "issue-approval/handle-approve": { contents: "write", issues: "write", "id-token": "write" },
    "reassess/review": { contents: "read", issues: "read", "id-token": "write" },
    "review-lifecycle/reassess": { contents: "read", issues: "read", actions: "read", "id-token": "write" },
  };
  for (const [key, permissions] of Object.entries(expected)) {
    const [file, job] = key.split("/");
    assert.deepEqual((await workflow(file)).jobs[job].permissions, permissions, key);
  }
});

test("test_no_api_key: no workflow mentions ANTHROPIC_API_KEY", async () => {
  for (const file of ALL_WORKFLOWS) {
    assert.doesNotMatch(await readFile(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"), /ANTHROPIC_API_KEY/, file);
  }
});

test("each agent step defaults to Claude with workload identity variables", async () => {
  for (const [file, job] of AGENT_JOBS) {
    const agent = (await workflow(file)).jobs[job].steps.find(step => /^node scripts\//.test(step.run || ""));
    assert.equal(agent.env.AI_PROVIDER, "${{ vars.AI_PROVIDER || 'claude' }}", file);
    assert.equal(agent.env.AI_EFFORT, "${{ vars.AI_EFFORT }}", file);
    for (const name of ["ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID", "ANTHROPIC_SERVICE_ACCOUNT_ID", "ANTHROPIC_WORKSPACE_ID"]) {
      assert.equal(agent.env[name], `\${{ vars.${name} }}`, `${file}: ${name}`);
    }
    for (const key of ["DEEPSEEK_API_KEY", "KIMI_API_KEY", "DASHSCOPE_API_KEY", "EXA_API_KEY"]) assert.equal(agent.env[key], `\${{ secrets.${key} }}`, file);
  }
});
