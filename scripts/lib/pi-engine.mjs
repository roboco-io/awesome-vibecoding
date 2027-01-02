import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

// Keep provider response bodies out of error messages and stored review records.
function modelFailure(message) {
  if (message.stopReason !== "error") return message.stopReason;
  const detail = message.errorMessage || "";
  if (/\b(401|403)\b|invalid.api.key|unauthorized/i.test(detail)) return "authentication";
  if (/\b429\b|rate.limit/i.test(detail)) return "rate_limit";
  if (/\b(400|404|422)\b|invalid.request/i.test(detail)) return "invalid_request";
  return "error";
}

export async function runSession(session, prompt, { maxTurns, timeoutMs, heldReview = false }) {
  let turns = 0;
  let failure;
  const abort = message => {
    failure ||= new Error(message);
    void session.abort().catch(() => {});
  };
  const unsubscribe = session.subscribe(event => {
    if (event.type === "turn_start" && ++turns > maxTurns) abort("Pi turn limit exceeded");
    if (event.type === "message_end" && event.message?.role === "assistant" && ["error", "aborted", "length"].includes(event.message.stopReason)) {
      abort(`Pi response failed: ${heldReview ? modelFailure(event.message) : event.message.stopReason}`);
    }
  });
  const timeout = setTimeout(() => abort("Pi execution timeout"), timeoutMs);
  try {
    await session.prompt(prompt, { expandPromptTemplates: false });
    if (failure) throw failure;
    const last = session.messages.findLast(message => message.role === "assistant");
    if (!last || last.stopReason !== "stop") throw new Error(`Pi did not complete successfully (${last?.stopReason || "no response"})`);
  } finally {
    clearTimeout(timeout);
    unsubscribe();
    session.dispose();
  }
}

export async function runPi({ config, systemPrompt, prompt, tools, agentDir, timeoutMs, heldReview = false }) {
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models-cache.json"), refreshOnCreate: false });
  modelRuntime.registerProvider("automation", { api: "openai-completions", baseUrl: config.model.baseUrl, models: [config.model] });
  await modelRuntime.setRuntimeApiKey("automation", config.apiKey);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const loader = new DefaultResourceLoader({
    cwd: agentDir, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt,
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: agentDir, agentDir, modelRuntime, model: config.model, thinkingLevel: "low",
    resourceLoader: loader, settingsManager, sessionManager: SessionManager.inMemory(agentDir),
    tools: tools.map(tool => tool.name), customTools: tools,
  });
  await runSession(session, prompt, { maxTurns: config.maxTurns, timeoutMs, heldReview });
}
