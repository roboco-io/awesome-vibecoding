import { Type } from "typebox";
import { normalizeResourceUrl } from "./catalog-status.mjs";
import { CURATION_CHECKS } from "./curation.mjs";
import { SECURITY_FLAGS, isIndependentHost, isIndependentSource } from "./registration-policy.mjs";

const choices = values => Type.Union(values.map(value => Type.Literal(value)));
const verdicts = names => Type.Object(Object.fromEntries(names.map(name => [name, choices(["yes", "no", "unknown"])])));
export const reviewSchema = Type.Object({
  checks: verdicts(CURATION_CHECKS),
  risks: verdicts(SECURITY_FLAGS),
  context: choices(["incidental", "own_service", "local", "none", "sensitive", "unknown"]),
  editorial: choices(["standard", "directory", "affiliate", "replacement", "unknown"]),
  exclusion: choices(["none", "retired", "duplicate", "out_of_scope", "deceptive"]),
  primary: Type.String(), independent: Type.String(),
  reason: Type.String({ minLength: 10, maxLength: 900 }),
  next: Type.String({ minLength: 5, maxLength: 400 }),
}, { additionalProperties: false });

function publicLink(value) {
  try {
    const u = new URL(value);
    return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password;
  } catch { return false; }
}

// Only recommendations. This object is deliberately incompatible with a publication proposal.
export function decideReview(facts, { requiredUrl, searched, fetched, priorRisks, policy, signals }) {
  const { checks, risks, context, editorial, exclusion, primary, independent } = facts;
  const flags = SECURITY_FLAGS.filter(key => priorRisks.includes(key) || risks[key] === "yes");
  const gaps = [];
  if (primary !== requiredUrl || !publicLink(primary) || !fetched.has(primary)) gaps.push("primary");
  if (!publicLink(independent) || normalizeResourceUrl(independent) === normalizeResourceUrl(requiredUrl)
    || !((searched.has(independent) && isIndependentSource(independent, requiredUrl, policy))
      || (fetched.has(independent) && isIndependentHost(independent, policy)))) gaps.push("independent");
  for (const key of CURATION_CHECKS) if (checks[key] !== "yes") gaps.push(key);
  for (const key of SECURITY_FLAGS) if (!["yes", "no"].includes(risks[key])) gaps.push(key);
  if (editorial === "unknown") gaps.push("editorial");
  if (context === "unknown" || (signals.length && context === "none")) gaps.push("context");
  const confirmed = { retired: "not_sunsetting", duplicate: "distinct", out_of_scope: "relevant", deceptive: "transparent" };
  const blocked = flags.some(key => key === "storesThirdPartyCredentials" || key === "relaysCredentials");
  let decision;
  if (blocked) decision = "audit_required";
  else if (flags.length || context === "sensitive") decision = "permission_review";
  else if (exclusion !== "none" && checks[confirmed[exclusion]] === "no"
    && !gaps.includes("primary") && !gaps.includes("independent")) decision = "recommend_decline";
  else if (gaps.length || exclusion !== "none") decision = "evidence_required";
  else if (editorial !== "standard") decision = "editorial_review";
  else decision = "recommend_listing";
  return { decision, flags, gaps, signals: [...new Set(signals.map(s => s.signal))],
    facts: { ...facts, primary: gaps.includes("primary") ? "" : primary, independent: gaps.includes("independent") ? "" : independent } };
}

export function reviewSummary(number, review) {
  const { decision, flags, gaps, signals, facts } = review;
  const safe = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const fields = { flags, gaps, signals, context: facts.context, editorial: facts.editorial,
    reason: facts.reason, next: facts.next, primary: facts.primary, independent: facts.independent };
  return `### #${Number(number)} · ${decision}\n\n<pre>${safe(JSON.stringify(fields, null, 2))}</pre>\n`;
}
