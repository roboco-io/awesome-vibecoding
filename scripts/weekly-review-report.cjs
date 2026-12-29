// Loaded by actions/github-script. Only numeric GitHub identifiers enter the summary.
const workflows = [
  ["Automatic processing", "auto-process-issue.yml"],
  ["Manual decisions", "issue-approval.yml"],
  ["AI reassessment", "reassess.yml"],
];

function links(base, ids) {
  const shown = ids.slice(0, 20).map(id => `[#${id}](${base}/${id})`);
  if (ids.length > shown.length) shown.push(`+ ${ids.length - shown.length} more`);
  return shown.join(", ") || "—";
}

async function weeklyReport(github, repo, now = new Date()) {
  const start = new Date(now.getTime() - 7 * 86400000);
  const since = start.toISOString();
  const within = date => Date.parse(date) >= start.getTime() && Date.parse(date) < now.getTime();
  const base = `https://github.com/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
  const params = { ...repo, per_page: 100 };
  const [closed, open, ...runs] = await Promise.all([
    github.paginate(github.rest.issues.listForRepo, { ...params, state: "closed", since }),
    github.paginate(github.rest.issues.listForRepo, { ...params, state: "open" }),
    ...workflows.map(([, workflow_id]) => github.paginate(github.rest.actions.listWorkflowRuns, {
      ...params, workflow_id, created: `>=${since}`,
    })),
  ]);
  const issues = new Map([...closed, ...open].filter(i => !i.pull_request && Number.isSafeInteger(i.number))
    .map(issue => [issue.number, issue]));
  const activity = { New: [], Completed: [], "Rejected (not planned)": [], "Timed out": [], "Duplicate or invalid": [], "Other closure": [] };
  const queue = { "Awaiting author": [], "Awaiting maintainer": [], "Other open": [] };
  for (const issue of issues.values()) {
    const labels = new Set(issue.labels.map(l => l.name));
    if (within(issue.created_at)) activity.New.push(issue.number);
    if (issue.state === "open") {
      const group = labels.has("awaiting-author") ? "Awaiting author"
        : labels.has("needs-review") ? "Awaiting maintainer" : "Other open";
      queue[group].push(issue.number);
    } else if (within(issue.closed_at)) {
      const group = labels.has("review-expired") ? "Timed out"
        : labels.has("duplicate") || labels.has("invalid") ? "Duplicate or invalid"
        : issue.state_reason === "completed" ? "Completed"
        : issue.state_reason === "not_planned" || labels.has("rejected") ? "Rejected (not planned)"
        : "Other closure";
      activity[group].push(issue.number);
    }
  }

  const lines = ["# Weekly issue review", "", `Seven days from ${since} up to ${now.toISOString()} (UTC).`,
    "New issues can also appear under closures. Closure counts use the latest state and close date. Pull requests are excluded.", ""];
  for (const [title, groups] of [["Activity", activity], ["Open now", queue]]) {
    lines.push(`## ${title}`, "", "| Group | Count | Issues |", "|---|---:|---|");
    for (const [label, ids] of Object.entries(groups)) {
      lines.push(`| ${label} | ${ids.length} | ${links(base + "/issues", ids.sort((a, b) => a - b))} |`);
    }
    lines.push("");
  }

  lines.push("## Review workflows", "", "Counts show workflow runs created during the week. One batch can cover several issues.",
    "", "| Workflow | Success | Failure or timeout | Other or pending | Failed runs |", "|---|---:|---:|---:|---|");
  for (const [index, [title, file]] of workflows.entries()) {
    const recent = new Map(runs[index].filter(run => Number.isSafeInteger(run.id) && within(run.created_at))
      .map(run => [run.id, run.conclusion]));
    const successes = [...recent.values()].filter(c => c === "success").length;
    const failed = [...recent].filter(([, c]) => c === "failure" || c === "timed_out").map(([id]) => id);
    lines.push(`| [${title}](${base}/actions/workflows/${file}) | ${successes} | ${failed.length} | ${recent.size - successes - failed.length} | ${links(base + "/actions/runs", failed)} |`);
  }
  if (runs.some(rows => rows.length >= 1000)) lines.push("", "GitHub can limit filtered run listings to 1,000 results per workflow. Check the linked workflows for additional runs.");
  return lines.join("\n") + "\n";
}

module.exports = { weeklyReport };
