# Runtime observability

Use this runbook for runtime failures, unexplained behavior, and timing issues,
including live verification. Start with retained evidence, not new diagnostics.
Logs explain causes; actual Slack/Admin/provider readback proves acceptance.
Successful actions do not require routine log inspection.

## Explain one failed Run

After resolving the account, Workers and version below, use the existing
Cloudflare CLI session for that account. Copy the Run ID from Sessions.

```sh
npm run diagnose -- run --run-id <id> --worker <main-worker>
```

An operator alert about a failed job shows the run as `run_` and 24
hexadecimal digits. Pass that as `--run-id`: it is the reference the log lines
carry.

For a scheduled or event run without a Session, use its occurrence ID
(`rrun_...`). For a shared schedule, find `runs[].id` in the authenticated
Admin response to `GET /admin/api/audit/scheduled_work/routines/<routineId>`.
The authorized routine store also has `routine_runs.id`, including event
occurrences. The command checks both the occurrence reference and its
derived Sessions reference. It does not need database access.

For a Slack request, use the original message permalink and workspace ID.

```sh
npm run diagnose -- run --worker <main-worker> --workspace <workspace-id> --slack-url <request-permalink>
```

The default window is the last 30 minutes, or 30 minutes starting one minute
before the Slack request. Pass `--from` and `--to` in UTC ending in Z for up
to 24 hours. With only `--to`, the window ends there. With only `--from`, it
runs to the present or 24 hours, whichever comes first. Use `--companion <name>`
to override `<main-worker>-native-engine`. Use `npm run --silent diagnose -- run`
with `--json` for machine-readable output. Progress goes to stderr.
Keep reports and queries private.

The first sentence describes the latest failure, followed by the Run's
timeline and the next check from the tables below. A companion error can
explain a generic ending. An earlier attempt can also have its own error.
A posted notice means the service acknowledged it. Check Sessions and the
actual conversation to establish the final outcome. With no failure record,
the command reports only the last observed state or absence in that window.
[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
retain at most seven days and an account can retain less.

If the Run is missing, one check for any event from that Worker distinguishes
an active log window from a silent Worker, wrong name or wrong account.
Only the existence of a line is used. The command searches up to six hours
per query and splits full 100-event slices, using cursors for dense bursts.
It tries a read up to three times with a five-second timeout per attempt.
After two consecutive unreadable slices it stops requesting data.
Exit code 2 marks incomplete coverage. Each missed slice is listed.
If `cf` or its session is unavailable, run the printed queries with an
authorized session. Substitute each reference from `run.failed.flueSubmissionRefs`
for `<flueSubmissionRef>`. For a full 100-event page, set `offset` to the
last event's `$metadata.id` and `offsetDirection` to `next` in the query body.
Keep raw responses private. The command counts discarded fields.
Only JSON names rejected fields, and only for names known to Core.

## Diagnose one request

Use `npm run diagnose -- --help` to prepare a repeatable investigation from a
Slack **request** permalink or a Sessions Run ID. A reply permalink identifies a
different message. Scheduled Runs need their Run ID. Resolve the target first
as described below; the command does not claim, start, deploy, or mutate it.

```sh
npm run diagnose -- prepare --target amber \
  --account-id <resolved-account-id> --admin-origin https://<resolved-admin-host> \
  --slack-url https://<workspace>.slack.com/archives/<channel>/p<message-timestamp>
```

The registered target supplies the Worker and workspace. For another installation,
pass `--worker <exact-worker> --workspace <workspace-id>` instead of `--target`.
For the **owning local lane**, use those explicit coordinates with `--local
--admin-origin http://127.0.0.1:<port>` after checking `dev:cf status`. Local mode
queries Local Explorer; it does not use Cloudflare history. The loopback origin
must be the same Worker whose Admin session you read.

The command prints a private record directory and a content-free Sessions URL.
Read that URL through the existing authenticated Admin browser and save its JSON
outside Git. This endpoint has the same authorization and private-work exclusions
as Sessions. It does not read retained message bodies or configuration contents.
If the deployment predates the endpoint, the command can project an ordinary
Sessions response, but that older response lacks the Flue correlation references.

```sh
npm run diagnose -- query --record <private-record-directory> \
  --session <private-session-response.json>
```

`query` checks the Run and workspace, saves only the operational projection, and
creates a new private attempt directory every time. For hosted diagnosis, discover
the current API schema with Cloudflare MCP `search`, then pass the generated
`cloudflare-query.js` as `execute` code with the printed account ID. Save the
returned projected object at the printed report path. For local diagnosis, POST
the generated `local-query.json` to the printed loopback Local Explorer URL and
save its response there. Local rows are paired with the saved Sessions timeline;
zero rows or the 300-row cap means incomplete evidence, not a failed action.
Keep the original response private if it contains older Sessions content.

The helper joins opaque Flue submission references from the ledger to
`run.correlation` log events, then queries exact platform trace IDs. Management
and routine metrics are single structured console objects, so Cloudflare can
index their fields. The bridge contains only hashed instance/submission refs;
platform logs supply request/trace IDs. No prompt, tool arguments/results, or
new product analytics events are added. Historical reports also understand the
older prefixed JSON log format.

Without a retained bridge (older builds, missing ledger, or missing logs), keep
the correlation gap. An independently established trace can be passed to
`prepare --trace-id <trace-id>`; reports label it **operator supplied**, not
ledger verified. Use `query --no-session` only when Sessions is unavailable.
Use `--run-id <id> --from <UTC-Z> --to <UTC-Z>` when there is no permalink.
The default permalink window is one minute before through sixteen minutes after
the request; explicit windows may span at most thirty minutes. Query pagination
and trace counts are bounded; the report records coverage gaps and distinguishes
the current traffic version from versions observed on incident events. An early
failure before Run admission requires the ingress investigation below.

At the first failure, retain the existing verification record, these evidence
paths, expected versus observed behavior, actual model/build, and UTC window
before changing state or retrying. Record the hypothesis and changed variable
with the next attempt. Save Slack/Admin/provider readback and cleanup separately;
the diagnostic report does not grade acceptance. This preserves the first failure
without repeating broad log discovery during every retest.

## Choose the tool and target

| Need | Tool |
| --- | --- |
| Historical events, invocations, traces, aggregate metrics, read-only infrastructure | Cloudflare API MCP `cloudflare-api`: discover with `search`, call with `execute` |
| Live logs during an authorized reproduction | Wrangler `tail`, attached before the action and stopped afterward |
| Visual trace waterfall or access fallback | Signed-in Cloudflare dashboard |
| Local workerd runtime, requests, reloads, state | Owning `npm run dev:cf -- start` terminal and `/cdn-cgi/local/explorer` |
| Local builds and deployed mutation | Existing repository commands; deployments only through `npm run deploy` |

MCP, Wrangler, and dashboard authorization are independent. An error in one
does not establish that the others are unavailable. Do not change credentials,
permissions, collection settings, or deployments to follow this runbook.
Keep the [environment claims and deployment fences](parallel-live-test-environments.md)
and [attended live workflow](../../qa/live/operator/SKILL.md).

For a local lane, first run `npm run dev:cf -- status --lane <lane>` and verify
the workerd runtime, HTTP Slack transport, app/workspace IDs, state path,
endpoint, model, owning worktree, PID, and source SHA. Inspect the owning
terminal and Local Explorer, including its local observability API. Do not look
for local invocations in Cloudflare dashboard/MCP telemetry. Switch to the
deployed path below when the question involves a deployed serving version,
binding or credential, shared gateway, traffic allocation, Cloudflare telemetry,
or real scheduled due-time delivery. See
[local Worker development](local-worker-development.md).

Resolve the account, exact Worker name, environment, and serving version from
the private environment record and live deployment evidence. Do not infer them
from this checkout or the MCP default account. Discover the read-only
`GET /accounts/{account_id}/workers/scripts/{script_name}/deployments`,
`/versions/{version_id}`, and `/settings` endpoints with `search` as needed.
Inspect active traffic allocations, not just the newest uploaded version.
For old failures, use the version serving that request at that time. Include
the gateway or downstream Worker only when routing evidence places it in scope.
Project only needed metadata from settings; do not dump bindings or variables.

In the existing private record, keep the environment, account/Worker, serving
version and source/build reference, UTC start/end, Slack workspace/channel and
request timestamp or permalink, and available request/run/trace/span IDs.
Convert local UI times explicitly. Preserve the ID links across ingress, Agent
execution, tools, and delivery. Time proximity alone does not prove attribution.

## Historical events through MCP

First pass this JavaScript as `code` to `cloudflare-api.search`:

```js
async () => {
  const base = '/accounts/{account_id}/workers/observability/telemetry/';
  return ['keys', 'values', 'query'].map(name => {
    const op = spec.paths[base + name]?.post;
    return { path: base + name, summary: op?.summary,
      request: op?.requestBody?.content?.['application/json']?.schema };
  });
}
```

If the schema output is truncated, request just the needed properties. Verify
the response schema too before parsing it. These POSTs query data; `dry: true`
on `/query` executes without persisting results. It is not a syntax-only check
or a switch that makes arbitrary API mutations safe.

Use `execute` with an explicitly resolved `account_id`. Replace placeholders
below from the private record. Use the same bounded UTC window throughout.
`Date.parse` produces the API's Unix milliseconds, not seconds.

Discover field names and types with `POST .../telemetry/keys`, body
`{ from, to, limit: 50, keyNeedle: { value: 'version', matchCase: false } }`.
Repeat for the needed service, request, run, or trace key. Discover values with
`POST .../telemetry/values`, body
`{ timeframe: { from, to }, datasets: [], key, type, limit: 20 }`.
Use a verified Worker filter on these lookups once known. Keys uses top-level
`from`/`to`; values and query use `timeframe`. Do not assume a missing key/value
means there was no event outside this window or dataset.

Example `execute` code after verifying the service field and value:

```js
async () => {
  const account = '<resolved-account-id>';
  const worker = '<resolved-worker-name>';
  const from = Date.parse('<start-UTC-ISO8601>');
  const to = Date.parse('<end-UTC-ISO8601>');
  return cloudflare.request({
    method: 'POST',
    path: `/accounts/${account}/workers/observability/telemetry/query`,
    body: {
      queryId: 'runtime-investigation', dry: true, view: 'events',
      timeframe: { from, to }, limit: 30,
      parameters: { filterCombination: 'and', filters: [
        { key: '$metadata.service', type: 'string', operation: 'eq', value: worker }
      ] }
    }
  });
}
```

Add verified version and correlation-ID filters with their actual field types.
Inspect query execution status, limits, and pagination, not only HTTP success.
The events payload is `result.events.events`; its `fields` describes returned
fields. Keep raw results private. If more evidence is needed, page with the
documented cursor or narrow the window instead of dumping the account's logs.

## Subscription companion logs

For Claude and ChatGPT subscriptions, repeat the bounded query above with
`worker` set to `<main-worker-name>-native-engine`. In Workers Logs, filter
`$workers.scriptName` to that service and check `$workers.scriptVersion.id`
against the companion version. Use the same UTC window as the main turn.
Search both Workers for one `flueSubmissionRef` from the run. It spans
launches, replacements, link attempts, model requests and cleanup. Keep
`turnRef` for narrower searches. Its input varies by event. A blank spare,
an unbound request or a legacy peer may have no submission reference.

- Filter `event` to `chickpea.native_engine.link_exit`. Pair with
  `link_entry` by operation, time and `turnRef` (a hash of the object
  address). The exit gives the last stage, elapsed time and outcome.
- Search messages for `engine_egress`. A `request` gives the route label,
  grant or policy decision, status, duration and any recognized refusal
  class. `engine_token_rejected` means the provider rejected a credential.
  A forwarded request can still fail while streaming. The owning object
  records the outcome, including expired requests and failed grant checks.
  A request that cannot reach an owning object leaves no record or counter.
  Delivery is best effort. Each background delivery stops waiting after
  ten seconds.
- For `denied_grant`, read `reason` on that request. `grant_check` means the
  initial check failed. `grant_authority` means the returned grant lacked a
  usable scope or seal. `responses_binding` and `models_binding` identify
  missing model bindings for generation and catalog reads respectively.
  `models_reservation` means the catalog reservation could no longer be used.
  `grant_spend` means the spend was refused or its scope changed. `grant_source`
  means the source or request was no longer usable after spend.
  `rejection_proof` means a hosted credential rejection lacked proof.
- Filter `event` to `chickpea.native_engine.trace` and group by `launchRef`
  for container, daemon and provider timings. Here `turnRef` hashes the
  turn job. `chickpea.codex.launch` and `chickpea.claude.launch` identify
  ChatGPT and Claude starts. Page events distinguish a withheld capability,
  a read and a render. Spare, release and cleanup events describe capacity
  and teardown.

### Subscription exit diagnostics

Start with `run.failed`. Search each value in `flueSubmissionRefs` as
`flueSubmissionRef` on the main Worker for `chickpea.native_engine.step_failed`.
Repeat the same search and time range on the companion. Group by `launchRef`
to separate a replacement from its predecessor. Match the step's `reason`
to `errorCode` on `chickpea.claude.failure` or `chickpea.codex.failure`.
The companion's `reason` identifies the check within that stage. A Codex
`method` is a recognized app-server method or `other`. A missing submission
reference can occur for an unbound spare or a legacy peer.

See [engine step causes](#engine-step-causes) for the meaning and source
of each code. For a provider error, compare the last model request and its
HTTP status with the companion's failure. For a limit, check the plan and
request size. For a driver failure, check the last successful timing span
before the reported stage. For container loss, find the container exit
event for the same launch.

Claude uses structured fields on a failed result to identify a plan or rate
limit, a rejected sign-in, an oversized prompt, an unavailable model or
another API error. A generic result failure leaves responsibility unknown.
The driver never classifies error text. A Codex limit can also mean server
overload. Check provider availability before assuming a plan is exhausted.

Claude reasons are `timeout` (deadline), `exited` (child ended), `refused`
(claim declined), `option_not_applied` or `settings_not_applied` (specific
claim refusals), `failed` (other stage error), `binary` (wrong executable),
`spawn` (launch check or process creation), `model` (invalid route),
`server` (unexpected tool endpoint), `catalog` (missing or wrong tools),
`catalog_changed` (tools changed before input), `not_applied` (server
configuration did not take effect), `error_result` (failed or malformed
result), `incomplete` (blank continuation exhausted), `duplicate_result`
(second terminal result), or `other` (no site). On either driver,
`daemon_unavailable` means the companion received no detailed failure.
That fallback uses `claude_connection` or `codex_connection` on the
companion and does not establish a network fault.

`chickpea.native_engine.history_trimmed` means a hosted ChatGPT turn started
without its oldest exchanges, because the whole conversation would not fit the
model: `omitted` counts the exchanges left out and `retainedItems` the history
items kept. It is not a failure.

Read `chickpea.native_engine.cli_exit` for the child process. Its `exitClass`
is `zero` (0), `one` (1), `sigterm` (SIGTERM), `sigkill` (SIGKILL), or
`other` (any other exit or signal). Its `stage` is `before_output` (no
stdout yet), `before_request` (startup output only), `during_request`
(first model input released through tools and continuations) or
`after_answer` (the driver accepted the final result). This event never
sets the step cause. After Chickpea interrupts the CLI, Claude has returned
`one` and Codex `zero`, even after a failed turn. The exit class alone
cannot distinguish Stop from a crash. Check the driver failure and Stop
events. A blank answer or deadline with no driver failure keeps
`engine_worker_stopped` and the companion's `daemon_unavailable` fallback.

Read `chickpea.native_engine.container_exit` separately for the container.
`zero` means the monitor resolved, which also happens for a clean destroy.
`one` and `other` classify reported nonzero exit codes. `unknown` means
there was no usable code, including when the object restarted after loss.
A parked spare that idles out logs once at info. Losing an active container
logs a warning. The exit codes for destroyed, idle-expired and out-of-memory
containers have not been observed on the deployed platform. The API does
not identify OOM, eviction or deploy replacement. Never infer one from an
exit code, a signal, a changed image or an error message.

The daemon appends numeric driver and process observations to the bounded
timing snapshot. A companion advertises support with
`x-chickpea-exit-timing: 1`. Without that header, the daemon sends the
original v6 timing phases and Codex failures. Older images ignore the header.
The companion deduplicates consecutive snapshots and sends
an optional closed cause beside the existing link result. The main Worker
uses it only to refine a failed step. Progress, grant state and usage reports
keep their existing formats. Neither CLI output nor platform error text
belongs in a log or a failure marker.

The companion uses the [Durable Object Container API](https://developers.cloudflare.com/containers/api/durable-object-container/#monitor)
only after observing a stopped container. A pending monitor on a live
container would delay object eviction. `inspect()` returns only image and
labels or null. The owner tracks seat leases and cannot attest to a process
exit. A change in the configured image alone does not prove a deploy killed
the container.

These are application events. Automatic invocation logs and platform traces
stay off to avoid request metadata. Logpush, tail consumers and container
output stay off too, since a CLI can repeat content in an error.
[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
can still store uncaught exceptions and available stacks. Keep results
private. If verification finds legacy logs-off settings, redeploy the
companion with the current script before verifying again. If an older
verifier expects disabled logs, update the verifier.

On an idle, claimed standalone QA lane with the normal companion deploy
environment, run `npm run verify:host -- --wait-ms 600000 npm run deploy -- native-engine --probe-logs`.
The temporary private entry point sends a marked request, writes to container
stderr and triggers a guarded RPC exception. After ingestion, the check requires
the matching denial and rejects any marker in the stored window. It publishes
the normal entry point on success. Automatic parking after a failure can leave
the QA fixture installed. Verification refuses that fixture. After addressing
the failure, run the same command without `--probe-logs` to replace it.

## Correlated invocations and traces

Use the same `/query` body with `view: 'invocations'` to group events by request
ID, or `view: 'traces'` for trace summaries. Discover the request or trace field
and filter to an ID from the affected event. `result.invocations` is keyed by
request ID; `result.traces` contains summaries with `traceId` and timing.
Do not confuse the observability query's `result.run.id` with a Chickpea run ID.

Log and span version fields can differ. Discover them for the relevant data;
do not carry a log-only version filter into a trace query and interpret an empty
result as absence. Once a trace is identified, follow its parent/child spans,
including attributable downstream Workers with their own versions. A service
filter may omit those spans.

For a waterfall, open the matching Worker's Observability in the dashboard,
set the same UTC window, and use **View invocation** or **View trace** from the
matched event. Check UI timezone and filters when comparing API and dashboard
results. Inspect tool outcomes inside otherwise successful invocations: do not
filter only failed Worker invocations or HTTP errors.

## Aggregate queries

For a bounded count or latency breakdown, reuse the query with these body
fields, retaining the verified Worker/version filters in `parameters`:

```js
{
  view: 'calculations', dry: true, chartType: 'aggregate', limit: 10,
  parameters: {
    filters, filterCombination: 'and',
    calculations: [{ operator: 'count', alias: 'matching_events' }],
    groupBys: [{ type: 'string', value: '<verified-event-or-outcome-field>' }],
    orderBy: { value: 'matching_events', order: 'desc' }
  }
}
```

Keep `queryId` and `timeframe` from the original body. Counts above count matched
telemetry rows, not necessarily requests or tool calls. For request metrics,
first select the discovered invocation-event type; for latency add, for example,
`{ operator: 'p99', key: '<verified-duration-field>', keyType: 'number' }` and
record the unit. Read aggregates and sampling metadata, and label incomplete or
sampled results. Do not turn a sampled count into an exact delivery assertion.
The [Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/)
offers the corresponding visual filters and calculations.

## Bounded live capture

Use Wrangler's existing WebSocket client. MCP exposes tail-setup endpoints but
calling them alone does not consume a stream; do not build another client.

1. Check existing effects and cleanup before reproducing. Name the missing
   evidence, one authorized action, and a stop deadline, such as five minutes.
2. Verify the installed CLI with `npx wrangler tail --help`. Resolve the private
   account, Worker, serving version, and existing target config. Use an existing
   auth profile if required; never print credentials. From this repository:

   ```sh
   CLOUDFLARE_ACCOUNT_ID="$OBS_ACCOUNT_ID" npx wrangler tail "$OBS_WORKER" \
     --config "$OBS_WRANGLER_CONFIG" --version-id "$OBS_VERSION_ID" --format json
   ```

   The `OBS_*` variables are private operator inputs, not repository defaults.
   If the resolved config uses a named Wrangler environment, add its actual
   `--env` value; a Chickpea lane alias is not automatically a Wrangler env.
3. Confirm the client reports connection readiness for the intended Worker
   before the action. Retain the bounded terminal capture in the private run
   record. Avoid `--status error`, IP, or text filters that would hide successful
   invocations containing failed tools. `--search` matches log text, not a
   general trace query. Capture each evidenced Worker separately if necessary.
4. Perform the single attributable action under the existing environment claim,
   using the task's own browser tab.
   Stop with Ctrl-C after its outcome or the deadline, even if no event arrives;
   confirm the tail process exited. Do not leave capture running across OAuth
   waits. Record capture start/end, readiness, filters, sampling warnings, and
   gaps. Live capture does not backfill earlier events.
5. If tail authorization fails, use historical MCP or the dashboard where
   available and record the capture gap. Do not change permissions or replay
   an uncertain mutation. Finish actual UI readback and exact cleanup.

See [real-time logs](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/)
and [Wrangler tail](https://developers.cloudflare.com/workers/wrangler/commands/workers/#tail).

## Missing evidence and content boundaries

Before inferring absence, check effective log and trace collection/sampling
separately, current retention, account limits, query filters, pagination,
truncation, and capture gaps. Inspect `$workers.truncated` where available.
Collection enabled now does not backfill omitted history or guarantee complete
capture. A missing tool log does not prove that the tool was never called.
Consult current [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
and [Traces](https://developers.cloudflare.com/workers/observability/traces/)
documentation rather than assuming a fixed allowance or temporary access state.

`wrangler.jsonc` sets `observability.redact_query_string: true`, and
`npm run deploy` and `verify:cf-smoke` refuse a config without it. The setting
asks Cloudflare to remove the query string from request URLs in Workers Logs
and traces, because a URL can carry a one-time value, such as a sign-in's
`code`, or a key some APIs take as a query parameter. A lane check on
2026-12-02 found no query string in the inbound request's invocation record,
on any of its log lines, or in its root span, and an empty `url.query` on
outbound fetch spans, whatever the parameter's name. It does not remove a
URL's path. It is a setting on the Worker, not on a version: a Worker gets it
at its next `npm run deploy`, the receipt-based `npm run upgrade` does not
change it, and records written before then keep their query strings until
they expire. Search and filter on the path, never on a query value; an empty
search for a query value proves nothing.

A secret in a URL's path, such as an MCP server whose URL is its key, needs
more than that setting. A Worker with a `SECRET_EGRESS` service binding (Chickpea
Cloud, and the Amber and Cobalt lanes; Core's `wrangler.jsonc` declares none)
sends the last hop of every request through the MCP connection guard to
`<worker>-egress`, a script with telemetry off
([contract](../../contracts/secret-egress.json)): MCP servers, their OAuth
discovery and token requests, client metadata documents, and web page reads.
Every check still runs in the main Worker. Those requests have no outbound fetch span
on either script; the main Worker's trace shows a `jsRpcSession` and
`jsRpcCall` (`send`) with no arguments, and `chickpea.mcp.http` lines are
unchanged. A request the egress could not send fails with exactly
`egress_fetch_failed:<class>` (`invalid`, `scheme`, `dns`, `tls`, `timeout`,
`other`, or `unavailable` when the egress itself can't be reached), never the
URL. Most network failures still arrive as Cloudflare's own answers (530, 526,
403), not as thrown errors.

Classify behavior as product, verifier, environment, or unknown separately from
telemetry gaps. Before adding diagnostics, state exactly what retained evidence
cannot establish. Start with existing structured errors and logging facilities;
preserve the content-free tracing configuration in [the runtime](../../src/cloudflare.ts)
and field allowlists in [management logging](../../src/management/telemetry.ts).
Do not log raw conversations, instructions, credentials, unrestricted arguments,
results, or arbitrary error text. This runbook grants no instrumentation authority.
Each management MCP message emits `mcp.request`, and a tool call refused on its
input schema emits `tool.validation_failure` with `surface: "mcp"`; see
[management MCP diagnostics](workspace-management-mcp.md#diagnostics-and-telemetry).

Keep raw logs, account coordinates, activation/access details, incident records,
and screenshots outside the public repository and package. Redact before sharing.
Runtime observability is separate from [PostHog product analytics](../../TELEMETRY.md),
whose closed, anonymous event contract must not receive operational logs or IDs.

## Reading a failure without its message

On Node and Workers, start with the operation named by the event or log
prefix. Where Core used to print the exception, it now gives a recognized
`kind` and any available failure facts. A single-word field such as
`errorName` holds a known name or code. `unknown` means Core could not
recognize it safely. Check `causes` for wrapped failures, up to five errors
including the outer one.

- For a Slack write, look for `operation`, `slackErrorCode` and
  `slackEffectOutcome`. An unknown effect can mean Slack took the write.
  Verify delivery before retrying. A presentation repair can also give
  `repairCode`, such as `slack_presentation_repair_activity_clear`.
- Check `status`, `providerHttpStatus`, `providerFailureKind` and
  `providerErrorCode` for a refused request or interrupted stream.
  `timeout` and `aborted` flag recognized timeouts and cancellations.
  For a `platformReset` such as `code_updated`, check the serving version
  and the next attempt on the same turn.
- If the operation alone is too broad, use the request lookup above. Follow
  the same trace to `state_rpc` for the store method, `model_step` for the
  provider attempt or `chickpea.mcp.http` for the tool request. For a
  scheduled run, start at `run.failed` and follow the submission references.
- For storage failures, check `code` for a recognized SQLite result such as
  `SQLITE_CONSTRAINT`. Worker limits can give `overloaded`, `subrequest_limit`,
  `cpu_limit` or `memory_limit`. For a request, check the HTTP method
  (`other` for an unrecognized verb) and the last matched route pattern
  without a wildcard. When only wildcard routes match, the last one appears.
  A scheduled duty gives the validated installation ID
  when available. A registry failure names the `listActive` step.
- Group failures by operation, class and code. Only recognized provider words
  survive, including in a serialized HTTP body or stream error. An explicit
  `Error Code` stream prefix with an unlisted token retains
  `provider_stream_error` without the code. Serialized Core names are checked
  against the same list on a fresh or warm isolate. A name alone cannot
  authorize a Core code. An unrecognized message has no fingerprint. A failure
  with only free text may leave just the operation and `Error` or `unknown`.

Pinned Flue 2.3.1 writes directly to the console across submission processing,
reconciliation, persistence, subscription callbacks, compaction, tracing,
startup and HTTP error rendering. Some writes precede recovery notifications.
Core installs a filter on the Node, Worker and native engine companion entries.
For console calls starting with `[flue`, it projects Error arguments to
failure facts and up to four frames, and removes appended exception text.
A frame gives a hashed file reference, line and column. Match `fileRef` with
`opaqueId('errorfile', basename)` on the deployed bundle. Slack intake errors
use the same frames. For an already rendered Flue exception, look for the
reference and recognized type when present. A compaction failure can retain
only its label. For a Durable Object that failed to initialize SQLite, check
`store` (execution or conversation), `agentClass` when recognized and any
recognized SQLite `code`. Slack channel failures keep frame coordinates.
For Flue errors, Flue renders the original status, headers and public envelope.
The Core log includes the response's `flue-error-ref` when present.

Better Auth's configured logger projects each argument separately. A free-text
warning can have only its level and `unknown`. For Core client metadata
warnings, group by `clientRef`. A lookup failure (`lookup_failed`) or a
document unreachable for over a day (`expired`) prevents use of the stored
client. With `unreachable` or `budget_spent`, the stored client stood in
for the document. Keep captures private. These sources can still contain
raw text outside the filter's scope.

| Writer | When | What can appear |
| --- | --- | --- |
| Flue console | A call passes a separate argument that is not an Error | Submission metadata or a thrown string or plain object |
| Flue Workers AI binding adapter | A server-sent event has unparseable data | Up to 200 characters of the payload under the separate `Workers AI` prefix |
| Node launcher | Production startup rejects | The top-level error message or stringified thrown value |
| Platform or another library | An exception escapes or the library logs independently | Its own messages, stacks or request details |

## Reading a bounded `wrangler tail`

`npx wrangler tail <worker> --format json` prints pretty-printed JSON objects
back to back, not one object per line. Split the capture on top-level braces
before filtering. Each object carries `entrypoint` (`TagStateStore` for the
state Durable Object), `logs[].message[]`, `exceptions[]`, and `outcome`.
Ignore `[chickpea:activity]` refresh, queue, and rate events when hunting a
stall; they fire on every poll.

`memory_metric {"event":"delivery_lease","outcome":"rejected"}` means the turn
or routine run lost access before it delivered. For a Slack turn, one
`chickpea.turn.agent_failure` line follows (see
[Memory lease failures](#memory-lease-failures)), unless a coding turn posts
its recovered notice instead. A routine run logs no such line: it fails with
"Channel access changed while the routine was running." A change to memory
never causes it. `outcome: "deferred"` means the check could not decide
because Slack was rate-limited or the state store was being replaced; the
attempt retries, and Slack still shows "Thinking…". Record the thread, its
route owner, and the triggering message rather than resending the request.

## Failed chat turns

Search for `component: "runtime"` and `event: "run.failed"` with the
`runRef` from `opaqueRunRef` of the **Sessions Run ID**. This is the
canonical Work Run on the turn job. Its job ID hashes to `turnRef` on
`turn_latency`. A Flue submission has its own reference. Only jobs without
a canonical Run, including Slack OAuth continuations enqueued directly,
use the job ID for `runRef`.

A failed turn emits one error with `outcome: "failed"`. The original
turn that posts a connection request, a Stop, a superseded observation
and an attempt that will retry emit no failure ending. Follow
`turn_latency` for those attempts. A failed attempt can still be followed
by a successful answer.

Web chat skips a turn when its conversation was replaced, permission
ended, or no compatible build took it up before the wait expired. These
end before dispatch with the web turn's “not runnable” warning. An Agent
error followed by a recovered coding notice also has no failed ending.
The saved work reached the conversation and the turn succeeded.

| Stage | Cause | What ended the turn |
| --- | --- | --- |
| `dispatch` | `submission_interrupted` | `AgentReplyReadInterrupted` means the relay could no longer read the Agent object. Look for `platformReset` on this record. |
| `dispatch` | `submission_timeout` | The observation kept yielding past the submission's durability window and exhausted its retries. |
| `dispatch` | `uncertain_write` | The dispatch needs reconciliation before it can run again. |
| `storage` | `submission_interrupted` | The state store remained unavailable through the last attempt. |
| `storage` | `deadline_exceeded` | The retention sweep found this turn still pending. Each newly parked row has its own reference. |
| `storage` | `result_invalid` | The ledger has no usable turn payload. Without it the surface is `unknown`. |
| `prepare` | `admission_failed` | The ledger adapter cannot handle this turn. |
| `model` | `cancelled` | The Agent aborted without a person's Stop. |
| `delivery` | `delivery_failed` | Delivery ended without a confirmed reply, including a deferred Agent welcome whose outbox gave up. |

- `kind` identifies a `slack_thread`, `direct_message` (including group DMs)
  or `web_chat`. Front desk takeovers use `handoff` and requests between
  Agents use `agent_ask`. Setup and approval wakes and OAuth continuations
  use `resumed`. Each runs separately from the turn that requested it.
- `notice` is `posted` for an acknowledged failure or recovery message,
  `not_posted` when none was sent or delivery definitively failed, and
  `unknown` when the write could have reached the conversation.
  Acknowledgment does not establish that a person read the message.
  If posting the notice itself failed before dispatch, `noticeErrorKind`
  and any recognized `noticeSlackErrorCode` describe that second failure.
  Attempt records retain recognized `workStateCode`, `slackDeliveryFailureCode`
  and numeric `providerEdgeErrorCode` values.
- `engine`, `stage`, `cause` and recognized details follow the routine
  table below. An unknown cause during turn preparation or execution
  names `turn_prepare` or `turn_execution` in `swallowedAt`. A saved
  settlement keeps its failure kind. When that kind is too general to
  identify the cause, `swallowedAt` is `saved_settlement`. Search its
  `flueSubmissionRefs` on `model_step` and `agent.execution_failed`
  for provider facts and throw-site fingerprints.
- `attempt` counts the terminal attempt. `elapsedMs` starts at admission
  when available. `modelSteps` and `toolCalls` count work observed on
  that attempt, falling back to the saved tool count on replay.
  A zero count means no work of that kind was recorded.

## Unsuccessful routine runs

Find `component: "runtime"`, `event: "run.failed"` by `runRef`. Compute it
with `opaqueRunRef` on the canonical Run ID, falling back to the occurrence
ID when the run has no canonical link. The store logs the first commit of
a failed occurrence at error level. Skips (including at creation),
cancellations and superseded occurrences log at warn level. A replay, a
successful run or a deferred admission emits no ending. As with other
console events, a lost log write is never retried.

Two events describe attempts whose ending is still open.

- A thrown dispatch before the deadline emits a warning with
  `event: "run.deferred"`, `stage: "dispatch"` and `reason: "dispatch_threw"`.
  A later heartbeat can retry the same frozen request.
- A storage error saving a settlement or terminal transition can leave
  the outcome uncertain. Look for `run.failed` with `stage: "storage"`,
  `cause: "storage_failed"` and `outcome: "unconfirmed"`. When the store could
  not read the canonical link, use the occurrence ID for the lookup.
  This record does not establish that the run ended.

- `kind` is `scheduled` (including Run now) or `event`. `engine` identifies
  the API provider or subscription from the frozen plan. It is `none` if
  the route is unavailable, for example before preparation.
- A committed `outcome` is `failed`, `skipped`, `cancelled` or `superseded`.
  `failureClass` is the stored category, which can be null. `skipReason`
  identifies a recognized skip. `cause` explains why the run ended. The
  record precedes any subsequent notice and cannot confirm Slack received it.
- `stage` identifies where the executor observed the failure. With only
  saved checkpoints, expect `admission` before a dispatch envelope, `dispatch`
  before a receipt, `model` after a receipt or failed settlement, and
  `delivery` after a completed settlement.
- `attempt` is the last admission attempt number, or zero without one.
  `elapsedMs` starts at execution or, if it never started, at queueing.
  `toolCalls` counts recorded calls. `modelSteps`, when available, counts
  distinct starts observed during the read that failed.
- `errorKind`, `platformReset`, `slackErrorCode`, `providerFailureKind`,
  `providerHttpStatus`, `providerErrorType` and `providerErrorCode` retain
  recognized evidence only. A reset can appear alongside another cause.
  `engineRefusal` records a confirmed refusal. A more specific `monthly_hours`
  or `engine_stopped` marker wins as the cause and keeps the refusal alongside.
  Recovery ignores old refusals after a completed settlement. A marker alone
  cannot confirm the refusal.

For subscription failures, long conversations and installation refusals, see
[engine step causes](#engine-step-causes).

| Cause | Meaning | Next check |
| --- | --- | --- |
| `schedule_skipped` | The scheduled run missed its start time or overlapped another run | Check the start time, previous run and admission deadline. |
| `admission_failed` | Chickpea could not start the run | Check the trigger, assignment and admission decision. |
| `event_not_kept` | Chickpea could not keep the event that started this run | Check the event record and any later retry. |
| `out_of_usage` | The workspace ran out of available usage | Check the workspace usage balance at the time of the request. |
| `access_denied` | The requester or Agent lacked the required access | Check the requester’s permissions and the Agent’s assignment. |
| `credential_unavailable` | A required connection was unavailable | Check whether the connection is still active. |
| `keyring_unavailable` | Chickpea could not open the saved credentials | Check the credential store and the serving Worker’s key configuration. |
| `deadline_exceeded` | The run took longer than allowed | Compare the last recorded step with the deadline. |
| `provider_http` | The AI provider refused the request | Compare the HTTP status and error code on the last model_step with the provider’s response. |
| `provider_timeout` | The AI provider took too long to respond | Check how long the last model request waited for a response. |
| `provider_connection_failed` | Chickpea could not reach the AI provider | Check network connectivity and the provider’s availability. |
| `provider_stream_cut` | The connection closed before the AI provider finished answering | Check when the last model_step stopped receiving the answer. |
| `provider_stream_error` | The AI provider reported an error while answering | Check the provider error code on the last model_step. |
| `model_route_unavailable` | The selected AI connection changed or was removed | Check the model and connection selected for this run. |
| `model_connection_missing` | Nobody had connected the AI provider this Agent uses, or no default model was chosen | Check that the selected model is available through the configured connection. |
| `model_connection_unread` | Chickpea could not read the AI connection settings in time | Check the settings store and any reset near the deadline. |
| `model_unsupported` | The AI provider does not offer the selected model | Check the provider’s available models. |
| `submission_timeout` | Chickpea ran out of time waiting for the Agent | Compare the submission time with the last model_step. |
| `submission_interrupted` | Chickpea lost contact with the Agent or the service saving its work | Check platformReset and follow the submission through run.correlation. |
| `submission_retry_exhausted` | Repeated attempts to run the request failed | Check the first failed attempt and agent.execution_failed. |
| `tool_input_validation` | The tool received invalid instructions | Compare the requested inputs with the tool’s input rules. |
| `tool_output_validation` | The tool returned a result Chickpea could not use | Compare the result format with the tool’s output rules. |
| `cancelled` | The request was stopped | Check Sessions for a stop or an interrupted attempt. |
| `superseded` | A newer request replaced this one | Find the replacement run in Sessions. |
| `uncertain_write` | Chickpea could not confirm whether a change took effect | Confirm the external write before retrying. |
| `result_invalid` | The Agent ended its run without handing in a usable result | Read the schedule's task: it may tell the Agent not to use its tools. Then check the last completed step. |
| `delivery_failed` | Chickpea could not confirm delivery of the answer | Check the destination and delivery receipt before retrying. |
| `unknown` | The logs do not say why | Check swallowedAt and the last model_step and agent.execution_failed for this submission. |
| `storage_failed` | Chickpea could not confirm that it saved the result | Check the saved settlement and platform reset before treating the outcome as final. |

Search each of the last eight available `flueSubmissionRefs` as a singular
`flueSubmissionRef` on `model_step`, `compaction`, `agent.execution_failed`
and `chickpea.native_engine.step_failed`. Use the same search in the
[companion logs](#subscription-companion-logs) to find the model and step even
when recovery had only a generic stored failure. A pre-dispatch failure
may have no submission. On `routine.persistence`, `runRef` and `status`
identify the run and its state at emission. Its `outcome` describes whether
the accounting writes succeeded, even on a failed run.

A schedule request can fail before any run exists. Look for a management
`operation.outcome` with `outcome=failed` and `operation` set to `save_routine`,
`control_routine` or `run_routine`. A recognized routine code such as
`routine_schedule_in_past` gives the `reason`. When only a general code
survives, including on replay, recognized schedule guidance can still give
a `failureCode` such as `schedule_agent_inactive`. Other instructions are
discarded because they can name a handle or an account.

### Engine step causes

Compare `run.failed.cause` with `chickpea.native_engine.step_failed.reason` and the companion’s link and request outcomes. A specific confirmed run refusal
can take precedence. The fixed failure marker preserves the cause and the
last known `stopReason` and `blocks` through Flue. `none` means no observation
of that field. Block kinds are deduplicated in a fixed order. They describe
the response, including a previous step's response if the CLI exited before
another reply arrived. They contain no answer text.

Only subscription routes recognize step markers. Stop, monthly hours and
other specific run markers take precedence over a nested step marker.
A link refusal during scheduled cleanup keeps its corresponding link cause.

| Cause | Throw or classification site | Meaning |
| --- | --- | --- |
| `claude_startup` | `claude-code.ts` | Claude could not start or prepare its working files |
| `claude_proof` | `claude-code.ts` | Chickpea could not verify the Claude process and its permissions |
| `claude_claim` | `claude-code.ts` | Claude could not accept the turn or apply its settings |
| `claude_restore` | `claude-code.ts` | Claude could not restore the earlier conversation |
| `claude_initialize` | `claude-code.ts` | Claude could not initialize the restored session |
| `claude_attach` | `claude-code.ts` | Claude could not reconnect to the tool server |
| `claude_status` | `claude-code.ts` | Chickpea could not confirm that Claude had the expected tools |
| `claude_permit` | `claude-code.ts` | Claude could not obtain permission for the next model request |
| `claude_steer` | `claude-code.ts` | Claude did not confirm the queued follow-up |
| `claude_tool` | `claude-code.ts` | Claude could not complete the tool exchange |
| `claude_result` | `claude-code.ts` | Claude stopped before returning a usable result |
| `claude_drain` | `claude-code.ts` | Claude returned a result but did not finish cleanly |
| `claude_cleanup` | `claude-code.ts` | Chickpea could not stop Claude or clear its working files |
| `claude_limit` | `claude-code.ts` | Claude reported a rate or usage limit |
| `claude_auth` | `claude-code.ts` | The provider rejected the Claude sign-in |
| `claude_context` | `claude-code.ts` | The prompt was too long for Claude |
| `claude_model` | `claude-code.ts` | Claude could not find the selected model |
| `claude_api` | `claude-code.ts` | Claude reported an error from the model service |
| `codex_invalid_request` | `codex-driver.ts` | Codex rejected the request |
| `codex_params` | `codex-driver.ts` | Codex rejected the request settings |
| `codex_internal` | `codex-driver.ts` | Codex reported an internal error |
| `codex_model` | `codex-driver.ts` | Codex could not find the selected model |
| `codex_auth` | `codex-driver.ts` | The provider rejected the ChatGPT sign-in |
| `codex_limit` | `codex-driver.ts` | Codex reported a rate or usage limit or an overloaded service |
| `codex_connection` | `codex-driver.ts` | Codex could not establish or keep the model connection |
| `codex_context` | `codex-driver.ts` | The conversation was too long for the selected ChatGPT model |
| `codex_sandbox` | `codex-driver.ts` | Codex reported a problem with its execution environment |
| `codex_warning` | `codex-driver.ts` | Codex sent an unexpected warning |
| `codex_turn` | `codex-driver.ts` | Codex reported that the turn failed |
| `codex_protocol` | `codex-driver.ts` | Chickpea could not complete the expected exchange with Codex |
| `engine_container_gone` | `engine-container.ts` | The container running the AI program stopped |
| `engine_tool_history_limit` | `slack-harness.ts` | There were too many previous tool calls to repeat safely |
| `engine_tool_binding_invalid` | `slack-harness.ts` | Chickpea could not identify which tool to use |
| `engine_session_ended` | `slack-harness.ts` | The AI session expired or was replaced |
| `engine_erase_unconfirmed` | `slack-harness.ts` | Chickpea could not confirm that the AI session cleared its saved state |
| `engine_text_part` | `slack-harness.ts` | The AI program needed a single piece of text |
| `engine_request_missing` | `slack-harness.ts` | The AI program could not find a new request |
| `engine_file_check_invalid` | `slack-harness.ts` | The file check was invalid or arrived out of order |
| `engine_turn_invalid` | `slack-harness.ts`, `routines/engine-turn.ts` | The request or attachment was invalid or differed from the scheduled request |
| `engine_file_check_mismatch` | `slack-harness.ts` | The file check belonged to another request |
| `engine_turn_missing` | `slack-harness.ts` | The AI program could not identify the current request |
| `engine_access_ended` | `slack-harness.ts` | Permission to continue ended |
| `engine_single_launch` | `slack-harness.ts` | The request needed another start that was not allowed |
| `engine_file_check_unexpected` | `slack-harness.ts` | The AI program had already answered and could not accept the file check |
| `engine_previous_answer_limit` | `slack-harness.ts` | The earlier answer was too long to correct |
| `engine_follow_up_expected` | `slack-harness.ts` | The new request did not follow the earlier conversation |
| `engine_history_limit` | `slack-harness.ts` | The conversation was too long to send in one request |
| `engine_summary_incomplete` | `slack-harness.ts` | The required conversation summaries were unfinished |
| `engine_summary_state` | `slack-harness.ts` | Chickpea could not start the summary while another session was active or the AI connection was unavailable |
| `engine_summary_limit` | `slack-harness.ts` | The conversation was too long to summarize within the limit |
| `engine_result_mismatch` | `slack-harness.ts` | The tool result did not match the request |
| `engine_request_changed` | `slack-harness.ts` | The request changed while the tool was working |
| `engine_memory_isolation` | `slack-harness.ts` | Chickpea could not separate the old conversation memory from the new one |
| `engine_tool_withdrawn` | `slack-harness.ts` | The tool became unavailable before its result could be restored |
| `engine_replacement_invalid` | `slack-harness.ts` | The replacement AI session did not match the original request or its permissions |
| `engine_restore_unavailable` | `slack-harness.ts` | The replacement AI session could not restore earlier tool calls |
| `engine_concurrent_step` | `slack-harness.ts` | The AI program was already working on another step |
| `engine_session_missing` | `slack-harness.ts` | The AI program could not start or resume its session |
| `engine_answer_prefix` | `slack-harness.ts` | Chickpea could not verify the beginning of the answer |
| `engine_follow_up_receipt` | `slack-harness.ts` | The AI program acknowledged a different follow-up |
| `engine_answer_unpermitted` | `slack-harness.ts` | The AI program answered before it had permission |
| `engine_answer_diverged` | `slack-harness.ts` | The final answer differed from the text already shown |
| `engine_revocation_unconfirmed` | `slack-harness.ts`, `agents/engine-turn.ts`, `routines/engine-turn.ts` | Chickpea could not confirm that access had ended |
| `engine_prefix_interrupted` | `slack-harness.ts` | Another action interrupted the beginning of the answer |
| `engine_worker_stopped` | `slack-harness.ts` | The AI program stopped without an answer or a tool call |
| `engine_sequence` | `slack-harness.ts` | The AI program sent actions out of order |
| `engine_second_request` | `slack-harness.ts` | The AI program requested permission twice for the same step |
| `engine_tool_not_bound` | `slack-harness.ts` | The requested tool was unavailable |
| `engine_tool_no_permit` | `slack-harness.ts` | The AI program lacked permission to read from the tool |
| `engine_tool_duplicate_call` | `slack-harness.ts` | The AI program repeated a tool request |
| `engine_tool_in_summary` | `slack-harness.ts` | The AI program tried to use a tool while summarizing |
| `engine_tool_placeholder_mounted` | `slack-harness.ts` | The AI program could not distinguish a refused tool from an available one |
| `engine_routine_result` | `slack-harness.ts` | The scheduled result did not match the requested action |
| `engine_routine_access` | `slack-harness.ts` | Permission to deliver the scheduled result ended |
| `engine_stop_unconfirmed` | `slack-harness.ts` | Chickpea could not confirm that the AI program stopped |
| `engine_usage_duplicate` | `slack-harness-stream.ts` | The AI program reported usage twice for one answer |
| `engine_usage_missing` | `slack-harness-stream.ts` | The AI program finished a paid request without reporting usage |
| `engine_final_text_invalid` | `slack-harness-stream.ts` | The final answer was empty or changed after delivery began |
| `engine_tool_invalid` | `slack-harness-stream.ts` | The AI program changed a tool request while sending it |
| `engine_usage_unknown` | `native-engine-provider.ts` | Chickpea could not determine how much of the AI service the request used |
| `engine_usage_unreported` | `engine-host.ts` | The AI program made more requests than it reported |
| `engine_summary_predecessor` | `native-engine-provider.ts` | An earlier conversation summary failed |
| `engine_summary_closed` | `native-engine-provider.ts` | The AI program stopped while summarizing |
| `engine_summary_usage` | `native-engine-provider.ts` | The AI program did not report usage for the summary |
| `engine_summary_tool` | `native-engine-provider.ts` | The AI program requested a tool instead of returning a summary |
| `engine_summary_blank` | `native-engine-provider.ts` | The AI program returned an empty summary |
| `engine_launch_refused` | `agents/engine-turn.ts`, `routines/engine-turn.ts` | Chickpea could not start or restart the selected AI program |
| `engine_report_unavailable` | `routines/engine-report.ts` | Chickpea could not confirm that it recorded the refusal |
| `engine_credential_rejected` | `native-engine-provider.ts` | The AI provider rejected the saved sign-in |
| `engine_credential_renewal` | `native-engine-provider.ts` | The AI provider required a new sign-in |
| `engine_reply_invalid` | `slack-harness.ts` | The AI program sent a reply Chickpea could not read |
| `engine_reply_foreign` | `practice-worker.ts` | The reply belonged to a different request or session |
| `engine_scope_missing` | `native-engine-provider.ts` | The AI program lacked permission for this request |
| `engine_purpose_refused` | `native-engine-provider.ts` | The AI program could not handle this kind of request |
| `engine_link_capacity` | `engine-host.ts` | No subscription session was available |
| `engine_link_busy` | `engine-host.ts` | The subscription session was already busy |
| `engine_link_no_grant` | `engine-host.ts` | Chickpea could not confirm who had permission to use the subscription |
| `engine_link_expired` | `engine-host.ts` | The subscription session expired |
| `engine_link_lost` | `engine-host.ts` | Chickpea lost its connection to the subscription session |
| `engine_link_unavailable` | `engine-host.ts` | Chickpea could not reach the subscription service |
| `engine_link_launch_limit` | `engine-host.ts` | The request reached its limit on AI program starts |
| `subscription_busy` | `engine-host.ts` | All subscription sessions were busy |
| `monthly_hours` | `engine-host.ts` | The subscription had used its monthly hours |
| `engine_plan_limit` | `native-engine-provider.ts` | The AI provider reported that the plan had reached its limit |
| `web_access_unavailable` | `hosted-attempt.ts` | Web access ended |
| `context_too_long` | `slack-harness.ts` | The conversation was too long for the selected AI model |
| `installation_not_admitted` | `engine-authority.ts` | The workspace did not have permission to run this request |
| `engine_stopped` | `slack-harness-stream.ts` | The AI program stopped before completing the request |
| `other` | `native-engine-provider.ts` | The AI program encountered an unexpected error |
| `engine_step_failed` | `execution-failure.ts` | The AI program could not finish this step |
| `engine_capacity` | `routines/engine-report.ts` | The scheduled run could not get a subscription session |
| `engine_route_changed` | `routines/engine-report.ts` | The selected AI connection changed |
| `engine_renewal_failed` | `routines/engine-report.ts` | Chickpea could not renew the subscription connection |
| `engine_member_inactive` | `routines/engine-report.ts` | The requester was no longer an active member |
| `engine_agent_changed` | `routines/engine-report.ts` | The selected Agent changed |

For `chickpea.native_engine.tool_rejected`, `check` distinguishes a CLI
rejection, a missing binding or permit, a repeated call ID, a summary or
a mounted placeholder. The daemon sends only a numeric code in an optional
response header. The main Worker resolves it against that step's mounted
tools or the fixed built-in list. Unrecognized names, missing metadata from
older peers and invalid indexes yield `unknown`. No tool argument is logged.
A blank reply that triggers a continuation has a reserved code (`-1000`).
Look for `chickpea.native_engine.blank_reply` on the main Worker. An older
daemon omits the code, so the same continuation logs as an unknown rejection.
Claude Code's own compaction has the code `-1001` and logs
`chickpea.native_engine.compacted`. Its summary is a model request, so the
turn gets another permit before it continues.

An authorization stamped up to five seconds ahead of the Agent's clock is
waited out. `source_future` on `chickpea.native_engine.hosted_refusal` means
that the lead was longer, or that no time was left to wait.

## Turn latency and relay alarm logs

These content-free events measure inbound delivery and turn scheduling. Each is one structured
console object with `component: "runtime"` and an `event` name, so Workers Logs
indexes its top-level fields. Values are non-negative integer milliseconds,
booleans, fixed tokens, or opaque references; no message text, Slack user or
channel IDs, settings keys or values, or error text. Emission never throws.

| `event` | Emitted | Fields |
| --- | --- | --- |
| `relay_alarm` | Once per `TagStateStore.alarm()` invocation (Cloudflare) | `outcome` (`idle`, `drained`, `threw`), `durationMs`, `jobsListed`, `groups`, `jobsRun`, `jobsSettled`, `jobsRetained`, `jobsCarried`, `longestJobMs`, `turnsMs`, `needsRetry`, `rearmed`, `yielded`, `jobsDispatched`, `keepWarm`, and on an `idle` record its parts: `retentionMs`, `ledgerMs`, `cleanupsMs`, `repairsMs`, `scheduleMs`, `receiptsMs` |
| `thread_runner_alarm` | Once per `SlackThreadRunner.alarm()` invocation (Cloudflare) | `outcome` (`idle`, `drained`, `threw`), `jobs`, `ran`, `yielded`, `carried`, `dropped`, `durationMs` |
| `runner_boot` | Once per `SlackThreadRunner` activation (an instance constructed in memory), at the first call it serves (Cloudflare) | `firstMethod` (`wake` for the state store waking it at a delivery's receipt, `admit`, `alarm`, `stop`, `status`, `observedStatus`, `midRunReply`, `runFacts`, `presentationGet`, `presentationTransition`, or `host` for a host function), `cold` (the first runner its isolate constructed), `constructMs` (the constructor through its resume check), `constructToFirstCallMs`, and with `wake` or `admit`: `turnRef` and `sentToConstructMs` (the state store's send to the constructor's start) |
| `agent_boot` | Once per Flue agent object activation (a Slack thread's Agent, a routine run, a coding worker), at the first call it serves (Cloudflare) | `agentClass` (the generated Durable Object class), `firstMethod` (`wake` for the state store waking a thread's object as it hands the turn to its runner, or a runner waking it once the turn's plan froze, `stage` for a runner staging a turn's input, `fetch` for a Flue dispatch or read, `alarm`, or `host`), `cold` (the first agent object its isolate constructed), `constructMs`, `constructToFirstCallMs`, and with `wake` or `stage`: `turnRef` and `sentToConstructMs` (the sender's clock before it addressed the object, to the constructor's start) |
| `store_boot` | Once per `TagStateStore` activation, at the first RPC or alarm it serves (Cloudflare) | `firstMethod` (`rpc` or `alarm`), `cold` (the first state store its isolate constructed), `versionChanged` (this activation installed the schema: the first on its Worker version), `constructMs` (the constructor through its resume check), `constructToFirstCallMs` |
| `residency_hold` | When the state store's [residency hold](operations.md#hold-a-conversations-objects-in-memory) changes (Cloudflare) | `object` (`store`), `reason` (`admission`: a person's turn was admitted; `turn_end`: the runner reported a person's turn ended; `alarm` or `first_call`: a new instance's first alarm or call found a person's window still open; `chain`: a timer of a window longer than 14 minutes fired and set the next; `expired`: the last timer fired), `windowMs`, `holdEndsAt` (when the hold lets the store go, in epoch milliseconds), `holdLeftMs`, `timerMs` (the timer this change set, at most 14 minutes; absent on `expired`), `renewed` (on `admission`, `turn_end`, `alarm` and `first_call`: a timer was already pending) |
| `turn_latency` | Once per relay attempt of one turn (both lanes) | `turnRef`, `runRef`, `lane` (`cloudflare`, `node`), `executor` (`alarm`, `runner`, `node`), `attempt`, `modelToken` (see below), `outcome` (`returned`, `threw`, `stopped`: a stopped run's ending), `reason` (a thrown attempt only: why it ended without a final, `observation_yield`, `state_store_unavailable`, `reply_read_interrupted`, `recovery_required`, `agent_failure` or `other`), `errorKind` (a thrown attempt's recognized error name or `unknown`), `firstWrite`, `final` (`delivered`, `deferred`, `none`), `admissionToStartMs`, `admissionToFirstWriteMs`, `admissionToFinalMs`, `receiptToAdmissionMs`, `receiptToFirstWriteMs`, `handoffMs` (a runner turn's first attempt: see below), `runnerWakeLeadMs` (a runner turn's first attempt, when the state store woke its runner at receipt: how long before the hand-off it sent the wake), `admissionStatusMs` (a runner turn's first attempt, when the state store tried to show its status before the hand-off: how long the hand-off waited for it; see below), `agentStageMs` (staging the turn's input beside the thread's Agent before dispatch, and loading the connector details its render reads: see below), `agentWakeLeadMs` (a Cloudflare turn whose Agent object was woken: how long before staging the wake was sent), `agentWakeSource` (with `agentWakeLeadMs`: `admission` or `plan`, which wake it counts from), `startToStageMs` (from the attempt's start to that staging's start: see below), `titleMs` (how long Slack took to answer the thread title's call, set or failed; absent on an attempt that sent none), `attemptMs`, `folded` (present when the turn took follow-ups: how many queued messages it read with its own), `foldedInformed` (of those, how many were a teammate's, read as information only), `read` (present when the turn replaced a mid-run 👀 with 👍: how many), `stalledReads` (present when a read of the reply had not answered after 10 s and a fresh read through a new route joined it: how many), `admissionToModelStartMs` and `receiptToModelStartMs` (to the moment the turn's first Flue dispatch is sent; absent on an attempt that sent none), `receiptToFinalMs`, `modelSteps`, `toolCalls` and `toolMs` (the model work the attempt's reply observation saw: see below), `firstAnswerText` (`stream`, `final`, `none`), `admissionToFirstAnswerTextMs`, `receiptToFirstAnswerTextMs`, `admissionToShadowAnswerTextMs`, `receiptToShadowAnswerTextMs`, `admissionToAnswerVisibleMs`, `receiptToAnswerVisibleMs` (see below) |
| `answer_release` | With `turn_latency`, when the attempt read its reply's response from the start of a step (both lanes) | `turnRef`, `runRef`, `attempt`, `modelToken`, `outcome` (`below_hold`, `released`, `retired`, `blocked`), `block`, `late`, `holdChars`, `releaseChars`, `releaseHoldMs`, `admissionToReleaseMs`, `receiptToReleaseMs`, `releaseToLateMs`, `toolSteps`, `answerSteps`, `preToolText1`, `preToolText100`, `preToolText200`, `preToolText300`, `preToolText400`, `preToolText600`, `preToolText800`, `finalAnswerChars`, `displayParts`, `keySetupParts`, `taskCardStream`, and with host release on `hostRelease` (`released`, `retired`, `corrected`, `below_hold`, `blocked`), `hostBlock`, `hostLate`, `retiredVisibleMs` (see below) |
| `turn_fold` | When the state store confirms that a running turn's model read messages sent while it worked (both lanes) | `turnRef`, `late` (how many messages this confirmation covers; each message is counted once), `informed` (of those, how many were a teammate's, read as information only), `turn` (of those, how many it read after a tool step rather than before its reply), `edits` (edits of messages it had already read, counted apart from `late`) |
| `turn_fold` (edit) | Once per delivery of a person's edit of a message (both lanes) | `op` (`edit_admission`), `outcome` (`admitted`, `already_admitted` for a redelivery, `no_live_turn`, `not_foldable`, `not_author`, `stale`, `unchanged`, `unsupported` for a state store without edit admission, or `failed` when admission threw and the delivery is retried) |
| `turn_fold` (coding job) | When a coding job's wait pauses for new messages, a later wait for it ends, or the Agent passes it guidance | `turnRef`, `op` (`coding_pause`, `coding_resume` or `coding_relay`), `outcome` (pause: `messages` or `unchecked`; resume: `completed`, `paused` or a failure reason; relay: `sent`, `finished`, `stopped` or `not_sent`) |
| `state_rpc` | Sampled calls from a `Cf*Store` proxy into `TagStateStore` | `method` (RPC name), `op` (request kind for `*Execute` RPCs), `ms`, `slow`, `ok`, `isolateCalls`, `isolateSlowCalls` |
| `state_rpc_summary` | Once per scope: a direct Slack delivery on Cloudflare (`slack_delivery`, from Core's handler to the end of its admission chain), or a relay attempt of one turn (`turn`) | `scope`, `turnRef` (`turn` only), `calls`, `rounds`, `totalMs`, `busyMs`, `failed`, `slowestMethod`, `slowestMs`, `spanMs`, `receiptToStartMs` (`slack_delivery` only), `path` (`slack_delivery` only: `store` when the state store admitted it in one call, `worker` when this Worker admitted it, `fallback` when the store could not take the call or its admission failed), `reason` (with `fallback`: the `state_rpc_fallback` reason, or `store_failed` when the store answered a failure or the call was never sent: the Worker does not admit the delivery, "Slack event intake failed" is logged beside it, and `turns` on the store's `slack_store_admission` record says whether it committed a turn before it failed), `callsBeforeModelStart`, `roundsBeforeModelStart`, `busyMsBeforeModelStart` (`turn` only: see below) |
| `slack_store_admission` | Once per Slack delivery a state store admits itself (`CHICKPEA_SLACK_ADMISSION=store`, Cloudflare) | `outcome` (`processed`, `refused`, `failed`), `reason` (with `refused`: `recovery_only`, `installation`), `turns` (the turns its canonical admissions committed; one admitted without one, such as an edit's or a legacy turn, is not counted), `rpcCalls` (calls the store made to itself over RPC while admitting: 0, or admission built a store from its env), `orderWaitMs` (the wait for its thread's earlier messages), `rateLimited` (Slack calls rate-limited while admitting; the store fails them at once instead of waiting out `Retry-After`), `receiptToStartMs`, `durationMs` (through the first status and the hand-off) |
| `state_rpc_fallback` | When a Worker's call to a state store method added in a later release rejects, and the Worker takes the older path once (`withStoreFallback`). A deploy leaves a store on its old code for up to 5 minutes, so `method_missing` is expected only then | `method` (the newer RPC), `reason` (`method_missing`: the store's code lacks it; `disconnected`: the store was replaced mid-call; `rejected`: any other rejection) |
| `model_step` | Once per model request an agent makes, logged by the object that makes it (both lanes) | `flueSubmissionRef`, `turnRef` (a Slack thread's request), `modelToken` (the model that served the request), `purpose` (`agent`, `compaction`, `compaction_prefix`), `outcome` (the provider's finish reason, such as `stop` or `toolUse`, or `error`), `durationMs`, `firstTokenMs`, `firstTextMs`, `upstreamFirstTextMs`, `inputTokens`, `cachedInputTokens`, `cacheWriteTokens`, `outputTokens`, `toolCalls`, and the request's size: `requestBytes` (UTF-8 bytes of the model input as JSON, as Flue assembled it), `toolResults` (tool results in it), `toolResultBytes` and `toolResultTopBytes` (their sizes: see below), `largestToolResultBytes` (UTF-8 bytes of the largest one's text) and `largestToolResultTool` (omitted for routine steps), `systemPromptHash`, `systemPromptBytes`, `toolsHash` and `toolsBytes` (see below), and `cacheWrite1hTokens` and `cacheWrite5mTokens` (`cacheWriteTokens` split by cache lifetime), `sincePreviousRequestMs`, `sharedPrefix`, `chargeWaitMs`, `thinkingBlocksDropped` and `thinkingDropReasons`, `clearedToolUses` and `clearedInputTokens` (see below) |
| `compaction` | Once per compaction of an agent's context by Flue, when it ends, logged by the object that holds the context (both lanes) | `flueSubmissionRef`, `turnRef` (a Slack thread's), `trigger` (`threshold`, `overflow`, `manual`), `outcome` (`ok`, `error`), `durationMs`, `tokensBefore`, `summaryOutputTokens`, `messagesBefore`, `messagesAfter` (see below) |
| `gateway_delivery` | Once per authenticated gateway delivery at Worker admission (Cloudflare) | `transport` (`http`, `socket`), `deliveryKind` (`event`, `agent_selected`, `channel_agent_add`), `eventType` and `subtype` (Slack's event vocabulary), `outcome` (`accepted`, `duplicate`, `rejected`, `failed`, `filtered`), `lagMs`, `slackLagMs`, socket only: `source` (`store`, `recent`, `filter`), `filterReason`, `queueMs`, `admitMs`, `inFlight`, `sessionPhase`, `sessionHealth`, `sessionAttempt`, `sessionGeneration`, `sessionAgeMs` |
| `slack_read` | Once per Slack `conversations.history` or `conversations.replies` read for context or a read tool | `source` (`prefetch`, `tool`), `method` (`history`, `replies`), `outcome` (`ok`, `refused` by the shared read budget, `rate_limited`), `gated` (the shared app's one-a-minute budget applies), `limit`, `returned`, `includesRoot`, `reachesAnchor` (the page reached the triggering message), `hasCursor`, `order` (`oldest_first`, `newest_first`, `mixed`) |
| `interaction_judgment` | Once per guaranteed Slack turn (a DM or a mention) the turn judged itself, after its classifier settled (both lanes) | `turnRef`, `recordedBy` (`shortcut`, `clef`, `model`, `unrecorded`), `basis` (the recorded disposition), `basisMs` (from the judgment's start in the attempt to the recorded basis: see below), `earlyMs` (the judgment adopted Clef calls its executor started this long before it), `rejudged` (Clef calls started before the fold asked about a request the fold then changed, so the judgment dropped them and asked Clef again), `clef` (`read`, `unavailable`, `timeout`, `error`, `unparseable`, `skipped`), `clefMs`, `clefInputTokens` (Clef is platform infrastructure, so this is where its cost is counted), `clefChoice`, `clefTop`, `clefTextMass` (P(reply) + P(work)) and `clefMemory` (each in thousandths), `gate` (`dispatch`, `await_model`), `clefLate` (Clef would have dispatched but the model recorded first), `model` (the classifier's disposition), `modelFailed`, `modelMs`, `refinement` (after a Clef basis: `none`, `labels`, `disagreed`, `model_unavailable`), `agreed` (Clef's disposition equals the model's), and from Clef's separate management call (absent after a shortcut): `management` (`read`, `unavailable`, `timeout`, `error`, `unparseable`), `managementMs`, `managementInputTokens`, `managementTop` (its noul, in thousandths), `managementFired` (at or above 0.5, so the turn's first request mounts the workspace change tools) |

- `relay_alarm.durationMs` is the whole invocation; `turnsMs` is the turn
  drain and `longestJobMs` the slowest single turn attempt in it. `jobsListed`
  is the first pending listing: up to 4 rows from each of up to 16 threads.
  The drain keeps admitting while turns run, so `groups` (distinct threads
  that ran) and `jobsRun` can exceed it. `jobsRetained` counts attempts left
  pending for a later alarm (a budget yield included), `jobsCarried` the turns
  still running at the 12-minute hard cap (they settle after this record), and
  `yielded` whether the 10-minute observation budget ended with work
  observing.
- An `idle` record (no turn pending) also times each part of the firing:
  `retentionMs` is the management retention sweep (run at most every 5
  minutes per instance; 0 when skipped), then `ledgerMs`,
  `cleanupsMs` (0 when no cleanup was pending), `repairsMs`, `scheduleMs` and
  `receiptsMs` are the ledger-run, interaction-cleanup, presentation-repair,
  schedule-action and management-receipt drains, in that order. They sum to at
  most `durationMs`; the rest is admission, hand-offs and stop notices. A
  `drained` record has none of them: its drains run among its turns. On
  Cloudflare `Date.now()` does not advance during synchronous execution, so a
  part made of synchronous SQLite work reads 0 ms (and so does `durationMs`
  for a firing with no awaited work): the fields measure awaited work, such
  as a Slack call inside a drain.
- `keepWarm`: while a person has talked to the installation in the last 10
  minutes, the state store arms its alarm no later than 20 s ahead. The alarm
  alone does not keep the object in memory; a deployment that sets a
  [residency hold](operations.md#hold-a-conversations-objects-in-memory)
  does. Without one, the store leaves memory about 10 s after its last
  activity, and the next message waits up to about 2.4 s at ingress for its
  first state read. An idle firing inside those 10 minutes reports
  `keepWarm: true` and re-arms the tick; a due time earlier than the tick is
  kept. Expect up to
  three idle records a minute per installation during a conversation, and
  none once it has been quiet for 10 minutes. A store that starts cold reads
  the window from its newest turn row at its first call or alarm; an Agent's
  ask or a setup wake opens no window.
- Cloudflare turns run in per-thread `SlackThreadRunner` Durable Objects by
  default: the alarm hands each new turn to its thread's runner and returns,
  so on a default deployment `relay_alarm.jobsDispatched` counts those
  hand-offs, `jobsRun` stays 0 except for legacy rows (turns the alarm had
  already dispatched to Flue before the runner became the default, which it
  finishes itself), and `turn_latency` reports `executor: runner`. The
  `turn_jobs.executor` column records the owner (`alarm`, `handoff` until the
  runner confirms, `runner`); a runner's turns stay with it when the executor
  changes.
- Emergency fallback: the deploy variable `SLACK_TAG_TURN_EXECUTOR=alarm`
  (not a setting; `npm run deploy -- --var SLACK_TAG_TURN_EXECUTOR:alarm`)
  keeps new turns on the state store's alarm, as described above, with
  `turn_latency` reporting `executor: alarm` and `jobsDispatched` 0. Unset,
  `runner`, and unfamiliar values keep the default; the deploy preflight
  accepts only `runner`, `alarm`, or unset. A Worker without the
  `SLACK_THREAD_RUNNER` binding also runs turns on the alarm.
- `thread_runner_alarm` is logged by each thread runner. `jobs` is the
  unsettled jobs it held at the start, `ran` the turn attempts it ran. A
  runner observes a turn for at most 10 minutes per alarm, then `yielded` is
  true and it reattaches a second later; a yield is never an attempt. While a
  job runs its wake is kept 5 seconds ahead, so an evicted runner resumes
  from the turn row's receipt instead of dispatching again. After a deploy,
  a runner whose alarm handler was running on the old version resumes only
  when that handler returns (alarms never overlap per object): on Amber this
  took about 3 minutes, during which the turn shows its last status. `carried`
  counts turns still running at the 12-minute cap. `dropped` counts queued
  turns that stopped runs' endings dropped since the runner's previous
  record, each once however often its ending replays. Runner turns log
  `turn_latency` with `executor: runner`. The runner keeps the turn's Slack
  presentation in its own storage and repairs it itself; the state store's
  presentation copy is refreshed at lifecycle changes, and its repair sweep
  skips runner-owned turns.
- A long Slack turn can log `turn_latency` with `outcome: threw` and
  `reason: observation_yield` when the alarm's 10-minute budget expires.
  This ends the relay's wait. The agent can keep working on the same
  submission. Look for `thread_runner_alarm` with `yielded: true`, then
  follow the same `turnRef` to the next `turn_latency` record. A budget
  yield within the submission's durability window preserves `attempt`.
- `runner_boot` and `turn_latency.handoffMs` split the wait between the
  state store handing a turn over and its runner starting it. `handoffMs` is
  the runner's `admit` start minus the state store's send time: it compares
  two objects' clocks, often in different locations, so it carries their
  skew, and a negative difference logs as 0. The runner keeps it in memory by
  turn and gives it to the first attempt it runs, so later attempts omit it.
  It is also absent when the runner was evicted or erased between `admit`
  and the turn's start, when that first try was put off before it ran (its
  Slack installation unavailable), and when either object runs a version
  without the field. Joined by `turnRef`, `runner_boot.sentToConstructMs` is
  the part of `handoffMs` before the runner's constructor: placing and
  activating the object, and for a `cold` one starting the isolate and
  evaluating the script. Workers clocks read 0 while a script evaluates and
  advance only on I/O, so script evaluation is not timed apart, and
  `constructMs` and `constructToFirstCallMs` read 0 unless the constructor's
  resume check reached storage. An `admit` with no `runner_boot` of its
  `turnRef` reached an instance already in memory.
- `turn_latency.runnerWakeLeadMs` is how long before handing a turn over
  the state store sent its runner a wake. The state store sends it at the
  delivery's receipt, without waiting, when the delivery can become a turn:
  a message that mentions the app, a DM, a top-level mention of one of the
  installation's Agents, or a reply in a thread an Agent owns. On the gateway
  the receipt is the state store's own; on a direct installation on
  Cloudflare the Worker that verified the delivery tells the state store of
  it (`noteSlackDelivery`) before admitting it over the store's RPCs, and the
  state store sends the wake from that note. On Node nothing is woken. The runner's
  activation overlaps the lead, so when the wake reached a runner not in
  memory, its `runner_boot` shows `firstMethod` `wake` (with the turn's
  `turnRef`), no `admit` boot follows, and `handoffMs` drops by up to the
  lead. Both ends are the state store's clock. The field is absent when no
  wake reached the runner's current activation within the minute before the
  hand-off: a reaction, a click, an evicted runner, or a thread whose owner
  changed (its wake reached the previous owner's runner). A wake that becomes
  no turn (a refused guest, a mention routing declines) costs one runner
  activation and stores nothing. A front desk hand-off wakes the Agent's
  runner at the decision: when Chickpea's run decides to hand its root DM to
  an Agent, its runner tells the state store (`noteFrontDeskHandoff`) before
  the line is posted, and the state store wakes the runner the takeover turn
  will be handed to (the thread's next owner incarnation) and keeps the
  decision time as that turn's receipt, so the takeover's `runnerWakeLeadMs`
  and `receiptToAdmissionMs` measure from the decision, about two seconds
  before its admission.
- `turn_latency.admissionStatusMs` is how long the state store's hand-off
  waited for the turn's opening status ("Thinking…" as its Agent), shown
  from the state store before a turn's first hand-off instead of at the
  runner's start. It is tried only on a turn that will dispatch (not one
  held or stopped, already dispatched, judged react_only, a command, an
  approval, or one whose Agent has no model), with a V3 presentation
  nothing was shown for yet, no other undelivered turn ahead of it in its
  conversation, and not for an Agent with its own Slack app. The wait is
  capped at 1.5 s (`ADMISSION_STATUS_CAP_MS`). When Slack acknowledged the
  status within it, the hand-off carries the presentation with the status
  shown, the runner makes no native start and no opening write, and
  `firstWrite` is `admission_status`: `receiptToFirstWriteMs` and
  `admissionToFirstWriteMs` then count to the state store's record of it
  (one clock with receipt and admission). Otherwise (the cap, a Slack
  failure, a write refused before any call by the thread fence or an
  unavailable projection, or a row that moved meanwhile) nothing is
  recorded and the runner shows the status as before; `admissionStatusMs`
  is present and `firstWrite` is the runner's. A status that lands after
  the cap shows until the runner's own writes replace it. The wait comes
  before the hand-off is sent, so `admissionToStartMs` and
  `runnerWakeLeadMs` include it and `handoffMs` does not. Absent on later
  attempts, on hand-offs made again, and from an older state store or
  runner.
- `turn_latency.agentStageMs` is the runner's wait to stage a turn's input
  beside its thread's Agent object, which also loads the connector details
  (tool descriptions and input schemas) the turn's managed connections need
  before the Agent renders: on a thread's first turn, or after the object was
  evicted, that wait includes activating the object. Joined by
  `turnRef`, `agent_boot.sentToConstructMs` is the part before the Agent
  object's constructor. A turn that dispatched nothing, and a retry that
  reused an earlier dispatch, omit `agentStageMs`.
- `turn_latency.agentWakeLeadMs` is how long before staging a Cloudflare
  turn its Agent object was sent a wake, without waiting for it. The state
  store sends it as it hands the turn to its runner, to the instance the
  turn's plan will name (derived as the freeze derives it, and recorded in
  the inventory first), unless it already knows the turn freezes no plan: a
  stop, a plan already frozen, a react_only judgment, a command or an
  approval. The hand-off carries that wake to the runner, and when the
  frozen plan names the same instance the turn sends no second wake:
  `agentWakeSource` is `admission` and the lead counts from the state
  store's send (two clocks). Otherwise the turn wakes the object once its
  plan froze, and `agentWakeSource` is `plan`: an older state store, an
  evicted runner, a wake older than a minute, or a plan that names another
  instance. The object's activation overlaps the lead, so when the wake
  reached an object not in memory, the turn's `agent_boot` shows
  `firstMethod` `wake` and no staging boot follows it, and `agentStageMs`
  drops by up to the lead. Whether that wake activated the object is the
  `agent_boot` record's to say (joined by `turnRef`): the turn never waits
  for it. A turn that froze no plan (a retry that restored one, a replay, a
  stopped turn, a command) or staged nothing omits both fields.
- `turn_latency.startToStageMs` is the attempt's own work before it stages
  that input: memory and the plan, the opening status, the judgment, the
  lease check, the thread's context read, the usage admission, the thread
  title's record and the dispatch's preparation. The context read's Slack
  messages are read beside memory and the plan; the transcript's
  continuation, memory's visibility barrier and the people's names in it
  follow the plan. The title's Slack call goes once the plan, the lease check
  and the opening status are in, beside the judgment; its records stay after
  the basis (`titleMs` times the call). The installation's identity check
  and the start claim come before the attempt starts, in
  `admissionToStartMs`. The executor starts Clef's two calls on the head
  message's text as it picks the turn up (a thread runner, when its `begin`
  round trip returns), before both. The judgment adopts them when the start
  claim left the request as they read it (`earlyMs`), and otherwise asks
  Clef again (`rejudged`). So `interaction_judgment.basisMs` can be shorter
  than `clefMs`, and `startToStageMs` less `basisMs` is the work after the
  basis. A rejudged turn's first two Clef calls are dropped, and their
  tokens are not counted here; Clef has no usage record, so no customer
  pays for them. The model classifier is a provider call on the Agent's
  model: it starts in the judgment, once per turn, and is always metered.
  A basis the classifier records (`recordedBy: model`) therefore gains
  nothing from the early start.
  `admissionToStartMs` plus `startToStageMs` plus `agentStageMs` is
  admission to the input staged. Present exactly when `agentStageMs` is.
- `turn_latency` measures from `turn_jobs.enqueued_at` (durable admission)
  and from `turn_jobs.received_at` (receipt). A gateway delivery becomes a turn
  row only when an alarm drains the gateway inbox, so while a long turn holds
  the alarm it waits before admission: `receiptToAdmissionMs` is that wait
  (receipt = the inbox's `accepted_at`) and `receiptToFirstWriteMs` is the
  user-facing first-status latency. A direct installation on Cloudflare is
  admitted by the Worker over the state store's RPCs: its receipt is the
  host's arrival time for the request when the host passes one
  (`withSlackArrival`), else the Worker's clock when Core's handler started.
  It is sent to the state store with the wake above (`noteSlackDelivery`), so
  `receiptToAdmissionMs` is the Worker's admission chain, including a host's
  own work before Core (a health gate) and a state store that boots for it. A front desk hand-off's turn (the takeover row)
  takes its receipt from Chickpea's decision (`noteFrontDeskHandoff`), so its
  receipt fields measure the takeover's own admission chain, not the person's
  message; keep such rows apart when aggregating first-status latency. For
  Node admissions receipt equals admission. Rows admitted before this field
  existed omit the receipt fields.
  `firstWrite` names the first Slack effect the attempt saw acknowledged:
  `admission_status` (the status the state store showed before the hand-off,
  above), `agent_session` (Agent View processing), `activity_status`,
  `reaction`, `stream`, or `final`. A durations field is absent when it cannot be measured,
  for example `admissionToFinalMs` on a `deferred` terminal. A retried turn logs
  one record per attempt. A durable recovery notice runs a second `runTurn` in
  the same attempt, so a turn can log two records with the same `attempt`
  (`outcome: threw`, then `returned`); for first-status latency use the record
  with the lowest `receiptToFirstWriteMs` (or `admissionToFirstWriteMs` when
  the receipt fields are absent).
  `runRef` equals the `Slack presentation finalized` record's `runRef`, and
  `turnRef` is a hash of the turn job ID. Thread follow-ups admitted without a
  run ID carry neither `runRef` nor `attempt`; group them by `turnRef`.
- `modelToken` on `turn_latency` and `answer_release` is the model the turn
  ran with, and on `model_step` the model that served that request (Flue's
  provider and model id joined by `/`). It is a token (`modelToken()` in
  `runtime-latency.ts`): the provider and model id lowercased, every other
  character `_`, cut to 64 characters. `anthropic/claude-opus-5.5` logs as
  `anthropic_claude_opus_5_5`. It is `unknown` when the turn had no model,
  such as one that waits for Model providers to be repaired. Group by it to
  read any of the three records per model.
- `turn_latency.firstAnswerText` names where the attempt first showed answer
  text: `stream` when Slack acknowledged a stream start carrying text, or the
  first text appended to a task-card stream; `final` when the terminal was
  delivered; `none` otherwise. A status, a reaction, a task card or a mid-run
  reply is not answer text. `receiptToFirstAnswerTextMs` is message to first
  answer text as the person saw it. `receiptToShadowAnswerTextMs` is the same
  measure had the host released the answer by the rule `answer_release`
  shadows: the earlier of the release and the answer Slack showed, and equal to
  `receiptToFirstAnswerTextMs` when the rule would not have released or would
  have retired its release. The release time is when the reader saw the text
  that crossed the hold, before the Slack call a real release would make.
  Compare the two over rows whose `final` is `delivered`: an attempt that
  delivered no terminal can carry the shadow time alone.
- `turn_latency.receiptToAnswerVisibleMs` (and `admissionToAnswerVisibleMs`)
  is message to the moment Slack acknowledged the terminal call that completes
  the reply's first message: the stream start that carries it, the stop that
  adds its rest, the update that replaces it, or the post. `receiptToFinalMs`
  is later: it also waits for the stream's stop, the reply's cards and the
  status clear. Both are absent on an attempt that showed no reply text of its
  own, such as one that replays a reply an earlier attempt delivered. On a row
  whose `firstAnswerText` is `final`, `receiptToFirstAnswerTextMs` equals
  `receiptToFinalMs`, so read this field for when the text showed.
- `answer_release` is a shadow of the host release rule
  (`src/slack/answer-release.ts`) and changes nothing in Slack. The rule
  releases a model step's text once its settled prefix (what
  `streamableSlackMarkdownPrefix` would stream, so the redaction hold applies)
  holds `holdChars` characters and no tool call has appeared in the step.
  `outcome` is `below_hold` when no step reached the hold, `released` when one
  did and nothing followed, `retired` when a tool call, a blocking data part or
  a reset followed the released text (`late`: `tool`, `presentation_tool` for a
  table, display or interactive tool, or a `block` token), and `blocked` when a
  blocking condition came before any release (`block`: `draft_replacing_tool`,
  `file_delivery`, `interactive_component`, `agent_creation`, or
  `conversation_reset` when a snapshot replaced the step boundaries). Nothing
  releases after a retirement. `releaseChars` is the settled length at the
  release, `releaseHoldMs` the time from the releasing step's first text to the
  release, and `releaseToLateMs` how long retired text would have shown.
  `toolSteps` counts model steps that called a tool and `answerSteps` steps
  that completed without one (more than one means the response continued after
  an answer). `preToolTextN` counts tool steps whose settled text before their
  first tool call reached N characters, so a reply retires at a hold of N when
  its `preToolTextN` is above 0. `finalAnswerChars` is the settled length of the
  last step that completed without a tool call: the reply would release at a
  hold of N, and keep its release, when it is N or more and `preToolTextN` is
  0. `displayParts` and `keySetupParts` count the
  display component (cards, chart, details) and key-setup data parts the
  response wrote. Neither blocks in the shadow, and the release keeps both
  terminal at first, so a `released` row with either above 0 is a reply it
  would not stream yet. `taskCardStream` is true when Slack accepted native
  task card rows on the reply's stream before its terminal: the stream opened
  as the card, or a milestone added rows to an open stream. The release does
  not stop and delete such a stream, since the card would go with it, so count
  its retirements apart. Lengths are counts only; no text is logged. A fault in
  the shadow logs no record for that attempt. On Cloudflare the reader polls
  the response (every 150 ms while chunks arrive, 750 ms once it is quiet) and
  reads a page's chunks at one time, so a `releaseHoldMs` or `releaseToLateMs`
  of 0 means both ends came in one page: such a retirement is one a release
  that waits for its page would never show. A reattached attempt reads its
  response again from the start, so its times are replay times: prefer
  `attempt` 1. Join it to `Slack presentation finalized` by `runRef` for the
  offer and policy outcome.
- By default, eligible Slack turns use host release with a hold of 120 settled
  characters. Explicit `CHICKPEA_SLACK_ANSWER_RELEASE=host` works the same way.
  `CHICKPEA_SLACK_ANSWER_RELEASE_CHARS` overrides the hold. In `declared` mode
  the shadow still runs, but early text requires a successful `stream_answer`.
  For host release, `answer_release.hostRelease` records the delivery outcome.
  It can be `released` (the answer streamed), `retired` (a tool call,
  another step, a reset or a blocking data part followed, and the host deleted
  the stream or it never reached Slack), `corrected` (one followed on a stream
  that carries the task card, which the final corrects instead), `below_hold`,
  or `blocked` (`hostBlock`: the shadow's tokens plus `display_component`,
  `key_setup`, `structured_output` for a data part outside the release's list,
  and `identity_conflict`). `hostLate` names what followed (the shadow's `late`
  tokens plus `step`). `retiredVisibleMs` is how long Slack showed retired text,
  from the acknowledgement of its first text to the deletion. It is absent
  when the text never reached Slack, and when Slack refused the stop or the
  delete: the text then stays until the final deletes it, and a
  `released answer retirement failed` warning marks the turn. Text the host
  retired is not the answer, so `turn_latency.firstAnswerText` is then the
  final's. The `Slack presentation finalized` record's `policyOutcome` for a
  host release is `host_released_` and the delivery outcome: `progressive`,
  `corrected`, `fallback` when the final posted fresh after a retirement
  (or after a stream Slack refused; `hostRelease` tells them apart), or
  `terminal_only` when no released text reached Slack before the final.
- `gateway_delivery` is logged when a delivery reaches admission: by
  `TagStateStore.receiveGatewayHttp` for HTTP push (after signature
  verification; challenges and rejected signatures log nothing) and by the
  `SlackGatewaySession` socket intake once the delivery's receipt is settled.
  The socket intake admits up to 6 deliveries at once, in arrival order within
  one Slack thread (a whole DM, a channel, or a user for events without a
  thread), and acknowledges each when its own admission returns. `source` is
  `store` for an `admitGatewayDelivery` call (`queueMs`: wait for the thread
  and a slot; `admitMs`: the call itself; `inFlight`: admissions already
  running), `recent` for a Slack retry of a delivery this session object
  admitted or was admitting in the last 5 minutes (answered `duplicate`
  without a store call), and `filter` for this app's own messages, own stream
  edits (`message_changed` of its own message), and own reactions (own means
  `user` is the bound bot user, or, with no `user`, `app_id` or
  `bot_profile.app_id` is the bound app, as on a persona `bot_message`), which are
  acknowledged without admission (`outcome: filtered`, `filterReason`
  `own_message`, `own_message_changed`, or `own_reaction`). `eventType` and
  `subtype` are Slack's fixed event names, never content. The session
  checkpoint is no longer written per delivery: only on a health or phase
  change, and for a heartbeat alone at most once a minute.
  `lagMs` (HTTP only) is receipt minus the gateway's signed `issuedAt` for that
  attempt; socket frames carry no gateway timestamp. `slackLagMs` is receipt
  minus the Slack event's `event_ts` (else the whole-second `event_time`), so a
  large `slackLagMs` with a small `lagMs` means the gateway itself received the
  event late (for example a Slack retry), while a large `lagMs` means the
  gateway held it. The `session*` fields (socket only) are the delivering
  runner's phase and checkpoint when the frame arrived: `sessionAgeMs` is time
  since that session became ready, and `sessionAttempt` the reconnect count.
  A late event on a session younger than its lag was not flushed when the
  session connected. Clock skew between Slack, the gateway, and Cloudflare is
  not corrected; a negative lag is logged as 0.
- Deploy readiness (`POST /internal/deployment/ready`, polled by `npm run
  deploy`) passes only after the new version's `SlackGatewaySession` is healthy
  and the gateway answers a `session.ping` on its socket within 5 s. Local
  session health trusts a silent socket until the 90 s heartbeat timeout, and
  the gateway answers only the socket it holds as the binding's authenticated
  session. The probe logs `component: "slack_gateway"`, `event:
  "session_confirmed"` or `"session_unconfirmed"` (`generation`,
  `versionId`); an unanswered probe also restarts the
  session, and the deploy prints `Still waiting: the Slack gateway did not
  answer on this version's session; reconnecting it.` HTTP delivery has no
  socket and is not probed.
- The three reply measures read from one `turn_latency` record, all from
  receipt: `receiptToFirstWriteMs` (first status), `receiptToModelStartMs`
  (model start: the turn's first Flue dispatch is about to be sent), and
  `receiptToFinalMs` (end to end). Model start is absent on an attempt that
  reattached to a dispatch an earlier attempt sent. `modelSteps` counts the
  model steps the attempt's reply observation saw start for its submission
  (Flue's per-step turn id), `toolCalls` its tool calls (an answer
  declaration excluded), and `toolMs` the tools' own reported durations
  summed; a reattached observation that begins with a snapshot sees only the
  later steps. `model_step`, joined by `turnRef`, is the full per-request
  record.
- `model_step` is logged in the object that runs the model (a Slack thread's
  Agent object on Cloudflare), from Flue's observations: `firstTokenMs` is
  from Flue's `turn_request` to the request's first streamed text, thinking or
  tool-call arguments, `firstTextMs` to its first non-empty text (absent when
  the request wrote none), and `durationMs` is Flue's own duration for the
  request. `upstreamFirstTextMs`, from the same start, is when the provider's
  first non-empty answer text reached the model access proxy's fetch, before
  any parser read it: Anthropic's first `text_delta` or OpenAI's first
  `response.output_text.delta`. It is absent for other providers and for a
  request that wrote no text. A `firstTextMs` close to `durationMs` means the
  step's text reached Flue all at once at its end. If `upstreamFirstTextMs` is
  close to it too, the text reached the Worker late: the provider held it, or
  the network path to the provider did, and the field cannot tell which. If
  it is more than about 1 s before `firstTextMs`, the text waited inside the
  Worker. A gap of up to 1 s is Flue's own: Flue reports a text delta once
  its record is written, and it writes streamed deltas at most once a second.
  `inputTokens` excludes the cached input `cachedInputTokens` counts,
  so the prompt cache's hit rate is `cachedInputTokens / (inputTokens +
  cachedInputTokens + cacheWriteTokens)`. Token fields are absent when the
  provider reported no usage. `toolCalls` counts the tool calls in that
  response. Only Slack thread requests carry `turnRef`. The size fields are
  measured at `turn_request`, so a request the provider refused still carries
  them: a failed step with a `largestToolResultBytes` near the model's window
  points at that tool's result.
- `systemPromptHash` and `toolsHash` are the first 8 hex characters of the
  SHA-256 of the request's system prompt and of its tools as JSON, as Flue
  assembled them, before the proxy's payload hook. `systemPromptBytes` and
  `toolsBytes` are their UTF-8 sizes. They say that a part changed, never
  what it holds. A step with `cacheWriteTokens` above 0 whose
  `systemPromptHash` differs from the same Agent object's previous step is a
  rewrite after the system prompt changed, as when the Agent's instructions
  did. The Agent's memory usually is not in it: a thread's first turn and
  the turn after a memory change carry the memory in their Slack message
  (`src/memory/thread-memory.ts`). The system prompt carries it, and changes
  once, only after a compaction, after a change to a memory over 16 KiB, or
  in a thread that started before this placement. Each pair is absent when
  the request has no such part.
- `toolResultBytes` and `toolResultTopBytes` size the tool results a request
  carries, the reading a bound on one result is chosen from. A result's size
  is the UTF-8 bytes of its text as the request carries it, so a result its
  tool already cut counts at its cut size. Flue's events replace an image's
  data with a placeholder, so an image counts 0. `toolResultBytes` is the
  sum, 0 when the request has no tool results. `toolResultTopBytes` lists the
  largest 10 sizes, largest first and comma-separated, such as
  `108601,31022,2048`, and is absent when the request has none. Each request
  of a thread sends its earlier results again, so read a thread's last step,
  not a sum over its steps.
- More `model_step` fields say why a step's prompt cache missed and what
  held its end. The model access proxy reports all but
  `sincePreviousRequestMs` as the request settles, so a request it refused
  before sending carries none of those.
  - `cacheWrite1hTokens` and `cacheWrite5mTokens` split `cacheWriteTokens` by
    lifetime, from the provider's final usage: Anthropic's
    `cache_creation.ephemeral_1h_input_tokens`, and the rest of
    `cache_creation_input_tokens`. Both are absent for providers that do not
    report the split, OpenAI's included.
  - `sincePreviousRequestMs` is from the start of the previous model request
    the same Agent object made, of any purpose, to this request's start.
    Each isolate keeps the last start of up to 256 Agent objects in memory
    and writes nothing. The field is absent on an object's first request in
    its isolate: a new thread, or
    the first request after the object left memory with its isolate. It is
    also absent after 256 other objects made requests in that isolate since
    the object's last one. A first
    step with `cachedInputTokens` 0 and `sincePreviousRequestMs` above
    300,000 points at a 5-minute cache entry that expired.
  - `sharedPrefix` is the shared prompt prefix the request carried, the ID
    its platform charge receives (`user/interactive_streaming`: the Agent
    kind, then the capability tools mounted after the universal ones). It is
    `none` when a payload hook ran and the request carried no shared
    prefix: a miss, a reduced request, or OpenAI's cache sharing, which
    names none on a platform-funded or an own-key request. It is absent when
    no hook ran, or only the tool result clearing's, as on an own-key
    Anthropic request.
  - `chargeWaitMs` is how long the proxy held the step's end (Pi's `done` or
    `error` event) to build its usage record and settle a platform-funded
    request's charge, at most 2 s. It is 0 on a customer-funded request,
    which holds nothing for a charge.
  - `thinkingBlocksDropped` counts the thinking blocks the provider dropped
    from the request before the model read it: the `thinking_dropped`
    entries of Anthropic's `input_transformations`. `thinkingDropReasons`
    lists their reason codes, sorted and comma-separated, never a block or
    its path: `prefix_binding_mismatch` (the system prompt, the tools or an
    earlier message changed after the block was written, as when the Agent's
    memory did), `model_binding_mismatch` (the thread moved to a model that
    cannot read the block), `organization_binding_mismatch` (another account
    wrote it), any later code as sent, or `other` for a value that is not a
    code. Anthropic reports the list only to a request that sends the
    `thinking-binding-controls-2026-08-01` beta, which pi-ai sends where it
    asks the provider to drop a block that no longer matches. Such a step
    carries 0 when nothing was dropped. A step without the field got no
    report: another provider, a model pi-ai sends no such beta for, or a
    request refused before it was sent. The proxy reads the list from pi-ai's
    parsed stream events (`onProviderStreamEvent`): on `message_start`, and
    again on the last `message_delta` after a mid-stream fallback, which
    replaces it. Flue's `turn` observation does not carry it.
  - `clearedToolUses` and `clearedInputTokens` are the tool uses, and the
    input tokens of their results, that Anthropic cleared from the request's
    prompt with tool result clearing on (`CHICKPEA_ANTHROPIC_TOOL_RESULT_CLEARING`,
    see [operations](operations.md#clear-old-tool-results-on-anthropic)).
    They come from the response's `context_management.applied_edits` and
    count every earlier clearing too: each request sends the whole history,
    and Anthropic clears it again. Both are 0 when the request asked for
    clearing and nothing was cleared, and absent when it did not ask. A step
    whose `clearedToolUses` rose since its thread's previous step is a new
    clearing, and its `cacheWriteTokens` is the cache rewrite that cost.
    `inputTokens` and the cache fields already count the prompt after
    clearing.
- `compaction` is logged when Flue's compaction of an agent's context ends,
  from its `compaction_start` and `compaction` events.
  - `tokensBefore` is Flue's estimate of the context it compacted
    (`compaction_start`'s `estimatedTokens`): the last successful response's
    reported usage, plus about 4 characters a token for any message after
    it.
  - `trigger` is `threshold` when the last response's reported usage passed
    the model's window less Flue's reserve after a turn (980,000 tokens for
    a 1,000,000-token window, Flue's default), `overflow` when the provider
    refused a request as too large, or answered one with usage above the
    window, and Flue compacted before any retry, or `manual`.
  - Flue compares the response's usage alone with its line, so after
    `threshold` `tokensBefore` is that number unless messages follow the
    response. After `overflow` Flue compared nothing. The refused request
    reported no usage, so `tokensBefore` is the last successful response's
    usage plus the 4-character estimate of what came after it, and it can
    read below the window.
  - `summaryOutputTokens` is the summary's output tokens across Flue's one or
    two summary requests, whose `model_step` records carry `purpose`
    `compaction` and `compaction_prefix`. A failed compaction (`outcome`
    `error`) carries none.
  - `messagesBefore` and `messagesAfter` are Flue's message counts. Both
    count the leading system message, and `messagesAfter` also counts the
    summary, so an Agent with a system prompt kept `messagesAfter` - 2
    messages word for word.
  - Flue does not count the tokens it kept. It walks back from the end with
    the same estimate, keeps only the index where it cut, and puts no token
    count in its events, so the record has no kept-token field. After an
    `overflow` compaction, the next `agent` step of the same turn reports
    the context the provider counted.
  - Each isolate remembers a started compaction for up to 256 Agent objects.
    A record whose start its isolate did not see has no `trigger` or
    `tokensBefore`.
- A Slack or routine Agent's `model_step` includes available provider facts and a
  recognized `errorCode` for a failed request. An empty response with no
  tool call on an otherwise successful agent step carries `blank: true`.
  A later retry can still succeed.
- On that same record, look for `providerFailureKind` set to
  `http` with `providerHttpStatus` and the error body's `providerErrorType` and
  `providerErrorCode`, or `provider_stream_error` with `providerErrorCode` for
  an error inside the stream. pi-ai drops the code of an error OpenAI sends as
  an SSE `error` event, so Chickpea reads it from the stream itself on its
  OpenAI route (`src/model-compat/provider-stream-errors.ts`) and adds it to
  the step's line. Codes are OpenAI's fixed vocabulary, such as
  `context_length_exceeded` or `invalid_prompt`.
- `store_boot` makes a state store that left memory visible: its time against
  a delivery's arrival is the boot the delivery waited for. No caller sends
  its clock to the store, so it has no `sentToConstructMs`; `cold` means the
  isolate's first state store, as for the runner.
- `residency_hold` shows when the state store's hold started, moved and
  ended. Read it beside `store_boot`. A `store_boot` before the latest
  `holdEndsAt`, with no `expired` record between them, is a store that left
  memory while held: a deploy, or the platform closing it with its timer
  pending. The `first_call` or `alarm` record after that boot shows it holding
  again. A renewal that moves nothing is not logged, so expect two records
  for each person's turn, a `chain` every 14 minutes of a longer window, and
  one `expired`. A record logged inside a held invocation reaches Workers
  Logs when that invocation ends. Workers Logs adds the store's
  `$workers.durableObjectId`; the record carries no id of its own.
- `state_rpc_summary` counts every state store call of its scope, timed at the
  caller, where `state_rpc` logs only slow or sampled calls. A round is a run
  of overlapping calls: one starts while none is in flight. `busyMs` is the
  time at least one call was in flight, and `totalMs` the sum of the calls'
  times. `slack_delivery` covers Core's direct handler and the admission
  chain it starts, and is logged when that chain ends (deliveries that start
  none log nothing); `receiptToStartMs` is the time before Core's handler
  started, which is the host's work when the receipt is the host's arrival.
  `turn` covers one attempt, logged right after its `turn_latency`; the
  `*BeforeModelStart` fields are the calls made before the dispatch was sent.
  A scope that made no call logs nothing, so a Node install logs none.
- `stalledReads` and `reason` show how a turn's Agent object recovered from
  an interruption. When the object is cut mid-run, a read the turn had in
  flight to it can stay unanswered for minutes while the run resumes on a new
  instance. A read that has not answered after 10 s is joined by a fresh read
  through a new stub, the first answer wins, and the reply arrives once the
  resumed run settles: `stalledReads` on a delivered attempt counts those
  reads. A fresh read that fails is dropped while another is still in flight.
  `stalledReads` times 10 s is about how long the attempt's reads went
  unanswered. Compare the end of that wait with the resumed instance's
  `agent_boot`: within about 10 s of it, a fresh stub reached the new instance
  while the old read hung; minutes past it, fresh reads hung too.
  `reason: reply_read_interrupted` on a thrown attempt means a read failed
  with no other in flight, and the next attempt reattaches to the same
  submission.
  The settlement reads of coding jobs and test runs, and the coding task
  stop's wait, join a stalled read through a new stub the same way, and log
  no count.
  Count retries when `attempt` increases for the same `turnRef`. Read the
  preceding `turn_latency` record's `reason` to see why.
- `state_rpc` is logged by the calling isolate (a Flue agent Durable Object,
  CodingWorker, or the Worker), not by `TagStateStore`. Every call at or above
  250 ms, and every failed call, is logged with `slow`/`ok`; otherwise one call
  in 100 per isolate is logged as a baseline sample. The counters reset when the
  isolate restarts. Workers clocks advance only across I/O, so `ms` is the
  awaited RPC round trip including queueing in the singleton, not CPU time.
- A Slack turn on Cloudflare freezes a turn envelope when its dispatch is
  prepared: the Agent's liveness and repository grants, sandbox settings,
  OpenAI auth method, model catalog, GitHub App presence, and image model.
  The Agent and its coding workers fetch it once per turn
  (`method: 'slackTurnEnvelopeGet'`), so `configGetAgent` and reads of those
  settings should not appear from an agent isolate during such a turn.
  Secrets (provider keys, the GitHub App key, connector and OAuth tokens, the
  Browserbase key) and live authority checks are still read at use, and
  writes (usage, memory, reservations) still go to the singleton. A settings
  change or Agent disable made mid-turn applies from the next turn; a tool
  that fails on a frozen setting re-resolves it live once. Routine runs, Node
  installs, and turns dispatched before this existed read live throughout.

To query a deployed Worker, discover the `event` key with `/telemetry/keys`
(`keyNeedle: { value: 'event' }`), then filter the events query on it with
`{ key: '<verified event key>', type: 'string', operation: 'eq', value: 'turn_latency' }`
alongside the verified service filter. For a percentile, use a calculations
query with, for example, `{ operator: 'p95', key: '<verified admissionToFirstWriteMs key>', keyType: 'number' }`
grouped by `lane`. During a bounded live capture, `wrangler tail --search turn_latency`
(or `relay_alarm`, `thread_runner_alarm`, `state_rpc`, `state_rpc_summary`, `store_boot`, `residency_hold`, `model_step`, `compaction`, `gateway_delivery`) narrows the stream; `entrypoint` shows which
Durable Object logged a `state_rpc`. `npm run diagnose` does not project these
events; join them to a Run through `runRef` and the time window. On a Node
install the same objects print to the process log, for example
`{ component: 'runtime', event: 'turn_latency', ... }`; filter with
`grep "event: 'turn_latency'"`.

## Steering logs

Stops and check-ins decided at admission log one content-free line each, on
Cloudflare and Node alike. Neither carries message text, a stop reason, or a
Slack user, channel or workspace ID.

| Line | Fields |
| --- | --- |
| `[chickpea] steering.admission` | `outcome` (`stopped`, `check_in`, `stop_refused`, `check_in_refused`, `ended`, `unsettled`), `created` on `stopped` (`false` when the stop joined one already recorded), and `source: button` for Slack's Stop button (absent for a typed stop) |
| `[chickpea] steering.stop_button` | `outcome` for a Stop press that stopped nothing: `invalid` (unreadable event), `no_route` (not an Agent thread), `no_running_job`, `not_allowed` (no access and not told), `not_own_run` (an Agent app's press in a thread where no run speaks as its bot), or `app_not_live` (an Agent app that is not live, or whose token cannot be read) |

A stopped run's ending logs `turn_latency` with `outcome: stopped`. Filter a
bounded capture with `wrangler tail --search steering.` or, on Node,
`grep "steering\."`. See [Slack steering](slack-steering.md#operator-view)
for the retry warnings and the durable stop record.

## Agent app refusals

Each refusal Slack gives an Agent's own Slack app, or Chickpea's bot when it
invites that app's bot into a Channel (see
[Slack message identity](slack-message-identity.md#an-agent-with-its-own-slack-app)),
logs one structured `console.warn` object with `event:
"chickpea.agent_app.slack_refused"`. The Owner sees only the step's message,
and for `invite` nothing unless the fallback also leaves the bot out; this
line is for the operator. It carries no token, secret, or URL.

| Field | Value |
| --- | --- |
| `step` | `rotate` and `revoke` (configuration token), `release_handle`, `create`, `update` (adds the Request URLs), `icon`, `exchange` (the Allow callback), `uninstall`, `delete`, `invite` (Chickpea's bot inviting the app's bot into a Channel the Agent was added to) |
| `agentId`, `appId` | The Agent and its Slack app, or `null` before Slack names the app; `rotate` and `revoke` name neither |
| `channelId` | `invite` only: the Channel |
| `code` | Slack's error code, such as `invalid_manifest` or `ratelimited`. `invite` also logs `credentials_unavailable` when Chickpea's bot token cannot be read, so nothing was sent, and `failed` when Slack gave no answer |
| `errors` | Up to five manifest pointers such as `/features/bot_user/display_name`. Unknown fields become `unknown`. Slack's explanations are omitted. Calls without a manifest give `[]`. |

Filter a bounded capture with `wrangler tail --search agent_app.slack_refused`.

Removing a configuration token, or replacing it with a paste, retires the
pair at Slack with one rotation and up to two revokes (see
[Slack message identity](slack-message-identity.md#the-configuration-tokens-limits)).
A refusal logs `slack_refused` as above. A call Slack did not answer logs one
`console.warn` object with `event: "chickpea.agent_app.token_retire_failed"`,
`step` (`rotate` or `revoke`), and `error`: the reason, such as
`network_error`, `timeout` (each of these calls waits at most 5 seconds) or
`http_502`, or the error's name for a fault in Chickpea. A revoke logs only
once its one retry has also failed. A failed revoke changes nothing else, and
a stored access token Chickpea's record shows as expired is not sent, so an
ordinary removal logs nothing. Neither line carries a token. Filter with
`wrangler tail --search agent_app.token_retire`.

## Deliveries that add no turn

A Slack event, or another delivery of the same message, that routing accepted
but whose turn was admitted already logs one structured `console.info` object
with `event: "chickpea.turn.not_admitted"`, `reason: "already_admitted"`, the
routed `agentId`, and `delivery`: `installation` (Chickpea's own app) or
`agent_app` (an Agent's own Slack app). Nothing is posted in Slack for it. One
line per Channel mention of Chickpea is expected, since Slack sends that
mention as two events. A line naming an Agent that never answered the message
points at routing: both deliveries of a message should admit the same turns.
Such a delivery of a message naming several Agents also admits any of the
others whose turn is not queued yet, so a delivery that stopped partway is
finished by the next one.
Filter a bounded capture with `wrangler tail --search turn.not_admitted`.

## Memory lease failures

A turn whose memory lease is refused ends with the generic notice that the
agent run failed before completion. Before posting it, Core logs one
structured `console.warn` object with `event: "chickpea.turn.agent_failure"`,
`reason: "memory_delivery_lease_rejected"`, the `agentId`, and `stage`:
`before_run` (refused before the model ran) or `after_run` (refused before the
answer was delivered). When the answer had begun streaming, the notice
replaces the streamed message, marked `_Corrected_`. The lease checks access
only. It holds while the Agent is enabled and not archived, the installation
is not revoked, the bot delivering the reply is the installation's or the
Agent's own live app's, and, in a Channel or group DM, Slack still reports the
same open conversation with both the person and that bot as members, and in a
Channel the Agent's grant stands. Memory is not part of the lease: another
run's save or a forget never holds back a reply, and the next turn's prompt
reads memory fresh. A routine's result uses the same lease. A turn whose memory could not be
prepared is quarantined: its lease always fails, so its line says
`reason: "memory_quarantined"` instead, and the preceding `memory_metric`
line with event `quarantine` gives the cause. The turn's preceding
`memory_metric` lines show `delivery_lease` otherwise. Filter with
`wrangler tail --search agent_failure`.

## Agent schedule control rejections

When Admin pauses, resumes, or deletes an Agent's schedule and the routine
state refuses the action with a 400, the response carries only the error
code. Core also logs one structured `console.warn` object with `event:
"chickpea.admin.schedule_control_rejected"`, the `agentId`, `scheduleId`,
`action` and `code`. Stale versions (409) and missing schedules (404) are not
logged. Filter with `wrangler tail --search schedule_control_rejected`.

## Connection logs

MCP connector traffic and OAuth credential renewal each log one structured
console object per event, on Cloudflare and Node alike. Neither carries a
token, client id, URL, tool argument, result, or provider error text.

| `event` | Emitted | Fields |
| --- | --- | --- |
| `chickpea.mcp.http` | Once per HTTP request an Agent turn sends to an MCP server. A turn answers a Streamable HTTP connection's optional `GET` stream, and every `GET` until its tool listing completes, itself with 405, so those requests are neither sent nor logged; after the listing, a `GET` that resumes a tool call's stream is. Setup, checks, `inspect_connection` and identity reads answer the optional `GET` themselves too and never send it. Workers' automatic fetch span for an outbound request records any 4xx at level `error`, an MCP server's normal 401 sign-in challenge included, so a span's level alone doesn't mark an MCP failure; a turn's failures are this line's `outcome` A `tools/call` line is logged when its body ends, fails or is cancelled; every other line when its headers arrive | `connectionId`, `authMode`, `rpcMethod`, `toolName` (tool calls only), `httpMethod`, `status`, `outcome` (`ok`, `stream_unavailable` for a 405 to the optional `GET` stream, `http_error`, `network_error`), `durationMs` (to the response headers), `requestBytes`, `responseBytes` (for `tools/call`, the bytes the client read, counted as they stream; a legacy SSE call's answer arrives on the `GET` stream, so its POST counts only the server's acknowledgement. Otherwise `Content-Length`, when sent) |
| `chickpea.mcp.tool_result_bounded` | Once per MCP tool result whose text for the model is over 128 KiB. Chickpea first drops Flue's `Structured content:` copy when the server's next text block is the same JSON, and keeps the server's text. A result still over the bound is cut at a character boundary and ends with a note telling the model it was cut and to narrow the request: fewer rows, a shorter time range, or fewer fields. A tool error is never changed | `connectionId`, `toolName`, `originalBytes`, `keptBytes`, `duplicateDropped`, `cut`. Never the result's text |
| `chickpea.mcp.tools_missing` | Once per complete tool listing of an MCP connection, Streamable HTTP or legacy SSE, that leaves out tools the Agent may use; the rest still mount. A listing completes at a page without a next cursor, or with one the client already sent | `connectionId`, `missing` (granted tool names the server no longer lists), `taskOnly` (granted tools it lists for task-based execution only, which Flue skips), `listedCount` (tools the server listed), and on a Meta Ads connection `schemaRequires` when present: granted tools the server lists that Chickpea does not mount, each with the arguments its live schema requires outside the tool's reviewed arguments. An empty list means the connection holds no usable reviewed schema for that tool, so an Admin reconnects Meta Ads to review it again. Tool and argument names only: at most 20 arguments a tool, and `(other)` for one that is not a short identifier. A mounted Meta tool shows the model only its reviewed arguments |
| `chickpea.mcp.tools_drift` | Once per observed complete tool listing of a reviewed MCP connection whose tool names differ from the names stored for it (a tool added or removed), whether or not Chickpea records the new listing. A listing that changes only a schema or read hint logs nothing here. `recorded` says whether this listing was stored; when `false`, the stored names are unchanged and the next listing logs the same difference again until the refresh interval allows a record. `info` level, not a warning | `connectionId`, `total` (tools the server listed), `recorded`, `added` (listed names not stored), `removed` (stored names no longer listed), `grantedNotListed` (granted tool names the server no longer lists, which the Agent loses; the `chickpea.mcp.tools_missing` line names the same on a turn). Each name list holds at most 20 tool names. Tool names only, never descriptions, schemas or arguments. An operator reads `grantedNotListed` first: a granted tool that vanished means an Admin must review the connection's tools again |
| `chickpea.key_sending.dropped` | Once per connection account write whose stored key-sending settings (`keySending`, `hostPaths`) were removed because they no longer agree with the account's other fields, other than an Admin's own switch to a managed or sign-in connection. A `console.warn` carrying a JSON string. The dropped settings held a key no build reads, so the write left the connection with no key to send | `connectionAccountId`, `lifecycle` (`draft`, `active`, `needs_attention`, `archived`). Ids and a state only: never a key, a host or a header name. An operator looks up the account by that id and has an Admin set its key again through the setup page |
| `chickpea.mcp.tools_list_refused` | Before an MCP connection fails because Chickpea could not narrow its tool listing to the Agent's tools. Until the listing completes, this covers every request's answer, `initialize` included. On Streamable HTTP the matching `chickpea.mcp.http` line has `outcome: network_error` and the `rpcMethod`. On legacy SSE, where every answer arrives on the GET event stream, the refused event is dropped and each answer the stream still owes reaches the client as a JSON-RPC error with the same reason, so no HTTP line marks it; a refusal while no answer is owed, such as an answer that arrives before its request, drops the event and the connection goes on | `connectionId`, `reason`: `no-granted-tools` (none of the Agent's tools is listed), `no-tools-capability` (the server's `initialize` answer declares no tools), `status` or `content-type` (the answer is not a 200 JSON or event-stream body, such as a 202 that sends it elsewhere), `no-response` (the body holds no answer to this request), `response-id` (it holds an answer to another request, or one without an id; on legacy SSE, an answer to no request sent while the listing is open), `batch`, `invalid-json` (on legacy SSE, a message event that is not JSON), `json-rpc` (an answer the MCP client would not read as one, such as an error without an integer `code` and a string `message`), `tool` (a malformed listing), `response-size` (over 8 MB), `response-deadline` (over 30 s), `rewrite` (Meta's account helper is listed twice). Never the server's text |
| `chickpea.mcp.connection_unavailable` | Once per submission attempt for each optional MCP connection Flue could not connect; the turn runs without any of its tools. The reason comes from the HTTP status or error type the connection's own requests met, else from fixed wording: Flue's, the MCP client's, and Chickpea's own listing refusals, which on legacy SSE reach Flue only as a JSON-RPC error's message | `connectionId`, `reason`, `status` (the HTTP status, for `auth` and `http_error` read from an answer), and `flueInstanceRef` and `flueSubmissionRef`, the hashed references `run.correlation` also carries. `reason`: `auth` (the server answered 401 or 403, or Chickpea could not supply the connection's credential), `policy_changed` (the connection, or the requester's access to it, changed after the turn was planned), `tools_list_refused` (Chickpea could not narrow the tool listing; the `chickpea.mcp.tools_list_refused` line before it names why), `http_error` (any other HTTP error status), `network` (no HTTP answer arrived), `timeout` (no answer within the MCP client's 30 s), `blocked_url` (a redirect left the configured origin or reached a private address), `allowlist` (Flue's own tools allowlist names a tool the server does not list), `task_support` (that allowlist names a tool that needs task-based execution); Agent turns pass Flue no allowlist on either transport, so neither is expected, `duplicate_tool_name` (two listed tools have the same name once Flue makes names safe), `other` (anything else, such as a JSON-RPC error answer). Never Flue's message: it can list the server's tools or quote the server |
| `chickpea.meta_ads.account_envelope_extra_keys` | Once per Meta Ads account-helper answer whose account list sits beside top-level keys Chickpea does not know. Chickpea ignores them: the result it forwards is rebuilt from the approved accounts alone. An answer without exactly one account array, or one that signals more pages, still fails | `connectionId`, `keys` (the unknown key names, never their values: at most 20, and `(other)` for one that is not a short identifier) |
| `chickpea.meta_ads.grant_kept_through_schema_change` | Once per Meta Ads rediscovery (a reconnect or sign-in) that keeps selected tools whose input schemas changed, because the reviewed contract still admits them with the same ad account field. A selected tool that no longer passes is dropped without a line | `tools` (the kept tool names) |
| `chickpea.meta_ads.budget_history_refused` | Once per Meta Ads Budget history answer Chickpea does not pass on: one it cannot read, which fails the call, or a Meta error, which becomes a short error result. A 401 is not refused: it goes back to the MCP client as its status alone, so the client renews the sign-in and retries once | `reason` (the reason code the model also reads, such as `upstream-status`, `activity-entries`, `tool-error` or `provider-error`), `status` (Meta's HTTP status). Never what Meta sent |
| `chickpea.oauth.refresh` | Once per OAuth credential renewal outcome (MCP and Google API connections) | `lane` (`mcp`, `api`), `connectionId`, `trigger` (`turn`, `admin`, `keepalive`, `unauthorized`), `outcome`, `reason`, `tokenDeleted`, `tokenAgeMs`, `durationMs` |
| `chickpea.oauth.keepalive` | Once per credential keep-alive sweep, every ten minutes from scheduled maintenance | `credentials` (ready OAuth connections checked), `due`, `renewed`, `unavailable`, `rejected`, `skipped` (another caller was renewing, or the connection changed meanwhile), `failed` (an unexpected error, also logged as a `[chickpea] OAuth keep-alive could not renew a credential` warning with its error code), `deferred` (left for the next sweep; the oldest credentials go first), `durationMs` |

`chickpea.oauth.refresh` outcomes:

- `refreshed`: the provider issued a new access token.
- `unavailable`: the renewal failed transiently (network, timeout, 5xx,
  `temporarily_unavailable`); the credential was kept for the next try.
- `rejected`: the provider refused the grant (`invalid_grant`,
  `unauthorized_client`, or `invalid_client` for a dynamically registered MCP
  client). The credential is deleted and the connection account moves to
  Needs attention with its dependent schedules paused.
- `expired`: an access-only credential passed its expiry and cannot be renewed.
- `missing`: a ready connection account has no stored credential. The account
  moves to Needs attention.

On later turns, an Agent bound to a team connection in Needs attention, or one
whose admin sign-in was started but not finished, is told which connection is
unavailable and says that an admin must reconnect it in Admin. A personal
connection instead offers the member a reconnect link.

`reason` is the provider's registered OAuth error code, `http_<status>` when
the provider sent none, `network` or `timeout` for a failed request,
`invalid_response` for an unusable token response, or `other` for an
unrecognized code (the MCP lane reports unrecognized codes as `server_error`). `tokenAgeMs` is the time since the credential was issued or
last renewed; a `rejected` line with a large `tokenAgeMs` after a quiet period
points to an expired refresh token. An account that was reconnected or renewed
concurrently is never demoted by a late report.

### Static keys a service stops accepting

A turn that gets a 401 from an API connection's key (`connection_request`) or
an account-backed MCP server's key (a bearer, or a required credential header)
runs one confirming check with the saved key: the connection's own check, at
most once per account per five minutes in each isolate. Only a 401 from that
check confirms. OAuth and optional keys never take this path. In record mode
the failing request does not wait for the check; in act mode it waits at most
10 seconds. A slower check still demotes and sends the DM, but that turn reads
no note.

`CHICKPEA_CONNECTION_HEALTH_ACTIONS` decides what a confirmed rejection does.
Unset, or any value but `act`, logs it and changes nothing. `act` moves the
account to Needs attention, pauses its dependent schedules, and sends one Slack
DM, with a Replace key button to the Agent's Connections tab in Admin, to the
personal connection's owner, the team connection's creator while an Owner or
Admin, or else the workspace Owners. Saving a new key in Admin, on a setup page,
or in Slack makes the account ready and resumes those schedules.

| `event` | Emitted | Fields |
| --- | --- | --- |
| `chickpea.connection_health.key_rejected` | Once per confirming check that got 401 | `workspaceId`, `agentId`, `connectionAccountId`, `connection` (`api`, `mcp`), `checkedAt` (`tools_list`, `path`, or `prefix` when an API check could only GET the connection's bare first path prefix; logged only when the check got an HTTP answer), `code` (`key_rejected`, or `needs_sign_in` when an MCP server's 401 now asks for a sign-in), `status` (401), `mode` (`record`, `act`), `action` (`would_demote` in record mode; `demoted`, or `superseded` when another write changed the account first), `schedules` (paused, or that act would pause), in act mode `asked` (`person`, `owners`, `nobody`), and `schedulePause: failed` when the account was demoted but pausing its schedules failed |
| `chickpea.connection_health.unconfirmed` | Once per confirming check that did not get 401; nothing changes | `workspaceId`, `agentId`, `connectionAccountId`, `connection`, `code` (the check's reason code, or `ok`), `status` and `checkedAt` when the check got an HTTP answer, `mode` |
| `chickpea.connection_health.failed` | When the confirming check could not run; nothing changes | `connectionAccountId`, `error` (the error's name) |
| `chickpea.connection.schedule_resume_deferred` | When a key or sign-in made an account ready but its paused schedules could not be resumed; the next ready transition resumes them | `connectionAccountId` |
| `chickpea.connection_health.key_missing` | When a turn finds a ready API connection's key slot empty; no request is sent | `workspaceId`, `agentId`, `connectionAccountId`, `connection`, `code` (`key_missing`), `mode`, `action` (`would_demote`, `demoted`, `superseded`), `schedules`, and `schedulePause: failed` |

In record mode, compare `key_rejected` with `unconfirmed` lines to see how
often a turn's 401 is a dead key rather than one endpoint refusing it. Some
services answer 401 at their bare prefix whatever the key, so a `key_rejected`
line with `checkedAt: prefix` is weaker evidence than one with `path`. Keep
`act` off until API connections check a stored read path.

The keep-alive sweep runs as its own scheduled duty, alongside Work
maintenance rather than inside it, and renews any credential with a refresh token and an expiring
access token once it has gone eight hours without renewal, including while the
connection is unused, because some providers expire refresh tokens after as
little as a day of inactivity. It renews at most ten credentials per sweep. A
failed renewal keeps the credential and is retried on each sweep for an hour,
then hourly, until it succeeds or the provider rejects it.

When an MCP server answers `401` to an OAuth connection's current access token,
the one retry the MCP client makes renews that credential first, with trigger
`unauthorized`, so a grant revoked before its expiry is classified at once
instead of failing until the token expires. A credential issued within the last
minute is not renewed this way, and each runtime renews a given credential this
way at most once a minute.
