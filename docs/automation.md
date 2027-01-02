# Automation System

*[← Back to Main](../README.md)*

GitHub Actions runs resource curation and translation on Claude (<strong>claude-opus-5-6</strong>) through the [Anthropic TypeScript SDK](https://platform.claude.com/docs/en/api/sdks/typescript). DeepSeek, Kimi, and Qwen remain selectable and run through the [Pi SDK](https://pi.dev/docs/latest/sdk). [Exa Search](https://exa.ai/docs/reference/search) supplies current web evidence. The application validates proposed changes before writing files; GitHub Actions commits and pushes successful updates to main.

## Workflows

| Workflow | Trigger | Behavior |
|---|---|---|
| Weekly README Update | Sunday 00:00 UTC or manual dispatch | Research resources, process pending candidates, review lifecycle first and add at most one entry, update three languages |
| Auto Process Issue | A human opens an issue with an addition label or URL, adds the addition label, or the submitter replies to an open `needs-review` issue | Validate the URL, assess quality, add and translate, commit and close |
| Issue Manual Review Handler | Maintainer comments exactly `/approve`, or `/reject [reason]` | Retry an approved resource or reject it |
| Test Automation | Changes to scripts, dependencies, prompts, or workflows | Run offline regression and SDK integration tests |
| Lint Workflows | Workflow changes | Check Actions syntax and shell scripts |

All writing workflows share `readme-update` concurrency with `queue: max`. GitHub permits up to 100 waiting runs in this mode; it is not an unlimited queue. [GitHub concurrency documentation](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)

The scheduled run does not skip research because a recent issue modified README.md. Manual weekly runs accept `category` (all, code, apps, context, quality, delivery, operations, learning) and `force_refresh` to bypass the search cache.

## Model and API configuration

Claude is the default. It authenticates with Workload Identity Federation (WIF) and needs no API key. The Kimi and Qwen defaults were verified against the official providers' authenticated model lists on 2026-09-18. The DeepSeek default comes from `scripts/lib/pi-config.mjs` and was not part of that check:

| AI_PROVIDER | Default model | Default API base | Credential |
|---|---|---|---|
| `claude` (default) | `claude-opus-5-6` | `https://api.anthropic.com` (fixed) | WIF: four repository variables, no secret |
| `deepseek` | `deepseek-v4-flash` | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` |
| `kimi` | `kimi-k3` | `https://api.moonshot.ai/v1` | `KIMI_API_KEY` |
| `qwen` | `qwen3.8-max` | `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` | `DASHSCOPE_API_KEY` |

Sources: [Kimi model list](https://platform.kimi.ai/docs/models), [Qwen model upgrade notice](https://www.alibabacloud.com/en/notice/alibaba_cloud_model_studio_model_upgrade_notice_81a?_p_lc=1). Pi packages are pinned to 1.12.0 and `@anthropic-ai/sdk` to 1.25.0. The SDK uses `deepseek-flash` as the catalog template while requests keep the configured model ID. An npm override replaces Pi’s exact `minimatch@11.0.13` pin with 11.0.31 for [GHSA-p9q2-3w37-w9wr](https://github.com/advisories/GHSA-p9q2-3w37-w9wr). Remove the override when Pi ships a patched version and a clean install passes `npm audit`.

The model IDs are explicit defaults, not an alias that automatically discovers future releases. Update the defaults or set `AI_MODEL` when adopting a new compatible model. Only read-only held reviews can switch to an explicitly configured fallback provider. A missing primary key fails the run.

Register these organization secrets and grant this repository access:

- `DEEPSEEK_API_KEY`: DeepSeek Open Platform API key. Required for `AI_PROVIDER=deepseek`.
- `KIMI_API_KEY`: Moonshot/Kimi Open Platform API key; this is not a Kimi Code subscription credential.
- `DASHSCOPE_API_KEY`: Alibaba Cloud Model Studio pay-as-you-go API key for the chosen region.
- `EXA_API_KEY`: Exa API key. Required for weekly research and for accepting an issue: each accepted resource must cite observed search evidence.

For `roboco-io`, the organization secrets are restricted to `awesome-vibecoding`. GitHub resolves organization secrets through the same `secrets.NAME` expressions as repository secrets. Repository-level secrets with the same name take precedence, so avoid stale duplicate values.

The Actions workflows use no Anthropic API key and no Perplexity credentials. Claude access comes only from WIF. Never put key values in Markdown, workflow YAML, command arguments, or logs.

### Claude authentication (WIF)

For each token exchange, the application requests a new identity token from GitHub (audience `https://api.anthropic.com`) and exchanges it with Anthropic for a short-lived access token. Neither token is stored or logged. GitHub identity tokens are single use.

Create the federation rule in the Claude Console on the [Workload identity page](https://platform.claude.com/keys/workload-identity) (Connect workload, GitHub Actions). This requires the organization admin role.

| Rule field | Value |
|---|---|
| Issuer URL | `https://token.actions.githubusercontent.com` |
| Subject | `repo:roboco-io/awesome-vibecoding:ref:refs/heads/main` |
| Audience | `https://api.anthropic.com` |
| Additional claim | `repository_owner` = `roboco-io` |
| OAuth scope | `workspace:inference` |
| Token lifetime | 600 seconds |

The subject allows only runs on main, because any other branch or pull request could change the code that uses the token. A workflow dispatched from another branch fails the token exchange.

Register the identifiers that the Console creates as repository Actions <strong>variables</strong> (they are not secrets): `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID`, and `ANTHROPIC_WORKSPACE_ID`. Every job that calls the model also needs the `id-token: write` permission; a reusable workflow receives it only if the calling job grants it. Do not set `ANTHROPIC_API_KEY`.

### Variables

Repository Actions variables provide optional overrides:

| Variable | Default | Purpose |
|---|---|---|
| `AI_FALLBACK_PROVIDER` | Unset | Optional alternate for held reviews. Choose a different configured provider. |
| `AI_PROVIDER` | `claude` | Select `claude`, `deepseek`, `kimi`, or `qwen` |
| `AI_EFFORT` | `medium` | Claude only: `low`, `medium`, `high`, `xhigh`, or `max`. Higher effort uses more output tokens and costs more |
| `AI_MODEL` | Provider-specific default | Model ID in the same compatible family |
| `AI_BASE_URL` | Provider-specific official endpoint | HTTPS regional endpoint; must match the API key. Rejected for Claude, so the identity token only reaches Anthropic |
| `AI_MAX_TURNS` | `30` | Maximum agent turns, up to 100 |
| `AI_MAX_TOKENS` | `16384` for Claude, `8192` otherwise | Per-response output-token limit, up to 32768. Claude's thinking tokens count against it |
| `AI_TIMEOUT_SECONDS` | `600` | Agent timeout, up to 1800 seconds |

To revert to DeepSeek, set the repository variable `AI_PROVIDER=deepseek`. To switch to Kimi or Qwen, set `AI_PROVIDER=kimi` or `AI_PROVIDER=qwen`. Leave `AI_MODEL` and `AI_BASE_URL` unset to use its defaults. When changing providers, clear incompatible overrides. These limits bound work; they are not a currency-denominated spending cap. GitHub jobs also have a 20-minute timeout.

### Usage, cost, and credit

Each Claude run prints a `Usage:` line and adds a table to the job summary: requests, input, output, thinking, cache read and cache write tokens, and `estimatedCostUsd`. Thinking tokens are already part of output tokens. The cost is an <strong>estimate</strong> from a price table in `scripts/lib/claude-usage.mjs`, not the billed amount. A failed or timed-out run is marked incomplete because its usage may be understated. An unknown model has no estimate. Check actual billing on the Console Billing page.

To keep spending inside the monthly credit, turn auto-reload off in the Console and keep no purchased credit there. The code cannot enforce this. The WIF documentation does not state that WIF usage draws on the monthly credit, so confirm it against the Console credit balance after the first run.

When the credit is exhausted, the run fails with `Claude response failed: credit`. Publication workflows never switch providers on their own; a maintainer sets `AI_PROVIDER=deepseek` manually and removes it after the credit returns.

## Execution and validation

```mermaid
flowchart LR
    TRIGGER[Schedule or issue] --> RUN[Automation runner]
    RUN -->|AI_PROVIDER=claude| CLAUDE[Anthropic SDK]
    RUN -->|other providers| PI[Pi SDK]
    CLAUDE --> MODEL[Claude]
    PI --> OTHER[DeepSeek, Kimi or Qwen]
    RUN --> EXA[Exa Search API]
    RUN --> READ[Read README snapshots]
    RUN --> PROPOSAL[Submit structured edits]
    PROPOSAL --> CHECK[Validate result and translations]
    CHECK --> WRITE[Write all three READMEs]
    WRITE --> COMMIT[Git commit and push]
```

Pi runs with an in-memory session and private temporary configuration. It does not load local extensions, skills, hooks, or AGENTS.md, and does not receive Bash or arbitrary filesystem tools. Claude runs get the same custom tools, with no built-in or server-side tools, and every tool input is validated against its schema before the tool runs. The custom tools are:

| Tool | Access |
|---|---|
| `lookup_resource` | Read known lifecycle decisions, renamed identities, and extended catalog membership |
| `read_readme` | Read snapshots of the three allowed README files; issue runs can also read `docs/verified-catalog.md` and `docs/catalog-history.md` |
| `search_web` | Query the fixed Exa endpoint, up to 12 searches per run (20 in issue runs) |
| `fetch_page` | Issue runs only: read one URL that appears in the issue through Exa, up to 5 fetches per run; the page counts as evidence |
| `submit_result` | Propose exact text replacements and a structured status; issue runs also submit `placement`, `resource`, `scores`, and optionally `replacement`, `categoryScores`, or `manualReason` |
| `read_candidates` | Weekly runs only: read pending candidates from the cache |
| `queue_candidate` | Weekly runs only: save up to 20 candidates for later verification |
| `review_candidate` | Weekly runs only: reject or defer pending candidates with a reason |

Issue content and search results are untrusted data. Proposed edits stay in memory until the agent ends successfully. A missing result, error, truncated response, timeout, search failure, or turn-limit breach prevents publishing. Failed issue runs receive `needs-review`; they are not closed as successful.

Validation requires edits to all three languages, unique replacement anchors, preserved existing links, matching newly added resource URLs, and valid table column counts. The requested issue URL must appear in every language. Non-processed results cannot contain edits. Concurrent local changes are detected before writing.

The [curation policy](curation-policy.md) also requires five curation checks plus new-user availability and no-announced-sunset checks and evidence URLs from the run's Exa results. Paid products and self-submissions receive the same review. A maintainer retry does not bypass these conditions. Temporary URL-access failures remain open for review.

The README uses six task catalogs and purpose-based learning sections. Resource tables contain four columns. New entries include explicit shared anchors, access conditions, and substantive verification dates. The recent-updates block uses local anchors; the application prunes it to ten rows within the last 30 dates, including successful weekly runs with no new resources. It never refreshes an entry's verification date merely because the page was regenerated.

The runner checks the current change's URL additions rather than assuming all historical translations are already identical. Semantic translation quality still depends on the model; deterministic checks do not prove every factual statement or translation is correct.

## Issue registration policy

Issue runs follow the [curation policy](curation-policy.md): a request that passes the seven checks goes to the README when the category has room, replaces a README row by a disqualification or a superior-resource path, or is registered in `docs/verified-catalog.md`. The application checks the structured result in code (score totals, the 90-day protection period, observed evidence URLs, and the destination documents), then updates the three READMEs, the destination document, and `data/catalog-status.json` in one commit. A `manualReason` result (`security_sensitive`, `directory_or_affiliate`, `ambiguous_replacement`, `conflicting_evidence`) leaves the issue open with the `needs-review` label. Verified vendors bypass the keyword check. Other submissions with matches need fetched primary evidence and only incidental matches under the [security policy](curation-policy.md). A maintainer `/approve` cannot waive audit evidence for third-party credential custody.

### Live evidence and submitter follow-up

Search results can be stale cached copies. `fetch_page` asks Exa for `livecrawl: "preferred"`, so Exa crawls the page live and falls back to its cache only when the crawl fails. For a resource on `github.com`, the application also calls the GitHub API at run time (`GITHUB_TOKEN` from the workflow) and adds a "Live repository facts" section to the prompt with the license SPDX id, archived and disabled flags, last push, default branch and latest release. If the API call fails, the section holds `error: "unavailable"` and the run continues. The model must prefer these facts over search snippets and hold a request as `conflicting_evidence` only when live primary sources still disagree.

When the submitter of an open issue labeled `needs-review` without `awaiting-author` posts a comment that does not start with `/`, Auto Process Issue reviews the request again. Comments by maintainers, other users or bots do not trigger it, and a comment longer than 2000 characters is ignored. The workflow posts a comment with the marker `<!-- followup-rerun -->` before each re-review and stops without a re-review once two such comments exist, so one issue gets at most two re-reviews. The reply is passed as the `FOLLOWUP_COMMENT` environment variable, shown to the model as untrusted `followUp` data, its URLs become fetchable (the total stays capped at 10), and its text is included in the security-signal check. The validate step and duplicate check still use the issue body. A processed result removes `needs-review` and closes the issue, and a rejected result replaces the labels with `rejected`. Maintainers still use `/approve` or `/reject` at any time.

### Reprocessing pending issues

Run this only after the configured provider's credential works (for Claude, the WIF setup above; otherwise the organization secret). Do not switch providers just to process pending issues, because a run commits to main and a replacement is hard to undo. For each pending issue, in ascending issue-number order, remove the `addition` label and add it again. The shared `readme-update` concurrency group queues the runs and runs them one at a time, so earlier results (and their 90-day protection periods) apply to later issues in the same category. Wait until the queued runs finish before checking the results.

## Cache and candidate queue

The existing `.cache/awesome-vibecoding.db` SQLite file remains in use. Search results are stored with source `exa`, so old Perplexity responses cannot satisfy Exa queries. Results have a seven-day TTL; `FORCE_REFRESH=true` bypasses them. SQL parameters are bound, including queries and resource names containing quotes.

Weekly runs work on a temporary copy of the database. Only successful runs save searches, candidates, and run statistics. Existing `tool_metadata` data is preserved. Candidates already present in the English README, or added by the current run, are marked `added`. Unsuitable candidates can be rejected or deferred so they do not permanently block later entries. Deferred entries remain stored for a separate future review. The workflow commits the cache with the README changes, or alone when research succeeds without a new resource.

## Local use

Node.js 24.14 or newer is required. Install locked dependencies without lifecycle scripts:

```bash
npm ci --ignore-scripts
npm test
```

WIF works only in GitHub Actions, so a local run must select DeepSeek, Kimi, or Qwen. With that provider's API key and `EXA_API_KEY` already in your environment:

```bash
AI_PROVIDER=deepseek npm run weekly-update
AI_PROVIDER=qwen CATEGORY=code FORCE_REFRESH=true npm run weekly-update
```

Issue entrypoints read `ISSUE_TITLE`, `ISSUE_BODY`, `ISSUE_NUMBER`, and optionally `ISSUE_URL` from environment variables. They write `result` and a single-line `reason` to `GITHUB_OUTPUT` when supplied. Local runs modify files but do not commit, push, or post comments.

Existing `.claude` translation helpers remain available for local editing. CI translation is performed by the selected model in the same run and does not rely on those helpers. The local `/update-readme` command delegates to the same runner, so it also needs a non-Claude `AI_PROVIDER`.

## Testing and troubleshooting

`npm test` uses temporary README files, temporary SQLite databases, mocked HTTP, a mocked model stream through the real Pi SDK, and mocked GitHub, token exchange and Messages API responses through the real Anthropic SDK. It needs no credentials and tests failure handling, tool isolation, invalid edits, partial translations, output injection, cache behavior, and the successful write path.

| Symptom | Check |
|---|---|
| Missing API key | Organization secret name, selected repository access, and repository-level overrides |
| 401/403 from model provider | Key type and regional base URL |
| `Claude response failed: token_exchange` (the exchange returns 401 for any rejection) | The four repository variables, the rule values above, a run on main, and the authentication events on the Console Workload identity page |
| `GitHub identity token ...` | The job has `id-token: write`, and the caller of a reusable workflow grants it |
| `Claude response failed: credit` | Console credit balance; set `AI_PROVIDER=deepseek` to continue before it returns |
| `AI_BASE_URL is not supported with provider claude` | Remove the `AI_BASE_URL` repository variable left over from another provider |
| `Claude response failed: refusal` | The model declined; retry manually or use another provider |
| Unknown model | Official model list and `AI_MODEL` override |
| Exa failure | API key, quota, network response; the run fails instead of claiming current research |
| No accepted submission | Actions log, model output limits, and proposed-edit validation |
| Resource already listed | Review by URL and name; manual approval does not bypass duplicate checks |
| Translation mismatch | Fix the complete three-language proposal and retry |
| Linter rejects concurrency queue | actionlint 1.7.12 lacks this GitHub option; CI ignores only that exact unsupported-key diagnostic |

Do not rerun a failed workflow blindly after a partial GitHub-side failure. Inspect whether its commit was pushed before retrying an issue to avoid duplicate processing.

## Lifecycle registry and compact catalog

`data/catalog-status.json` is the source-backed identity/status snapshot from the current lifecycle review. `lookup_resource` exposes matches to the model without allowing the model to edit the registry. The application blocks known exclusions, aliases and already-reviewed extended resources from being rediscovered as new additions. It also enforces task-specific shortlist limits from `scripts/lib/categories.mjs`.

Before adding, weekly research checks existing entries for new-user restrictions, retirement notices and identity changes. Confirmed contradictions are returned as uncertain, with a structured Assessment log; publication stops for an editorial review. The runner does not yet autonomously remove entries or regenerate the extended/history documents. Update those records together when conducting a new lifecycle review.

### Review queue

The daily Review queue report runs at 00:17 UTC or by manual dispatch. Its Actions summary lists up to 1,000 open issues by review state. It only reads issues. It cannot post, retry, or approve submissions. Check missing responses and follow-ups first.

Run the same comparison locally with Node 24.14 or later.

```sh
gh issue list --limit 1000 --json number,title,body,author,comments,labels > /tmp/issue-queue.json
node scripts/review-queue.mjs /tmp/issue-queue.json
```

Optionally pass a second JSON file keyed by issue number, then by exact source URL, with the reviewed page text as each value. The report never fetches submitted URLs. It checks the latest automation comment against the current issue, submitter replies and supplied snapshots. An unresolved match keeps the hold. Missing original matches require refreshed evidence. A candidate still needs a full review of permissions, quality and independent evidence. Current snapshots can differ from historical excerpts.

For a fresh AI assessment, manually dispatch **Reassess open submissions** on main with a JSON array of up to 100 issue numbers. Each job uses the configured AI and search services in a disposable checkout with read-only repository permissions. It includes submitter replies and applies the ordinary security checks. Read the job summaries and assessment logs before taking action. The run cannot publish edits, comment or close issues. The normal processing workflow still checks URL availability and duplicates before publication.

At 00:37 UTC (09:37 KST) each day, **Reassess open submissions** selects open submissions updated since the start of the previous successful scheduled run. The first run looks back 24 hours. GitHub updates include edits, replies and label changes. Pull requests and issues awaiting submitter evidence are excluded so a reminder alone cannot trigger paid research. An empty selection skips AI and search calls. The workflow reviews up to eight issues concurrently and reports decisions in Actions without changing GitHub issues or the catalog. Manual runs do not move the scheduled checkpoint. Leave the manual input empty to preview the selection without calling AI.

For issues labeled `needs-review`, the reassessment workflow uses the [second review policy](curation-policy.md#second-review-for-held-submissions). Open the Actions job summary to see the recommendation, flags, missing facts, evidence and next action. The structured result appears in the log under `Held review`. These jobs never write catalog changes, labels or comments. An execution failure is not a decision. Retry failed jobs using their issue numbers.

### Reliability and review history

Each held review has at most two model sessions of up to 510 seconds each. The Anthropic SDK additionally retries a failed API request up to two times within a session. Network errors, transient search failures and model timeouts can trigger one retry. Authentication, configuration, invalid input and failed history checks stop the job. For a length error the retry can raise the token budget up to 32,768. Set the repository variable `AI_FALLBACK_PROVIDER` to a different configured provider to switch on eligible model errors. This uses that provider's own credential, default model and endpoint. No alternate is used unless configured. A second session can incur additional model and search costs.

For Claude, exhausted credit (`credit`), a refusal, and a full context window are retried only through a configured fallback; without one the job fails. A length error uses the fallback if configured and otherwise doubles the token budget. A failed token exchange or GitHub identity token request is never retried, even with a fallback.

The Actions artifact `held-review-<issue>-<attempt>` contains `held-review.json` for 30 days. It includes the revision, issue, provider attempts and decision with evidence or a failure category. A failed run is not a rejection. The regression fixture replays the 42 reviews from December 29 without external calls. URL aliases differing only in tracking parameters, fragments or GitHub presentation do not count as independent evidence.

### Evidence requests and timeouts

A maintainer starts the clock by dispatching **Submission follow-up** on main with the reviewed `requests` JSON. The input maps issue numbers to a public `question` and the issue's exact GitHub `updatedAt` timestamp. This input is visible in Actions. Include no private material. An empty dispatch runs the daily sweep.

```json
{"123":{"question":"Could you link the current license?","updatedAt":"2026-12-29T00:00:00Z"}}
```

Only unchanged open issues with `needs-review` receive a request. A bot marker prevents duplicate requests. The `awaiting-author` label and the original request must both be present. Remove that label to stop the clock for a maintainer decision. The daily sweep at 00:07 UTC sends one reminder after 14 days and closes an unanswered request after 30 days, at least one day after the reminder. It never closes a submission for age alone.

An author reply or body edit moves the issue back to maintainer review and starts a read-only reassessment. A response to a bot timeout with `review-expired` reopens the issue. Manual closures and rejections stay closed. The timeout uses the public request timestamp, even for submissions that were already old. The **Weekly issue review report** runs Monday at 01:17 UTC and on demand. It separates timeouts, completed submissions and other closures and links failed runs.
