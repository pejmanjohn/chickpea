# Run steps

A person asks their assistant, about a real Slack approval card: "Did my
click work? Did Meta apply the budget change?" `get_agent_run` answers when,
where, how the run ended, what it cost, and quotes the ask and the reply. It
shows nothing the Agent did between them. Practice runs already show each
tool call as a step. This note gives real runs the same step shape, for write
steps only, with inputs and raw results withheld. Risk class of the
implementation: T3, since it adds a table; this note is T0 with product and
privacy weight.

A companion change, not covered here, gives `get_agent_run` a `startedBy`
(a message, a schedule, or a press on a named card and button) and each
card's state. The Agent's own `update_card` text ("Budget raised to $48")
stays the readable receipt; a step says what Chickpea saw the tool do.

## Where a run's tool calls live today

| Place | What it holds | Readable by run id from the management service | Lifetime |
| --- | --- | --- | --- |
| The thread's Flue instance (`slack_agent`) | the whole thread's transcript, every turn's tool inputs and outputs | no: named by thread, not run (`src/state/object-inventory.ts:24`, `src/agents/slack-thread.ts:966`); `RunHistorySources` has no history read (`src/management/run-history-sources.ts:16`) | the thread's: joined-thread rows go at 30 days (`src/slack/claim-store.ts:898`, `THREAD_TTL_MS`) |
| Routine attempt instance (`routine_agent`) | one scheduled attempt's transcript | no | erased with the attempt |
| Practice run instance | one practice turn's transcript, read once at settlement into steps (`src/state/test-run-instance.ts:130`, `:180`) then erased (`:156`) | steps for one hour (`TEST_RUN_VISIBLE_MS`, `src/management/test-runs.ts:39`) | one hour |
| Routine settlement | `toolCallCount` and `side_effects_json` counts and categories (`src/routines/side-effects.ts:113`) | counts only, no tool names | with the routine run |
| Help-improve copies | scrubbed steps with inputs and outputs (`src/review/record.ts:33`) | never: a team read path, off by default | the host's |
| Logs | `chickpea.mcp.http` with connection id and tool name, no run id (`src/config/mcp-telemetry.ts:6`); `chickpea.meta_ads.budget_edit` with phase and outcome (`src/config/meta-ads-budget-drafts.ts:121`) | no | the operator's log retention |
| `work.action_*` receipts | defined (`src/work/executor.ts:43`, `src/audit/store.ts:236`), read by Admin (`src/admin/work-api.ts:449`) | nothing to read: `recordStart` and `recordOutcome` have no caller outside the executor | n/a |

So nothing answers "what did this run write" after the run, from the
management service, by run id. The run's own code already reads the settled
history once at the end: the review session falls back to it when no stream
was observed (`src/review/capture.ts:184`, `src/slack/run-turn.ts:3109`),
practice settlement always does (`test-run-instance.ts:130`), and a scheduled
run watches the stream in `RoutineSideEffectTracker`
(`src/routines/execution.ts:376`). The step summary is written there.

## Proposal

### One step shape

`zPracticeStep` (`src/management/mcp-v5/schemas.ts:1240`) becomes a shared
`zRunStep` plus practice's extras. Every run kind uses the base.

| Field | Real run | Practice and schedule preview | Source |
| --- | --- | --- | --- |
| `kind` | `tool` | `tool` or `skill` | call name |
| `service` | yes | yes | the connection's `displayName`, the connector's catalog `label`, `Slack`, or `the web` (`src/agents/practice-steps.ts:210`, `:228`) |
| `tool` | yes | yes | the tool's own name, by the Admin's `allowedTools` entry for MCP (`practice-steps.ts:216`) |
| `outcome` | `ok`, `refused`, `failed`, `unknown` | same; `unknown` is new, for a call that started and never answered | Flue part state (`test-run-instance.ts:183`) |
| `reason` | an enum, below | same | Chickpea's classification of the error or the tool's own answer |
| `effect` | optional | optional | the connector capability's `effect` class (`src/connections/catalog/types.ts:7`); absent for MCP and API connections |
| `input` | never | yes, cut at 200 | |
| `result` | never | yes, cut | |
| `why` | never stored; the client sentence comes from `reason` | yes | |

`reason` values: `not_allowed` (the connection or Agent does not allow the
tool, argument, host or method), `needs_approval` (the tool proposed and did
not act; the `NOT_EXECUTED` answers, `src/routines/side-effects.ts:42`),
`declined`, `service_error` (the service answered an error), `unavailable`
(network or timeout), `read_only_run`, `other`. A reason is an enum in storage
and a fixed Chickpea sentence in output, never the tool's text.

`get_agent_run` gains `steps: zRunStep[] | { state: 'not_kept' }`,
`moreSteps`, and `read: string[]` (the services read, by name, as practice
returns and as the Slack footer already shows). `list_agent_runs` is
unchanged. No new tool. The additions are optional fields on a strict
output, so old clients read on; while the management surface freeze stands
(AGENTS.md), they ship as next-only names.

### Which steps

Write steps. A step is a write when the run's own side-effect rule says so
(`readOnlyToolNames`, `src/routines/side-effects.ts:168`): not one of
Chickpea's read-only tools (`:26`), not an MCP tool the Admin marked
`readOnlyTools`, not a connector capability with `effect: 'read'`, not a
connection request with `GET` or `HEAD` (`src/connections/request-tool.ts:30`).
A ledgered Slack write (`src/routines/side-effect-ledgers.ts:52`) is a write.
An MCP tool nobody marked is a write: the same conservative reading the
tracker takes. The steps shown then count exactly what a schedule's
settlement counts as `confirmedWrites + uncertainWrites`, so the two never
disagree. Reads appear only as the `read` service list.

### Storage

One table in the usage store, beside `usage_operations`, one row per run:

| Column | Meaning |
| --- | --- |
| `operation_id` (PK) | the usage operation `get_agent_run` already opens (`src/management/mcp-v5/run-history.ts:490`) |
| `started_at` | copied from the operation, for the purge |
| `steps_json` | at most 25 write steps as above, each field bounded: service 60, tool 128, enums; under 8 KB |
| `more_steps` | write calls past the 25 |
| `read_json` | service names read, at most 20 |
| `source` | `stream` or `history`, as review records keep it |
| `written_at` | |

Written once, at settlement, in the path that records the usage terminal
(`src/slack/run-turn.ts:2991`, `src/routines/execution.ts` after the tracker
summarizes), from the observed stream or else the settled history. First
write wins; a reattached observer never replaces it. Practice runs keep their
own table and hour. A new table only, so the migration rules hold
(`docs/runbooks/releasing.md:23`). Purged with `usage_operations` at the
90-day raw cutoff (`USAGE_RAW_RETENTION_DAYS`, `src/usage/retention.ts:1`;
`src/usage/store.ts:1096`), and erased with the installation's state store.
On a rolling deploy a held old store answers the new method through
`withStoreFallback`: the row is dropped and the run reads `not_kept`.

### Visibility

Steps inherit the run's rule, `seenBy` (`run-history.ts:97`): the caller's
own 1:1 DMs and DM schedules, and public Channel runs, public then and now,
not shared, the Agent's app still in, and for a member who cannot change the
Agent, a Channel they are in. No narrowing.

- A Channel member who saw the reply but cannot use the connection: the
  reply already told the Channel what the Agent did; the step adds the
  service and tool name, which the Slack footer and the reply name in
  practice. Narrowing to editors would hide the motivating case, the person
  who pressed the card and cannot edit the Agent.
- A personal connection owned by someone else (`ownerMembershipId`,
  `src/config/types.ts:1086`): the step names the service and the tool, never
  the account, the owner or a credential.
- DMs: another person's DM run is not shown and not counted, so its steps are
  not either.
- A schedule that runs as someone else: a DM schedule is shown only to the
  person it runs as; a Channel schedule has no ledger run and is hidden today
  (`run-history.ts:118`). Steps follow. Nothing in a step names the person.
- Cost has its own rule (`chargesFor`); steps are not cost and follow
  `shown` alone.

### Retention

| Record | Keeps | Lifetime |
| --- | --- | --- |
| run record | when, where, outcome, charge, model, steps | 90 days (`src/usage/retention.ts:1`) |
| thread record | the words | 30 days (`src/config/store.ts:199`) |
| cards | pick, outcome text | 7 days open, 30 days settled, about 37 (`src/slack/ui/surface.ts:187`, `surface-store.ts:19`) |

Steps are facts about the run, not words of the conversation, so they live
and die with the run record. Between day 37 and day 90 a run shows steps
without its card text, as it already shows `reply: not_kept` after day 30.
A Slack message deleted leaves the ask `not_kept` and the steps in place: the
Agent did write to the service.

## Why not inputs or results

- Run history's contract says raw results are never shown (`run-history.ts:22`,
  `:69`), and `RunHistorySources` reads none (`run-history-sources.ts:13`).
- Inputs restate the conversation: a Channel run's input can carry another
  person's words that the ask and reply rules withhold (`conversationOf`,
  `run-history.ts:545`), and an input to `connection_request` can carry a
  URL with a token even with headers dropped.
- Results are provider data: records, email bodies, tokens, and the main
  prompt-injection surface. The Help-improve record spends a scrub budget on
  them and refuses the copy when it runs out (`src/review/record.ts:168`).
- The readable receipt exists: the Agent's reply and the card outcome.

A connector-specific structured result, such as Meta's before and after
budget, is not justified now. It would make the management layer parse one
provider's answer, couple the run model to a connector, and repeat what the
card outcome says. The one structured field kept is `effect`, which is
catalog metadata about the capability, not provider data. If a later
connector needs a typed receipt, it declares an allowlisted field per
capability in the catalog, and the step carries only that.

## Threats and failure modes

- Exposure: a step holds a service label, a tool name, two enums and an
  order. No account id, owner, credential, Slack id, input or result.
- Tool names that reveal sensitive operations: a name such as
  `terminate_employee` says more than the reply chose to. The step is shown
  only where the reply was already public to the caller. Residual risk,
  accepted; question 2 below.
- Injection in names: an MCP server names its tools. A stored tool name must
  match `^[A-Za-z0-9_.:/-]{1,128}$` (as `src/config/mcp-telemetry.ts:30`),
  else it is stored as `an MCP tool`. Service labels are Admin-set and cut at
  60 (`PRACTICE_NAME_CHARS`). Reasons are enums. The output keeps the quote
  label and `nextStep` that treat every word as data. No tool error text is
  stored.
- Write amplification: one bounded row per run, in the settlement path, no
  write per call. Reads: one row by primary key per `get_agent_run`.
- Recording fails: the run does not fail and the reply is not held. The
  write shares the usage write budget (`usageWriteBudgetMs`,
  `run-turn.ts:402`, `:1593`) and is best-effort; a missing row reads
  `steps: { state: 'not_kept' }`. A call whose answer was never seen is
  `unknown`, never `ok`.
- Meaning of `ok`: the tool returned without error. For Meta Ads a stage
  that returned `ok` has not published; the publish is its own step. The
  note text says so: a step is Chickpea's observation of the call, the card
  outcome is the Agent's reading of the business result. When they
  disagree, the step is the one to trust.
- Repeats: a retried turn is a new usage operation; a reattached schedule
  observer never replays tools (scheduler-recovery note) and never overwrites
  the first row.

## Alternatives rejected

- Read the thread's transcript at query time: thread-level, not run-level;
  re-reads raw results the surface promises never to; wakes a Durable Object
  per read; gone at 30 days; practice and routine instances are erased.
- Wire the `work.action_*` receipts: two audit writes per call at call time;
  keyed to the Work ledger run and an opaque `actionClass`, `targetKind`,
  `flueCorrelation`, with no service or tool name; a separate retention;
  Admin-only. They stay as designed for the Workflow executor.
- Connector-specific receipts, such as Meta budget fields: above.
- Show every step, reads included: doubles the row for data the `read` list
  and the Slack footer already give.
- Narrow to Agent editors: hides the person who pressed the card.
- Inputs cut at 200 as practice shows: practice runs are the caller's own
  question in a DM; real runs carry other people's words.
- Logs or Help-improve copies as the read path: operator and team evidence,
  not a product surface, and copies are off by default.

## Open questions

1. Should `update_card` appear as a write step, as the tracker counts it, or
   be dropped because the card's own outcome shows it?
2. Is tool-name exposure in public Channels acceptable at run visibility, or
   should steps need the caller to be able to change the Agent, with the
   card-press case served by `startedBy` alone?
3. Per-step time: the settled history has no timestamps; only the observed
   stream has durations. Order only in v1, or `durationMs` when the stream
   was observed?
4. Should the `read` service list ship with steps, or wait?
5. Is `effect` worth a field now, or is it scope creep until a second
   connector class needs it?
6. The reason enum: are seven values right, and should `other` carry nothing
   or a count of what fell into it for operators?
7. `source: history` rows come from a read made after settlement; should a
   run whose history read fails retry once at the next heartbeat, or stay
   `not_kept`?
