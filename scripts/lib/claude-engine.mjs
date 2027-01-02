import Anthropic, { APIConnectionError, APIError, APIUserAbortError } from "@anthropic-ai/sdk";
import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import { WorkloadIdentityError } from "@anthropic-ai/sdk/lib/credentials/types";
import { Check, Errors } from "typebox/value";
import { createClaudeClient } from "./claude-auth.mjs";
import { addUsage, reportUsage } from "./claude-usage.mjs";

const SPEND_LIMITS = [Anthropic.EnforcedSpendLimitReachedError, Anthropic.ContractSpendLimitReachedError];
const STOP_FAILURES = { refusal: "refusal", model_context_window_exceeded: "context", max_tokens: "length" };

class RunError extends Error {}
const failed = (category) => new RunError(`Claude response failed: ${category}`);
const incomplete = (reason) => new RunError(`Claude did not complete successfully (${reason})`);

function category(error) {
  if (error instanceof WorkloadIdentityError) return "token_exchange";
  if (error instanceof APIUserAbortError) return "aborted";
  if (error instanceof APIConnectionError) return "connection";
  // A connection that drops mid-stream surfaces as the fetch TypeError, wrapped by the SDK.
  if (!(error instanceof APIError)) return error.cause instanceof TypeError ? "connection" : "error";
  const { status } = error;
  if (status === 401 || status === 403) return "authentication";
  // Spend limits arrive as 429 but waiting does not clear them.
  if (SPEND_LIMITS.some((type) => error instanceof type)) return "credit";
  if (status === 429) return "rate_limit";
  if (status === 402 || (status === 400 && /credit balance/i.test(error.message))) return "credit";
  return status >= 400 && status < 500 ? "invalid_request" : "error";
}

// Errors leave the engine without a cause: SDK errors carry provider response bodies.
function clean(error) {
  if (error instanceof RunError) return error;
  for (let cause = error; cause; cause = cause.cause) {
    if (cause.message?.startsWith("GitHub identity token")) return new Error(cause.message);
  }
  return failed(category(error));
}

function claudeTool(tool, signal) {
  return betaTool({
    name: tool.name,
    description: tool.description,
    inputSchema: JSON.parse(JSON.stringify(tool.parameters)),
    run: async (input, context) => {
      signal.throwIfAborted();
      if (!Check(tool.parameters, input)) {
        const details = [...Errors(tool.parameters, input)].map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");
        throw new Error(`Invalid input: ${details}`.slice(0, 1000));
      }
      const { content } = await tool.execute(context.toolUse.id, input, signal);
      return content.filter((block) => block.type === "text").map(({ text }) => ({ type: "text", text }));
    },
  });
}

export async function runClaude({ config, systemPrompt, prompt, tools, env = process.env, timeoutMs, client }) {
  const controller = new AbortController();
  const { signal } = controller;
  let totals;
  let timer;
  let succeeded = false;
  // Usage of the reply that is still streaming, counted if the run ends before it does.
  let partial;

  const converse = async () => {
    const api = client ?? createClaudeClient(config, env);
    // The SDK logs unparsable stream data, which is a provider body.
    api.logLevel = "off";
    const runner = api.beta.messages.toolRunner({
      model: config.model.id,
      max_tokens: config.model.maxTokens,
      system: systemPrompt,
      messages: [{ role: "user", content: prompt }],
      tools: tools.map((tool) => claudeTool(tool, signal)),
      output_config: { effort: config.effort },
      cache_control: { type: "ephemeral" },
      // Headers arrive at once, so long turns do not hit fetch's headers timeout and get resent.
      stream: true,
      // Keep the history client-side: no server-side message threads.
      thread: false,
    }, { signal, timeout: timeoutMs });

    let turns = 0;
    let last;
    // Tools run only after the loop body (no eager tool runs), so a throw here stops them.
    for await (const stream of runner) {
      stream.on("streamEvent", (_, snapshot) => { partial = snapshot?.usage ?? partial; });
      const message = await stream.finalMessage();
      partial = undefined;
      totals = addUsage(totals, message.usage);
      last = message.stop_reason;
      turns += 1;
      if (Object.hasOwn(STOP_FAILURES, last)) throw failed(STOP_FAILURES[last]);
      if (last !== "tool_use" && last !== "end_turn") throw incomplete(last);
      if (last === "tool_use" && turns >= config.maxTurns) throw new RunError("Claude turn limit exceeded");
    }
    if (last !== "end_turn") throw incomplete(last ?? "no response");
  };

  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new RunError("Claude execution timeout"));
      controller.abort();
    }, timeoutMs);
  });

  try {
    await Promise.race([converse(), timeout]);
    succeeded = true;
  } catch (error) {
    throw clean(error);
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (partial) totals = addUsage(totals, partial);
    await reportUsage({ model: config.model.id, totals, env, incomplete: !succeeded });
  }
}
