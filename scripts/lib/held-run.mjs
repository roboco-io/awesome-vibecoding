import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultMaxTokens, fallbackEnvironment, providerName } from "./pi-config.mjs";

export function classifyReviewError(error) {
  const message = error?.message || "";
  if (/^(Pi|Claude) response failed: (authentication|invalid_request|aborted)$/.test(message)) return "model_request";
  if (/^(Pi|Claude) response failed: rate_limit$/.test(message)) return "model_rate_limit";
  if (/^(Pi|Claude) response failed: length$/.test(message)) return "model_length";
  if (/^(Pi|Claude) execution timeout$/.test(message)) return "model_timeout";
  if (/^(Pi|Claude) response failed: (error|connection)$/.test(message)) return "model_response";
  if (/^Claude response failed: credit$/.test(message)) return "model_credit";
  if (/^Claude response failed: (refusal|context)$/.test(message)) return "model_refusal";
  if (/^Claude response failed: token_exchange$|^GitHub identity token /.test(message)) return "model_auth";
  if (/^(Pi|Claude) (turn limit|finished without submitting|did not complete)/.test(message)) return "model_incomplete";
  if (/^Cannot verify previous issue reviews/.test(message)) return "history";
  if (/^Exa .*\(HTTP (429|5\d\d)\)$/.test(message)) return "research_transient";
  if (/^Exa /.test(message)) return "research";
  if (/^(Missing |AI_|Pi catalog )/.test(message)) return "configuration";
  if (/^(Issue |Invalid resource URL)/.test(message) || error?.code === "ERR_INVALID_URL") return "input";
  if (error?.name === "TimeoutError" || message === "fetch failed") return "network";
  return "other";
}

// A review may use a second session. Publication workflows never enter this helper.
export async function runHeldReview(run, options, attempts) {
  let env = options.env;
  for (;;) {
    const provider = providerName(env);
    try {
      const review = await run({ ...options, env });
      attempts.push({ provider, status: "success" });
      return review;
    } catch (error) {
      const category = classifyReviewError(error);
      attempts.push({ provider, status: "failure", error: category });
      if (attempts.length >= 2) throw error;
      if (["model_response", "model_timeout", "model_rate_limit", "model_length", "model_incomplete", "model_credit", "model_refusal"].includes(category)) {
        const fallback = fallbackEnvironment(env);
        if (fallback) env = fallback;
        else if (["model_incomplete", "model_credit", "model_refusal"].includes(category)) throw error;
        else if (category === "model_length") {
          const tokens = Number(env.AI_MAX_TOKENS || defaultMaxTokens(env));
          if (tokens >= 32768) throw error;
          env = { ...env, AI_MAX_TOKENS: String(Math.min(tokens * 2, 32768)) };
        }
      } else if (!["network", "research_transient"].includes(category)) throw error;
      console.warn(`Held review failed (${category}). Retrying once with ${providerName(env)}.`);
    }
  }
}

export async function writeHeldRecord(env, attempts, outcome) {
  if (!env.RUNNER_TEMP) return;
  const record = {
    schemaVersion: 1, issue: Number(env.ISSUE_NUMBER), reviewedAt: new Date().toISOString(),
    revision: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID, attempts, ...outcome,
  };
  // Artifact files do not benefit from the Actions log masker.
  const secrets = Object.entries(env).filter(([key, value]) => /(?:_API_KEY|_TOKEN)$/.test(key) && value).map(([, value]) => value);
  const json = JSON.stringify(record, (_, value) => typeof value === "string"
    ? secrets.reduce((s, token) => s.replaceAll(token, "[redacted]"), value) : value, 2);
  await writeFile(join(env.RUNNER_TEMP, "held-review.json"), json + "\n", { mode: 0o600 });
}
