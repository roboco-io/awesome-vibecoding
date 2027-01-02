import Anthropic from "@anthropic-ai/sdk";
import { oidcFederationProvider } from "@anthropic-ai/sdk/lib/credentials/oidc-federation";

const AUDIENCE = "https://api.anthropic.com";

// Errors carry no cause: fetch and JSON errors can quote the URL, token or body.
export async function githubIdentityToken(env, fetcher) {
  let url;
  try {
    url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  } catch {
    throw new Error("GitHub identity token request failed (invalid request URL)");
  }
  url.searchParams.set("audience", AUDIENCE);
  let response;
  try {
    response = await fetcher(url.href, {
      headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    const reason = error?.name === "TimeoutError" ? "timeout" : "network error";
    throw new Error(`GitHub identity token request failed (${reason})`);
  }
  if (!response.ok) throw new Error(`GitHub identity token request failed (HTTP ${response.status})`);
  const value = await response.json().then(body => body?.value, () => undefined);
  if (typeof value !== "string" || !value) throw new Error("GitHub identity token response is invalid");
  return value;
}

// Passing credentials stops the SDK from reading API keys or on-disk profiles.
export function createClaudeClient(config, env) {
  const fetch = (url, init) => globalThis.fetch(url, init);
  return new Anthropic({
    baseURL: config.baseUrl,
    timeout: config.timeoutMs,
    maxRetries: 2,
    logLevel: "warn", // ANTHROPIC_LOG=debug would print response bodies
    fetch,
    credentials: oidcFederationProvider({
      ...config.federation,
      baseURL: config.baseUrl,
      fetch,
      identityTokenProvider: () => githubIdentityToken(env, fetch),
    }),
  });
}
