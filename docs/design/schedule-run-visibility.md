# Who may open a Channel schedule run that posted nothing

`get_agent_run` answers `not_found` for a Channel schedule run on Chickpea
Cloud that posted nothing, even to the workspace Owner. `list_schedule_runs`
still hands out an `agentRunId` for that run, and the ID never opens. This
note changes the rule so that such a run counts as in the Channel its schedule
posts in, and it makes `list_schedule_runs` return an `agentRunId` only when
`get_agent_run` would open it for the same caller. Risk class of the
implementation: T3 (it changes who a visibility boundary admits).

## Why the run is hidden today

Run history shows a Channel run when three things hold: the conversation was
public when the run ran, the Channel is public now, and the caller can change
the Agent or is in the Channel. A schedule run on Cloud has no ledger row, so
"public when it ran" comes from the schedule's own run record instead. Today
that record counts only when it says the run posted into the run's Channel. A
run that posted nothing has no post, so the first condition never holds.

## The rule

A Channel schedule run with no ledger row counts as public when it ran in
either of two cases:

1. Its run record says it posted into the run's Channel. This case is
   unchanged.
2. Its run record names no post, and its schedule still exists and is set to
   post in the run's Channel.

The other two conditions then apply as they do to every Channel run. A run
that passes is shown as a schedule run. Its words stay unquoted, as today.

The reasoning for case 1 carries over. A Channel that is public now is taken
as public when the run ran. That is wrong only when someone converted the
Channel from private to public in between, which a Workspace Owner or an Org
Admin can do; see Residual risk. A run that posted nothing showed nothing in
the Channel.

### Which Channel is compared

Two records must agree on the Channel, as they must in case 1.

- The run's Channel is `channelId` on its usage operation.
  `RoutineUsageRecorder` writes it when the run starts, from the schedule's
  Channel at that moment (`src/routines/execution.ts`, where the recorder is
  built with `channelId: input.routine.channelId`). This is the value that
  Slack is asked about and that the member rule checks.
- The schedule's Channel is `destination.channelId` on the stored schedule,
  read now through `sources.schedules.getRoutine` with the usage operation's
  `routineId`. The schedule must be a Channel schedule in the same workspace,
  and not deleted.

The routine run record cannot serve as the second record. It carries a Channel
only for a post (`deliveryChannelId`), which a run that posted nothing does
not have.

A stored schedule never changes its Channel. The store refuses a save with a
different Channel (`applySavedDraft` in `src/routines/store.ts`), and
`save_schedule` answers "A schedule keeps where it posts". To post somewhere
else, a person creates a new schedule and deletes the old one. So the two
records disagree only if that invariant breaks later, and then the run stays
hidden. A run is never shown because of a Channel it did not run in.

### Which runs count as having posted nothing

The test is the run record, not the outcome: a run whose record names no post.
That covers `posted_nothing` for any reason, a run that failed or was stopped
before it posted, and a run that is still running. A failure notice is kept
apart from the run's post (`noticeDelivery*`), so a run that failed and sent
only its notice falls under case 2. A run whose record names a post in another
Channel stays hidden.

## Access table

"Can change the Agent" is the existing editor rule: an Owner or Admin, or a
member the Agent's edit policy admits. The run is a Channel schedule run with
no ledger row.

| Channel now | Run | Can change the Agent | Member in the Channel | Member not in it |
| --- | --- | --- | --- | --- |
| Public, app in it | posted there | shown | shown | hidden |
| Public, app in it | posted nothing | shown (new) | shown (new) | hidden |
| Public, app in it | failed, no post | shown (new) | shown (new) | hidden |
| Private | any | hidden | hidden | hidden |
| Shared or Slack Connect | any | hidden | hidden | hidden |
| App left it, or Slack cannot describe it | any | hidden | hidden | hidden |
| Public, but the schedule posts elsewhere | no post | hidden | hidden | hidden |
| Public, but the schedule is deleted | no post | hidden | hidden | hidden |

"Hidden" is the same `not_found` an unknown run gets.

## `list_schedule_runs`

It now asks the code `get_agent_run` uses whether each listed run would open
for the caller, and seals an `agentRunId` only for a run that would. Both
tools call one function, so they cannot drift. A run with no usage record
yet, a run older than 90 days, and a run the caller may not see get a receipt
without `agentRunId`. The field was already optional, so the output schema
does not change.

The cost for a page of N runs (10 by default, 50 at most) is N usage reads,
at most N run record reads, and one read each of the schedule, the Channel in
Slack, and for a member the Channels they are in. If one of these reads
fails, the page still lists its runs, and none of them carries an
`agentRunId`.

## Defaults

- A deleted schedule's runs that posted nothing stay hidden. A deleted
  schedule is set to post nowhere. `list_schedule_runs` cannot reach those
  runs either.
- A paused, disabled, or completed schedule still names its Channel, so its
  runs follow the table.
- If a read of the run record or the schedule fails, the run is hidden.

## What is unchanged

- A run with a ledger row. The ledger's record decides, public or not.
- DM schedules (`postsTo: your_dm`). Their runs are direct-message runs, which
  never reach this rule. The person the schedule runs as sees them, and nobody
  else does.
- Private Channels, shared and Slack Connect Channels, Channels the Agent's
  app left, and Channels Slack cannot describe. The public-now check hides
  them before and after.
- The member rule. A member who cannot change the Agent sees only runs in
  public Channels they are in.
- What a shown schedule run includes: how it ended, what it cost, its write
  steps by name, and its cards. Never its words.
- `list_agent_runs`, which does not list schedule runs.
- The tool schemas. No output field is removed or narrowed.

## Residual risk

A run record that was lost, or whose post Slack never confirmed, reads as a
run with no post. Such a run is then shown under case 2 where case 1 would
have shown it had the post been recorded. It can only have posted in its
schedule's Channel, which is the Channel checked.

A Workspace Owner or an Org Admin can convert a private Channel to public, and
it keeps its ID. Runs from before the conversion then pass the public-now
check, and anyone who may see the Channel can open them. That was already true
of posted runs under case 1. This change extends it to runs that posted
nothing. What opens is metadata only: when the run ran, its outcome, duration
and model, the names of its write tools and of the services it read, and its
cost for Owners and Admins. No words, Slack link or card. The conversion itself
already exposes the Channel's whole history. Closing this needs the Channel's
privacy recorded on each run when it runs, so that both cases can require
"public at run time".
