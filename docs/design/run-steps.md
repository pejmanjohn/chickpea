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
| Logs | `chickpea.mcp.http` with connection id and tool name, no run id (`src/config/mcp-telemetry.ts:55`); `chickpea.meta_ads.budget_edit` with phase and outcome (`src/config/meta-ads-budget-drafts.ts:121`) | no | the operator's log retention |
| `work.action_*` receipts | defined (`src/work/executor.ts:43`, `src/audit/store.ts:236`), read by Admin (`src/admin/work-api.ts:449`) | nothing to read: `recordStart` and `recordOutcome` have no caller outside the executor | n/a |

So nothing answers "what did this run write" after the run, from the
management service, by run id. Two run kinds already watch their own tool
calls. A scheduled run's `RoutineSideEffectTracker` watches each attempt's
stream (`src/routines/execution.ts:376`), and practice settlement reads its
settled history (`test-run-instance.ts:130`). An interactive turn does
neither by default. Its review session exists only when Help-improve capture
is on and the Channel is not shared (`src/review/capture.ts:83-88`). The
turn's stream hook runs only for that session or for the answer-release
shadow when turn latency is measured (`src/slack/run-turn.ts:2413`, `:590`),
and the shadow keeps no tool calls.

## Proposal

### One step shape

`zPracticeStep` (`src/management/mcp-v5/schemas.ts:1240`) becomes a shared
`zRunStep` plus practice's extras. Every run kind uses the base.

| Field | Real run | Practice and schedule preview | Source |
| --- | --- | --- | --- |
| `kind` | `tool` | `tool` or `skill` | call name |
| `service` | yes | yes | the connection's `displayName`, the connector's catalog `label`, `Slack`, or `the web` (`src/agents/practice-steps.ts:210`, `:228`) |
| `tool` | yes | yes | the tool's own name, by the Admin's `allowedTools` entry for MCP (`practice-steps.ts:216`) |
| `outcome` | `ok`, `refused`, `failed`, `unknown` | `ok`, `refused`, `failed`: practice reads only settled calls (`test-run-instance.ts:185-186`), so its published enum keeps three values | Flue part state |
| `reason` | when not `ok`, an enum, below | same | the call's state and Chickpea's own structured answers, never error text |
| `wrote` | `yes`, `no`, `unknown` | never: these runs only read (`src/agents/slack-thread.ts:2408`) | the tracker's verdict, below |
| `input` | never | yes, cut at 200 | |
| `result` | never | yes, cut | |
| `why` | never stored; the client sentence comes from `reason` | yes | |

`reason` has four values:

- `not_allowed`: Chickpea refused before the call. Read only from a
  structured refusal in the output: a connection request's `sent: false`
  with any reason but `failed` (`src/connections/response.ts:76`).
- `not_executed`: the tool answered that it proposed the change or declined,
  and did not act (`NOT_EXECUTED`, `src/routines/side-effects.ts:42`).
- `failed`: the call answered an error, or a connection request answered
  `ok: false` or `sent: false` with `failed`.
- `unknown`: the call started and Chickpea never saw its answer.

A `refused` step is `not_allowed` or `not_executed`; `failed` and `unknown`
carry their own name. A failed call reaches the stream only as `errorText`
(`src/review/collector.ts:80`), which can be the service's own words. The
reason never reads it: an error is `failed` whatever it says, Chickpea's own
MCP refusals included (`src/config/profile-mcp.ts:449`). There is no
`read_only_run`: only practice runs and schedule previews read only
(`surface === 'test'`, `slack-thread.ts:2408`), and they keep their own
`why`. A reason is an enum in storage and a fixed Chickpea sentence in
output.

`get_agent_run` gains `steps: zRunStep[] | { state: 'not_kept' }`,
`moreSteps`, and `read: string[]` (the services read, by name, as practice
returns and as the Slack footer already shows). `list_agent_runs` is
unchanged. No new tool. The additions are optional fields on a strict
output, so old clients read on; while the management surface freeze stands
(AGENTS.md), they ship as next-only names.

### Which steps

Write steps: every call the side-effect tracker does not skip as a read
(`side-effects.ts:133`). A call is a read when it is one of Chickpea's
read-only tools (`:26`); an MCP tool in the plan's `readOnlyTools`, which a
person marked as a read or, where no one marked it, whose server says it
only reads (`src/agents/runtime-plan.ts:1447`,
`src/config/mcp-tool-policy.ts:33`); a connector capability with
`effect: 'read'` (`side-effects.ts:181`); or, after the fix below, a
connection request with `GET` or `HEAD`. Reads appear only as the `read`
service list. `update_card` is a write step, as the tracker counts it.

**Connection requests.** The tracker has no `connection_request` handling
today. It classes a call by tool name alone (`side-effects.ts:89`), so
every request, `GET` included, counts as a write, and a refusal that sent
nothing counts as confirmed. The implementation PR fixes the tracker in the
same change, from the call's own input and output:

- `GET` or `HEAD` is a read. The method comes from the input on
  `tool-input`, as the review collector reads it
  (`src/review/collector.ts:71`); none means `GET`, as the tool defaults
  (`src/connections/request-tool.ts:158`). The tool refuses a `GET` or
  `HEAD` that carries a method override (`:195`), so one that ran only read.
- `sent: false` with any reason but `failed` is not executed: nothing left
  Chickpea.
- `sent: false` with `failed` is uncertain: the tool itself says nothing is
  known about whether a write took effect (`:290`). So is `ok: false` with
  an HTTP status.
- Anything else that returned is a confirmed write.

This changes a schedule's counts for API connections only. A failed schedule
whose write got an HTTP error now reads as an unconfirmed change
(`src/routines/execution.ts:502`).

**`wrote`.** Each step carries the tracker's verdict on its call
(`side-effects.ts:134-135`):

- `yes`: it returned and did not say it held back. The tracker counts a
  confirmed write.
- `no`: it answered `not_executed`, or Chickpea refused it (`not_allowed`).
  The tracker counts nothing.
- `unknown`: it answered an error, or never answered. The tracker counts an
  uncertain write.

One refinement. An MCP tool in neither `readOnlyTools` nor `writeTools` has
no person's mark and no server hint (`runtime-plan.ts:1447-1448`). The
tracker counts its returned call as a confirmed write, the conservative
reading for a schedule. Its step reads `wrote: 'unknown'`, "may have
written", since nobody knows whether the tool writes. The tracker keeps its
count: a schedule's failure class turns on uncertain writes
(`execution.ts:502`), and this note does not change schedule outcomes for
MCP tools.

So the steps with `wrote: 'yes'` or `'unknown'` are exactly the calls the
tracker counts in `confirmedWrites + uncertainWrites`, and those with
`wrote: 'no'` are the calls it reads as not written. One exception: a
schedule counts the ledgered Slack tools
(`src/routines/side-effect-ledgers.ts:52`) from its run ledgers, not from
their calls (`side-effects.ts:131-133`). Their steps keep the call's own
state.

### Recording

- Interactive turns. v1 adds an unconditional stream observer to the
  interactive turn, independent of Help-improve: the tracker itself, keyed
  by the dispatched submission. The turn's stream hook
  (`run-turn.ts:2413`) then always passes chunks. The module loads at the
  turn's first use, as the routine path loads it (`execution.ts:376`), so
  Worker startup does not. A live turn mounts Chickpea tools a schedule does
  not, such as the management tools
  (`src/agents/slack-run-capabilities.ts:214`). The implementation PR
  classes each one, and a test fails on a mounted Chickpea tool that is
  neither in `READ_ONLY_TOOLS` nor in the test's list of writes.
- Schedules. The tracker already watches the stream. The row is written
  after it summarizes.
- Replayed settlements. A settlement saved by an earlier attempt is replayed
  without its stream (`run-turn.ts:3105`). Only there does the row come from
  the settled history, read as the review session reads it
  (`readAgentHistoryBounded`, `run-turn.ts:3111`) and fed to the tracker
  through its snapshot path (`side-effects.ts:101`). The replay is known
  when the turn starts (`run-turn.ts:1589`), so the read starts then. It
  sits outside the usage write budget, and the terminal does not wait for
  it: a read that fails or is not back when the terminal is recorded is
  dropped, and the run reads `not_kept`. No retry.

The row is written with the usage terminal, on every ending
(`run-turn.ts:2457`, `:2504`, `:1788`; `execution.ts:1185`), in the same
bounded persist, and shares its budget: `usageWriteBudgetMs`, 100 ms by
default and at most 250 (`src/usage/runtime-recorder.ts:23`, `:842`).
Delivery waits no longer than that. A write still running past it goes on
and is lost only if it fails (`runtime-recorder.ts:900`). A missing row
reads `steps: { state: 'not_kept' }`.

### Storage

One table in the usage store, beside `usage_operations`, one row per run:

| Column | Meaning |
| --- | --- |
| `operation_id` (PK) | the usage operation `get_agent_run` already opens (`src/management/mcp-v5/run-history.ts:495`) |
| `steps_json` | at most 25 write steps as above, each field bounded: service 60, tool 128, enums; under 8 KB |
| `more_steps` | write calls past the 25 |
| `read_json` | service names read, at most 20 |
| `source` | `stream` or `history`, as review records keep it |
| `written_at` | |

Keyed by `operation_id` alone, like `usage_measurements`
(`src/usage/store.ts:1384`), which has no `installation_id` column either.
Installations never share a usage store. A standalone deployment serves one;
with installation tenancy, each installation's state Durable Object, which
holds the usage store, is named after it (`src/config/state-rpc.ts:916-920`).
So `getOperation` reads by `operation_id` with no installation filter
(`store.ts:1307`), and the step row follows it. `get_agent_run` reaches the
row only through an operation it opened and judged.

First write wins (insert or ignore); a reattached observer or a replayed
settlement never replaces it. Practice runs keep their own table and hour. A
new table only, so the migration rules hold
(`docs/runbooks/releasing.md:23`). Purged in the retention pass as
`usage_measurements` is, by its operation's start, at the 90-day raw cutoff
(`USAGE_RAW_RETENTION_DAYS`, `src/usage/retention.ts:1`; `store.ts:1089`),
and erased with the installation's state store. On a rolling deploy a held
old store answers the new method through `withStoreFallback`
(`src/config/store-fallback.ts:16`): the row is dropped and the run reads
`not_kept`.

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
  person it runs as; a Channel schedule run with no ledger run (Cloud) is
  judged by its schedule's own post record and Slack's word on the Channel
  now (`run-history.ts`, `postedHere`). Steps follow. Nothing in a step names
  the person.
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
card outcome says. A catalog `effect` field is deferred too: Meta Ads, the
motivating case, is an MCP connection (`src/config/meta-ads-policy.ts:10`),
so a connector capability's effect class never reaches it. If a later
connector needs a typed receipt, it declares an allowlisted field per
capability in the catalog, and the step carries only that.

## Threats and failure modes

- Exposure: a step holds a service label, a tool name, three enums and an
  order. No account id, owner, credential, Slack id, input or result.
- Tool names that reveal sensitive operations: a name such as
  `terminate_employee` says more than the reply chose to. The step is shown
  only where the reply was already public to the caller. Residual risk,
  accepted; decision 2 below.
- Injection in names: an MCP server names its tools. A stored tool name must
  match `^[A-Za-z0-9_.:/-]{1,128}$` (as `src/config/mcp-telemetry.ts:31`),
  else it is stored as `an MCP tool`. Service labels are Admin-set and cut at
  60 (`PRACTICE_NAME_CHARS`). Reasons are enums. The output keeps the quote
  label and `nextStep` that treat every word as data. No tool error text is
  stored or read.
- Write amplification: one bounded row per run, in the settlement path, no
  write per call. Reads: one row by primary key per `get_agent_run`. The
  interactive observer keeps one small entry per tool call in memory.
- Recording fails: the run does not fail and the reply is not held. The
  write shares the terminal's budget, above, and is best-effort; a missing
  row reads `steps: { state: 'not_kept' }`. A call whose answer was never
  seen is `unknown`, never `ok`.
- Meaning of `ok`: the tool returned without error. For Meta Ads a stage
  that returned `ok` has not published; the publish is its own step. `ok`
  with `wrote: 'unknown'` means the tool ran and no mark says whether it
  writes. The note text says so: a step is Chickpea's observation of the
  call, the card outcome is the Agent's reading of the business result. When
  they disagree, the step is the one to trust.
- Repeats: a retried attempt of a turn keeps its usage operation
  (`run-turn.ts:951`, `:1585`), and a reattached schedule observer never
  replays tools (scheduler-recovery note). Either way the first row stands.

## Alternatives rejected

- Read the thread's transcript at query time: thread-level, not run-level;
  re-reads raw results the surface promises never to; wakes a Durable Object
  per read; gone at 30 days; practice and routine instances are erased.
- Ride the Help-improve review session: off by default and never in shared
  Channels, so most runs would have no steps.
- Read the settled history after every turn: a Durable Object read per turn
  for calls the stream already showed.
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

## Decisions

1. `update_card` stays a write step. The tracker counts it, and the step
   says Chickpea saw the card change; the card's text says what the Agent
   claimed.
2. Steps follow run visibility, as written above. The motivating case is the
   person who pressed the card, who often cannot change the Agent.
3. Order only in v1. Durations exist on stream chunks and on settled history
   parts when Flue sets them (`src/review/collector.ts:75`, `:136`), but no
   question asked of a run needs them.
4. The `read` service list ships with steps. Practice already returns it
   (`practice-steps.ts:51`).
5. `effect` is deferred; see "Why not inputs or results".
6. Four reason values, above. With `other` gone there is nothing to count.
7. No retry. A run with no row reads `not_kept`.

## Review

An adversarial design review, required before T4 code, returned "proceed
with changes" on 5f7e938. Each finding and its resolution:

1. Nothing observes the interactive stream in a default installation; the
   review session needs Help-improve on and an unshared Channel. Accepted.
   v1 adds an unconditional, tracker-shaped observer (Recording). The
   answer-release shadow also reads the stream when turn latency is
   measured, but keeps no tool calls. A history-sourced row applies only to
   replayed settlements.
2. Budget. Accepted. The row shares the terminal's budget, 100 ms by default
   and at most 250. The history read starts before the terminal, outside the
   budget, and is dropped if not back in time. No retry.
3. Every connection request counts as a write, `GET` included. Accepted. The
   implementation PR gives the tracker `connection_request` handling. It
   also reads `sent: false` and HTTP errors, which `wrote` needs. Shown steps
   still equal what the tracker counts.
4. `effect` never applies to Meta Ads, an MCP connection. Accepted; deferred.
5. Key the table by installation and run, as `getOperation` scopes reads.
   Not taken. `getOperation` does not filter by installation
   (`store.ts:1307`): each installation has its own usage store
   (`state-rpc.ts:916-920`). `usage_measurements`, the operation's other
   child table, has no `installation_id`. An installation key would add a
   column that no read or purge uses.
6. The reason enum interprets error text. Accepted. Four values; an error is
   `failed` whatever its text. `read_only_run` dropped: only practice runs
   and schedule previews read only, and they keep `why`.
7. A tool from an unmarked MCP server is shown as a write. Accepted with one
   change. The tracker's state alone cannot say "may have written": it
   counts an unmarked tool's returned call as confirmed. The step takes the
   tracker's verdict and reads `unknown` for an unmarked tool; the tracker
   keeps its count. `update_card` stays.
8. Telemetry citation. Fixed: the event is built at `mcp-telemetry.ts:55`,
   and the name pattern is at `:31`, not `:30`.

Also corrected in this round: the interactive usage terminal is written at
`run-turn.ts:2457`, not `:2991` (the classifier's recorder); a retried
attempt keeps its usage operation, not a new one; the plan's `readOnlyTools`
include server hints, not only Admin marks.
