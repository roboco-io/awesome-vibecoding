// Read-only triage. Never fetch URLs from submissions or infer missing page text.
import { readFile } from "node:fs/promises";
import { findSecuritySignals, loadRegistrationPolicy, SECURITY_FLAGS } from "./lib/registration-policy.mjs";

export function reviewQueueItem(issue, policy, pages = {}) {
  const { comments, title, body, author } = issue;
  if (issue.labels?.some(l => l.name === "awaiting-author")) return "Awaiting submitter evidence";
  const bot = comments.findLast(c => c.author?.login === "github-actions");
  if (!bot) return "Missing automation response";
  if (comments.at(-1) !== bot) return "Follow-up pending";
  if (!bot.body.startsWith("## 🤔 Needs maintainer review — Security-sensitive")) return "Other review";
  if (SECURITY_FLAGS.some(flag => bot.body.includes(`| ${flag} | yes |`))) return "Recorded high risk";

  const replies = comments.filter(c => author?.login && c.author?.login === author.login);
  const sources = [{ source: "issue", text: [title, body, ...replies.map(c => c.body)].join("\n") },
    ...Object.entries(pages).map(([source, text]) => ({ source, text }))];
  const findings = findSecuritySignals(policy.securitySignals, sources);
  if (findings.some(f => !f.context)) return "Unresolved signal";
  const table = bot.body.split("| Security signal | Found in |")[1]?.split("\n\n")[0];
  const rows = table?.trim().split("\n").slice(1) ?? [];
  const url = body.match(/https?:\/\/[^\s)>]+/i)?.[0];
  if (!rows.length || !pages[url]?.trim() || rows.some(row => {
    const [, signal, source] = row.split("|").map(s => s.trim());
    return !findings.some(f => f.signal === signal && f.source === source);
  })) return "Needs source refresh";
  return "Reassess incidental matches";
}

if (import.meta.main) {
  const policy = await loadRegistrationPolicy();
  const issues = JSON.parse(await readFile(process.argv[2], "utf8"));
  const snapshots = process.argv[3] ? JSON.parse(await readFile(process.argv[3], "utf8")) : {};
  const groups = Object.groupBy(issues, issue => reviewQueueItem(issue, policy, snapshots[issue.number]));
  console.log(`## Open issues (${issues.length})\n\nRead-only triage. Reassessment requires a fresh review of all risk flags and evidence.\n`);
  for (const [label, group] of Object.entries(groups)) {
    console.log(`- ${label} (${group.length}) — ${group.map(i => "#" + Number(i.number)).join(", ")}`);
  }
}
