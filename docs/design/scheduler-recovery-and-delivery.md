# Scheduler recovery and delivery

A scheduled run is dispatched once and may be observed by several heartbeats.
Each observer used to rebuild the run's prompt from live Slack history, and
any difference failed the run. Overlapping observers then raced settlement,
usage and delivery, and one observer's local error could discard a finished
report, pause the schedule and post two warnings. This note covers the fix
in Core. Risk class T3: it adds storage, a state store RPC method and a
cross-build settlement field.

## Invariants

- One model execution per occurrence. Reattaching never replays the model or
  its tools; only Slack delivery of a saved result is retried.
- A saved settlement is never replaced by a later observer's local error.
- At most one customer notice per occurrence, and none when a run recovers.
- An occurrence is `unknown_external_outcome` only when it has an uncertain
  consequential write (`uncertainWrites > 0`).
- No message body, prompt, task text, user name or tool payload enters the
  recovery tables or their logs.

## Storage (additive only)

`routine_runs` gains nullable or constant-default columns:

| Column | Meaning |
| --- | --- |
| `observation_owner`, `observation_lease_until` | the one heartbeat reading the dispatched run |
| `side_effects_json` | `{ confirmedWrites, uncertainWrites, categories, uncertainCategories? }` from the settlement |
| `notice_delivery_status` (`'none'`), `notice_delivery_lease_until`, `notice_delivery_channel_id`, `notice_delivery_message_ts`, `notice_kind` | the occurrence's one customer notice |
| `delivery_attempts` (`0`), `delivery_thread_ts` | result delivery claims and the saved thread they posted to |

`delivery_*` now holds the result (brief) only. A notice's Slack metadata
carries `notice: <kind>`, so a read back never takes a notice for the result.
Two tables are added:
`routine_recovery_events` (`id`, `occurrence_id`, `routine_id`, `stage`,
`reason`, `outcome`, `created_at`) and `routine_operator_incidents`, keyed by
`incident_key`, holding only ids, enum codes, counts and timestamps.
Maintenance purges events after 30 days and incidents after 90.

Old rows read as before: a missing `notice_delivery_status` is `none`, and
the out-of-usage pause notice (`pause-notice.ts`) reads a legacy run's notice
from `delivery_*` when its notice columns are empty.

## Rolling deploy

- New store calls go through a new state store method, `routinesRecovery`,
  loaded on first use like `routinesDayPost`; the run-side recovery code
  (`recovery.ts`, `side-effects.ts`, `notice-copy.ts`) loads on first use
  too, keeping Worker startup within its growth allowance. `CfRoutineStore` wraps each in
  `withStoreFallback`. Against a held old store: observation claims and
  renewals proceed as claimed (the old behavior), events and incidents are
  dropped, a notice is not posted, and a delivery reset defers the run.
- `RoutineRun` and the settlement gain only optional fields. The old store
  keeps the settlement JSON as given, so `sideEffects` and `completeness`
  survive it; it does not fill `side_effects_json`, which readers do not
  need because the settlement carries the same summary.
- The access hash now counts a pending Slack Connect share in
  `channelShared`, as the run's review already did. The hash is unchanged
  whenever no share is pending, so runs in flight keep matching; a run whose
  channel gains a pending share mid-run fails closed.
- `RoutineModelResultSchema` gains optional `completeness`. A reattached run
  keeps the tool schema its envelope was dispatched with.

## State transitions

```
admitting -> running (envelope frozen, observation lease claimed)
running: observer holds lease (90 s, renewed every 30 s during the read)
  agent replies -> settlement saved once (idempotent, first wins)
  -> pre-delivery authorization (memory not quarantined, live access,
     attribution and privacy fence, connection grants, memory lease)
       transient  -> resumable until deliveryRecoveryDeadlineAt
       revoked    -> failed (exact class), brief withheld, one blocker notice
       authorized -> deliver result
  delivery: none -> leased -> delivered | unknown | failed
       unknown + readback found   -> delivered -> succeeded
       unknown + readback absent  -> none (retry delivery only, <= 3 claims)
       unknown + readback unavailable -> resumable, never a blind repost
       rate limited before Slack took it -> claim released -> resumable
       receipt not saved after Slack took it -> unknown, read back later
  past deliveryRecoveryDeadlineAt -> failed (delivery_unknown), one update,
       one operator incident, schedule stays active
```

`deliveryRecoveryDeadlineAt = max(run.deadlineAt, settlement.settledAt + 5 min)`.
Maintenance no longer fails a running run: an expired result lease becomes
delivery `unknown`, with its window kept, for the run's own read back. The
heartbeat then calls `settleExpiredRuns`, which fails a running run only one
delivery lease after its window, so an observer always gets the first chance
to post the one notice; the backstop records an incident with
`next_recovery_step: notice_not_sent`. A store on the previous build answers
`settleExpiredRuns` with 0 and settles those runs in its own maintenance.

Reattach rebuilds the turn from `run.revision` and the frozen runtime plan;
it reads no Slack history and builds no prompt. The prompt-equality gate is
removed. The pre-delivery check gates the post, and the post speaks as the
live access that check returned. If that bot is gone, the post respeaks once,
only as access that passes the same check; a revoked or unverifiable speaker
posts nothing and releases the claim. The memory lease is checked for the bot
that speaks now. A run dispatched with quarantined memory
(`memoryEpoch = MAX_SAFE_INTEGER`) is never delivered by any observer, and a
quarantined prompt is not dispatched. Every connection the frozen plan mounted
must still be granted at least as widely (tools, argument values, hosts,
paths, methods, capabilities, resources, OAuth scopes). Transient errors in
live access or the memory lease (`slack_rate_limited`, retryable dependency,
state store disconnect, keyring unavailable) defer the run until its recovery
window ends; past it the run fails as `slack_rate_limited`, which never counts
toward a pause. A post that could outlast its claim's lease gives the claim
back unposted.

## Side effects

`RoutineSideEffectTracker` follows one submission's tool calls and reconciles
them with the run's durable Slack write ledgers (`slack_lists.writes.v1`,
`slack_group_dm.v1`, `slack_channel_create.v1` under the run key).

| Source | confirmed | not a write | uncertain |
| --- | --- | --- | --- |
| read-only tool (result tool, Slack reads, web, display, MCP `readOnlyTools`, connector `effect: read`) | never | always | never |
| Slack ledger entry | `confirmed`, `posted`, `created` | `failed`, `not_posted`, `not_created`, no entry | `pending`, `unknown` |
| other tool | output returned | approval proposal output | started without output, error output |

When the observer saw no stream, ledger-free writes count as uncertain
(`unobserved`) only if the frozen plan mounts an MCP write tool or a
connector write capability. Maintenance's backstop, which cannot load the
connector catalog, counts any connector capability as a write.

## Auto-pause and notices

The schedule pauses only for a customer-owned blocker (destination
unavailable, revoked access, connection or authority; access failures still
disable), an uncertain consequential write, or three consecutive task
failures (`tool_failed`, `result_invalid`, `policy_denied`,
`credential_unavailable`). `slack_rate_limited`, `deadline_exceeded` and
`delivery_unknown` without uncertain writes no longer pause.

| Situation | Notice | Schedule | Operator incident |
| --- | --- | --- | --- |
| recovered (readback found, retry posted, transient cleared) | none | active | `repeated_recoveries` at 3 recovered occurrences in 24 h |
| delivery unconfirmed after the window | finished, not confirmed, no duplicate posted, ask to rerun, next run time | active | `delivery_failed_after_recovery` |
| missed (deadline, platform failure), no uncertain writes | could not be delivered, nothing needed, next run time | active | `delivery_failed_after_recovery` |
| customer blocker (including `credential_unavailable`) | the blocker, the action, what it unlocks | paused or disabled | none |
| uncertain consequential write | what to check before resuming | paused | `uncertain_external_effect` |
| provider, platform or unknown failure with no other incident | existing run notice, if any | unchanged | `run_failed` |
| third task failure in a row | the error, paused, how to resume | paused | `platform_fault_paused` |

No delayed-delivery heads-up is sent: it would break the one-notice and
silent-recovery guarantees. A destination that just refused the result
(`channel_destination_unavailable`, `direct_thread_unavailable`) gets no
in-place notice; a private thread's owner hears through the recovery DM.
A result withheld at its pre-delivery check is noticed only as live access:
nothing is sent while the installation is refused or its Slack connection is
gone, or once the Channel became shared or public. `routine_recovery_deliveries`
posts only when no notice reached the run's own destination (a DM thread that
cannot take a reply, a notice Slack refused, or one no observer claimed within
a delivery lease of the run ending); a delivered or ambiguous notice settles
it, and one still leased, or not yet claimed inside that lease, waits. The
run's observer and the heartbeat's sweep decide this with one rule
(`recoveryNoticeAction`).

## Tradeoffs

- A Slack platform refusal of the text-only fallback is still classed
  `delivery_unknown`, so it is read back and retried within the bounded
  claims instead of failing at once.
- A delivery retried after an unknown post skips the Work ledger's delivery
  hooks: that ledger already holds the first post as `recovery_required`.
- `credential_unavailable` keeps its existing immediate authority pause and
  stays in the three-failure set.

## Core to Cloud contract

Incidents group by `incident_key`: `occ:<occurrenceId>` for every retry of
one occurrence, `repeat:<routineId>:<UTC day>` for repeated recoveries. Both
raise `revision` and `attempt_count` together.

For a failed run without an existing incident, the store uses the same
closed cause and stage as `run.failed`. Provider, platform and unknown
failures open `run_failed`. Only `keyring_unavailable` and `event_not_kept`
qualify on skips. The observer and heartbeat keep their existing incidents.
Only a newly committed ending can schedule the best-effort local write.
No network call or retry is needed.

The key is `failed:<routineId>:<cause>:<UTC day>` on the day the run ended.
`attempt_count` counts every matching ending. The first, third and tenth
advance `revision`. The existing `resultStatus`, `failedStage` and
`occurrenceId` fields carry the cause, stage and opaque `runRef` of the
latest matching run. Older readers can display these fields and acknowledge
the key and revision even when they have no specific headline for the kind.

The store exposes
`listUnreportedOperatorIncidents(limit)` (rows with `reported_revision`
below `revision`), `markOperatorIncidentReported({ incidentKey, revision, at })`
and `listRecoveryEvents({ routineId?, occurrenceId?, since?, limit? })`. A
follow-up Cloud change drains them from `host/scheduled.ts` to the operator
webhook. Core also logs `routine.recovery` (info) and
`routine.operator_incident` (error) with the same content-free fields, so a
standalone operator sees them in Workers logs. No customer UI shows them. A
failure incident that could not be written logs `routine.operator_incident_lost`
(warn) with the cause and `runRef`. A run that ends because its schedule was
deleted opens none.
