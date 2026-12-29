// Only bot-authored requests carrying this marker can start an inactivity clock.
const day = 86400000;
const requestMarker = "<!-- submission-evidence:v1 -->";
const fromBot = c => c.user?.login === "github-actions[bot]";
const has = (issue, label) => issue.labels.some(l => l.name === label);
const after = (comment, earlier) => BigInt(comment.id) > BigInt(earlier.id);
const marker = (kind, id) => `<!-- submission-${kind}:${id} -->`;

function plan(issue, comments, now, { request, edited = false } = {}) {
  if (issue.pull_request || !has(issue, "needs-review")) return "ignore";
  const open = issue.state === "open";
  const start = comments.findLast(c => fromBot(c) && c.body?.startsWith(requestMarker));
  if (request) {
    if (!open || start || has(issue, "awaiting-author") || has(issue, "review-expired")) return "ignore";
    return issue.updated_at === request.updatedAt ? "request" : "changed";
  }
  if (!start) return "ignore";
  const later = comments.filter(c => after(c, start));
  const posted = kind => later.find(c => fromBot(c) && c.body?.startsWith(marker(kind, start.id)));
  const answered = edited || later.some(c => c.user?.id === issue.user.id && c.body?.trim() && !c.body.trim().startsWith("/"));
  if (!open) {
    if (!has(issue, "review-expired") || !posted("expired") || issue.state_reason !== "not_planned"
        || issue.closed_by?.login !== "github-actions[bot]") return "ignore";
    return answered ? "reopen" : "ignore";
  }
  if (!has(issue, "awaiting-author")) return "ignore";
  if (answered) return "reply";
  if (later.some(c => ["OWNER", "MEMBER", "COLLABORATOR"].includes(c.author_association) && !fromBot(c))) return "maintainer";
  const elapsed = now - Date.parse(start.created_at);
  const reminder = posted("reminder");
  if (!reminder) return elapsed >= 14 * day ? "remind" : "wait";
  // A delayed schedule must never send a reminder and immediately close the issue.
  return elapsed >= 30 * day && now - Date.parse(reminder.created_at) >= day ? "expire" : "wait";
}

async function lifecycle(github, context, core, raw, now = Date.now()) {
  const api = github.rest.issues;
  const { repo, payload, eventName } = context;
  const batch = eventName === "workflow_dispatch" ? JSON.parse(raw || "{}") : {};
  const ids = Object.keys(batch);
  if (ids.length > 100 || ids.some(k => !/^[1-9]\d*$/.test(k) || typeof batch[k]?.question !== "string"
      || !batch[k].question.trim() || batch[k].question.length > 1500 || !batch[k].updatedAt))
    throw Error("Expected at most 100 issue numbers with question and updatedAt");
  const issues = payload.issue ? [payload.issue.number] : ids.length ? ids.map(Number)
    : (await github.paginate(api.listForRepo, { ...repo, state: "open", labels: "awaiting-author", per_page: 100 }))
      .filter(i => !i.pull_request).map(i => i.number);
  const results = [];
  const review = [];
  for (const number of issues) {
    const params = { ...repo, issue_number: number };
    const request = batch[number];
    const get = async () => (await api.get(params)).data;
    const list = () => github.paginate(api.listComments, { ...params, per_page: 100 });
    const post = body => api.createComment({ ...params, body });
    const add = label => api.addLabels({ ...params, labels: [label] });
    const remove = async name => {
      try { await api.removeLabel({ ...params, name }); } catch (e) { if (e.status !== 404) throw e; }
    };
    const issue = await get();
    if (issue.pull_request) continue;
    const comments = await list();
    const start = comments.findLast(c => fromBot(c) && c.body?.startsWith(requestMarker));
    const edited = eventName === "issues" && payload.changes?.body && payload.sender.id === issue.user.id;
    const action = plan(issue, comments, now, { request, edited });
    results.push(`- #${number} · ${action}`);
    if (action === "request") {
      await add("awaiting-author");
      try {
        await post(`${requestMarker}\nThanks for the submission. ${request.question}\n\nPlease reply here with public information only. Do not post keys, tokens or private records. We send one reminder after 14 days and close unanswered requests after 30 days. You can reply later to reopen the review.`);
      } catch (e) { await remove("awaiting-author"); throw e; }
    } else if (action === "remind") {
      await post(`${marker("reminder", start.id)}\nA quick reminder about [the requested information](${start.html_url}). Please reply with public evidence when available. Unanswered requests close 30 days after the original request and can be reopened by replying.`);
    } else if (action === "expire") {
      const fresh = await get();
      if (fresh.updated_at !== issue.updated_at || plan(fresh, await list(), now) !== "expire") continue;
      await api.update({ ...params, state: "closed", state_reason: "not_planned" });
      await add("review-expired");
      await remove("awaiting-author");
      await post(`${marker("expired", start.id)}\nClosing after 30 days without a response to [the evidence request](${start.html_url}). This is not a rejection. Reply with the missing information to reopen the review.`);
    } else if (["reopen", "reply", "maintainer"].includes(action)) {
      if (action === "reopen") {
        await api.update({ ...params, state: "open" });
        await remove("review-expired");
      }
      await remove("awaiting-author");
      if (action !== "maintainer") review.push(number);
    }
  }
  core.setOutput("numbers", JSON.stringify(review));
  await core.summary.addHeading("Submission follow-up").addRaw(results.join("\n") || "No pending requests.").write();
}

module.exports = { plan, lifecycle, requestMarker, marker };
