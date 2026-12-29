import { readFile } from "node:fs/promises";

const NUMBERS = ["protectionDays", "scoreTtlDays", "maxSearches", "maxFetches"];
const LISTS = ["scoreItems", "disqualifications", "approvalOnlyDisqualifications", "manualReasons", "independentHosts", "securitySignals", "acceptedAuditStandards"];
const DAY_MS = 86400000;

export async function loadRegistrationPolicy() {
  return validateRegistrationPolicy(JSON.parse(await readFile(new URL("../../data/registration-policy.json", import.meta.url), "utf8")));
}

export function validateRegistrationPolicy(policy) {
  const bad = NUMBERS.some(key => !Number.isInteger(policy[key]) || policy[key] <= 0)
    || LISTS.some(key => !Array.isArray(policy[key]) || !policy[key].length || policy[key].some(item => typeof item !== "string" || !item));
  if (bad || !Array.isArray(policy.verifiedVendors) || policy.verifiedVendors.some(item => typeof item !== "string" || !item || item !== item.toLowerCase())) throw new Error("Invalid registration policy");
  return policy;
}

export function scoreTotal(scores, policy) {
  const keys = Object.keys(scores || {});
  if (keys.length !== policy.scoreItems.length || !policy.scoreItems.every(key => keys.includes(key))) throw new Error(`Scores must contain exactly: ${policy.scoreItems.join(", ")}`);
  for (const key of keys) if (![0, 1, 2].includes(scores[key])) throw new Error(`Score ${key} must be an integer 0-2`);
  return keys.reduce((sum, key) => sum + scores[key], 0);
}

const daysSince = (from, today) => (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;
const within = (from, today, days) => Boolean(from) && daysSince(from, today) < days;

export const isProtected = (entry, today, policy) => within(entry.listed_on, today, policy.protectionDays);
export const isScoreFresh = (entry, today, policy) => within(entry.scored_on, today, policy.scoreTtlDays);

export const sourceHost = value => new URL(value).hostname.toLowerCase().replace(/^www\./, "");
export const isIndependentHost = (url, policy) => policy.independentHosts.includes(sourceHost(url));

export function isIndependentSource(url, submittedUrl, policy) {
  const [source, submitted] = [sourceHost(url), sourceHost(submittedUrl)];
  if (policy.independentHosts.includes(source)) return true;
  return source !== submitted && !source.endsWith(`.${submitted}`) && !submitted.endsWith(`.${source}`);
}

export const SECURITY_FLAGS = ["storesThirdPartyCredentials", "relaysCredentials", "handlesPayments", "executesRemoteCommands"];

export function isVerifiedVendor(url, verifiedVendors = []) {
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  const host = parsed.hostname.toLowerCase();
  const owner = parsed.pathname.split("/")[1]?.toLowerCase();
  return verifiedVendors.some(entry => {
    const [vendorHost, vendorOwner] = entry.split("/");
    return vendorOwner ? host === vendorHost && owner === vendorOwner : host === vendorHost || host.endsWith(`.${vendorHost}`);
  });
}

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Only downgrade a source when EVERY occurrence has an explicit, narrow context.
// Never return snippets from untrusted pages: they can contain secrets or mentions.
function incidentalContext(signal, text, match, learning) {
  const before = text.slice(Math.max(0, match.index - 100), match.index);
  const after = text.slice(match.index + match[0].length, match.index + match[0].length + 100);
  if (signal === "api key" && /\bno (?:model[ /]|(?:(?:packages?|account|model|subscription),? ){1,4}or )?$/i.test(before)
      && /^(?: (?:is |are )?(?:needed|required)\b|[.)](?=\s|$))/i.test(after)) return "key not required";
  if (signal === "credential" && /\bwildcard CORS (?:with|\+) $/i.test(before)
      && /^[.,)]/.test(after)) return "CORS configuration";
  if (signal === "oauth" && learning && /\b\d{1,4}[. -] *$/i.test(before)
      && /^(?:와|과| and| &)[ -](?:인증|authentication|security)/i.test(after)) return "numbered lesson";
}

export function findSecuritySignals(signals, sources) {
  const found = [];
  const category = sources.find(item => item.source === "issue")?.text.match(/^### Category\s+([^\r\n]+)/m);
  const learning = category?.[1].trim() === "Learn & Practice";
  for (const signal of signals) {
    const pattern = new RegExp(`(?<![a-z0-9])${signal.split(/\s+/).map(escapeRegex).join("[\\s_-]?")}(?:e?s)?(?![a-z])`, "ig");
    for (const { source, text } of sources) {
      let finding;
      for (const match of text.matchAll(pattern)) {
        const context = incidentalContext(signal, text, match, learning);
        finding = context ? { signal, source, context } : { signal, source };
        if (!context) break;
      }
      if (finding) found.push(finding);
    }
  }
  return found;
}

export function securityRisk(security, findings) {
  if (SECURITY_FLAGS.some(flag => security?.[flag] === true)) return "High";
  if (findings.some(item => !item.context)) return "Medium";
  return SECURITY_FLAGS.every(flag => security?.[flag] === false) ? "Low" : "Unknown";
}

export function checkSecurity(security, { priorRisks = [], signals, vendors = [], resourceUrl, approved, observedUrls, sources = [], acceptedAuditStandards = [] }) {
  const { evidenceUrls } = security || {};
  if (![...SECURITY_FLAGS, "officialVendor"].every(flag => typeof security?.[flag] === "boolean") || !Array.isArray(evidenceUrls) || !evidenceUrls.length || evidenceUrls.length > 5 || evidenceUrls.some(url => typeof url !== "string")) {
    throw new Error(`security requires boolean ${SECURITY_FLAGS.join(", ")}, officialVendor and 1-5 evidenceUrls`);
  }
  if (evidenceUrls.some(url => !observedUrls.has(url))) throw new Error("Security evidence URL was not returned by a search or page fetch in this run");
  if (approved) {
    for (const flag of ["storesThirdPartyCredentials", "relaysCredentials"]) {
      if (priorRisks.includes(flag) && !security[flag]) throw new Error("Prior credential custody requires review and audit evidence; submit uncertain with manualReason security_sensitive");
    }
    const { audit } = security;
    const audited = audit && acceptedAuditStandards.includes(audit.standard) && typeof audit.auditor === "string" && audit.auditor.trim() && observedUrls.has(audit.evidenceUrl);
    if ((security.storesThirdPartyCredentials || security.relaysCredentials) && !audited) throw new Error("Credential custody requires audit evidence (acceptedAuditStandards); submit uncertain with manualReason security_sensitive");
    return;
  }
  if (priorRisks.length || SECURITY_FLAGS.some(flag => security[flag])) throw new Error("Security-sensitive third-party tool; submit uncertain with manualReason security_sensitive");
  if (isVerifiedVendor(resourceUrl, vendors)) return;
  const matched = findSecuritySignals(signals, sources);
  // Search hits or submitter claims alone cannot clear a signal.
  const primary = sources.some(({ source, text }) => source !== "issue" && source === resourceUrl
    && evidenceUrls.includes(source) && text.trim());
  if (matched.length && (!primary || matched.some(item => !item.context))) throw new Error(`Security signals found (${matched.map(({ signal, source }) => `${signal} in ${source}`).join(", ")}); submit uncertain with manualReason security_sensitive unless the resource URL is a verified vendor`);
}
