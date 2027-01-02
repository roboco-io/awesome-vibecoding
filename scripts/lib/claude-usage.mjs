import { appendFile } from "node:fs/promises";

// USD per million tokens (platform.claude.com pricing, 2027-01-02).
const PRICES = {
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 },
};
const FIELDS = ["requests", "input", "output", "thinking", "cacheRead", "cacheWrite5m", "cacheWrite1h"];
const emptyTotals = () => Object.fromEntries(FIELDS.map((field) => [field, 0]));

export function addUsage(totals = emptyTotals(), usage) {
  const created = usage.cache_creation;
  const added = {
    requests: 1,
    input: usage.input_tokens,
    output: usage.output_tokens,
    thinking: usage.output_tokens_details?.thinking_tokens,
    cacheRead: usage.cache_read_input_tokens,
    cacheWrite5m: created ? created.ephemeral_5m_input_tokens : usage.cache_creation_input_tokens,
    cacheWrite1h: created?.ephemeral_1h_input_tokens,
  };
  return Object.fromEntries(FIELDS.map((field) => [field, totals[field] + (added[field] ?? 0)]));
}

// Thinking tokens are already part of output, so they are not priced again.
export function estimateCost(model, totals) {
  if (!Object.hasOwn(PRICES, model)) return undefined;
  const sum = Object.entries(PRICES[model]).reduce((cost, [field, price]) => cost + totals[field] * price, 0);
  return sum / 1_000_000;
}

export async function reportUsage({ model, totals = emptyTotals(), env = process.env, incomplete = false }) {
  const cost = estimateCost(model, totals);
  const estimatedCostUsd = cost === undefined ? null : Math.round(cost * 10_000) / 10_000;
  const line = `Usage: ${JSON.stringify({ model, totals, estimatedCostUsd, incomplete })}`;
  console.log(line);
  if (env.GITHUB_STEP_SUMMARY) {
    const columns = ["model", ...FIELDS, "estimatedCostUsd"];
    const values = [model, ...FIELDS.map((field) => totals[field]), estimatedCostUsd ?? "unknown"];
    const row = (cells) => `| ${cells.join(" | ")} |`;
    const note = `Cost is an estimate, not billed amount.${incomplete ? " The run did not complete, so usage may be understated." : ""}`;
    const table = [row(columns), row(columns.map(() => "---")), row(values)].join("\n");
    try {
      await appendFile(env.GITHUB_STEP_SUMMARY, `\n### Claude usage\n\n${table}\n\n${note}\n`);
    } catch (error) {
      console.warn(`Could not write the usage summary (${error.code ?? "unknown error"})`);
    }
  }
  return line;
}
