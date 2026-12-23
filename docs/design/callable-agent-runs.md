# Callable Agent runs

A custom app or script sends text to one Agent over HTTP and gets the
Agent's answer back. Nothing is posted to Slack. Later slices add longer
conversations, live streaming, a person's approval in Slack, and an MCP
endpoint over the same runs.

Risk class: T4, because it is a new way for an outside caller to spend the
workspace's money and use its connections. The code is T3 work: storage, an
auth boundary and a Durable Object class. This note is the design that T4
requires before code. Its sibling is [Event triggers](event-triggers.md),
which starts Agents from outside events and shares none of this code.

## The rules

1. A run starts with no powers and is given what it needs. It is never a
   member's Slack turn with powers taken away.
2. An app token names one Agent. It reaches only the team connections its
   creator listed for it, and the list starts empty. It never reaches a
   personal connection, Slack, memory, schedules or Agent editing.
3. The member who created the token stands behind it. When their membership
   ends, the token stops. Their own access is never lent to a caller.
4. A run works on whatever the workspace uses to pay for models: an API key,
   credits or a connected subscription. No customer can create a token until
   that is true.
5. A caller learns nothing about what it cannot use. An unknown installation,
   an unknown token and a token for another Agent get one identical `401`.

## What runs it

A new Flue agent, `chickpea-app-run-v1`, with a small lifecycle shaped like
practice runs (`src/state/test-run-lifecycle.ts`): admit, dispatch, settle,
erase. It mounts `useRuntimePlanAgent` with no Slack principal, so no Slack,
memory or management tool appears. That alone is not enough. Files, images,
repositories, the browser and the coding workspace mount on their own, and
files reach Slack without a principal. The V6 plan is therefore a list of what
is allowed, refused when it holds anything else: the token's connections and
web reading. Artifact tools are off. Every connection call checks again that
the token, its member and the team account still stand.

| Alternative | Why not |
| --- | --- |
| The Slack turn path, as web chat uses it | It starts from a member's full powers. Outside input would arrive as that member typing, with Agent editing and schedules available. |
| A routine occurrence that answers a caller | One live run per routine, a destination type that only names Slack, and a prompt builder that reads Slack. During a deploy, an older isolate could try to post an app's answer to Slack. |
| Practice runs, made general | "Practice only reads" is a safety property that about 20 checks rely on. |

A new agent is not enough by itself. Three places must learn about it, or it
gets no model at all:

- `src/agents/model-access-lookup.ts` finds the persisted run behind each
  model call by agent name. The new case returns the plan only while the run
  is live and its token is active.
- `src/config/engine-authority.ts` admits two subjects to a native engine: a
  Slack turn and a routine occurrence. A third, `app_run`, resolves the run
  row and then takes the same live checks as the others. It also needs what
  `src/routines/engine-*.ts` gives an occurrence: its own lookup, engine
  address, prompt check, stop and settlement. R2 gets its own design section
  before its code.
- `src/agents/runtime-plan.ts` reserves V5 for test runs. An app run writes a
  V6 plan with surface `app`.

## The first slice

```ts
type AppRunStatus = 'queued' | 'working' | 'completed' | 'failed' | 'cancelled';

interface AppRunRequest {
  input: string;            // at most 64 KiB
  idempotencyKey?: string;
  waitMs?: number;          // 0 to 25,000
}

interface AppRunResponse {
  runId: string;
  status: AppRunStatus;
  output?: string;
  error?: { code: 'deadline' | 'cancelled' | 'out_of_usage' | 'daily_limit' | 'failed' };
}
```

| Request | Result |
| --- | --- |
| `POST /v1/agents/:agentId/runs` | `200` when the run settles within `waitMs`, otherwise `202`. |
| `GET /v1/agents/:agentId/runs/:runId` | The same body. A run of another token is `404`. |
| `POST /v1/agents/:agentId/runs/:runId/cancel` | Stops the run. Repeating it is safe. |

Two tables, `agent_app_tokens` and `agent_app_runs`, both new.

- A token is shown once and stored as a hash. The format and the
  constant-time comparison come from `src/auth/personal-token.ts`.
- `(token_id, idempotency_key)` is unique. The same key with a different body
  is `409`.
- Five live runs per Agent, counted inside the admission transaction. The
  sixth is `429` and writes no usage.
- A run has 15 minutes. After that it is failed, aborted and credited back.
- Input and output are deleted 24 hours after the run settles.
- Revoking a token marks its live runs in the same transaction, and they are
  aborted. If an abort is lost, the next model step is refused because the
  lookup no longer answers.

A tool that needs a person's answer is refused in this slice.

## Slices

| Slice | Contents | Class |
| --- | --- | --- |
| R1 | Executor, tokens and the three requests above. No route creates a token. | T3 |
| R2 | The `app_run` engine subject, so a run works on a subscription, and then the Admin API that creates tokens. | T3 |
| R3 | The Agent's **API** tab: create, reveal once, revoke, choose team connections, copy a snippet. | T2 |
| R4 | `conversationId`, one live run per conversation, erased when it expires. | T3 |
| R5 | `outputSchema` with a validated `structuredOutput`, and files. | T3 |
| R6 | Server-sent events, read from the instance with no event table. | T2 |
| R7 | A person's answer: refuse, return to the caller, or ask in Slack. | T3 |
| R8 | The Agent's MCP endpoint with SEP-2663 Tasks, and member sign-in. | T3 |
| R9 | A signed callback when a run ends. | T3 |
| R10 | The hosted path, `/i/:installationId/v1/agents/...`, with the Cloud change. | T3 |

R2 comes before R3 so that rule 4 holds for every customer who can reach the
feature. The old plan's event-log, input and policy tables are gone. Nothing
uses them before the slice that needs them.

The work ledger (`src/work/`) gets no rows. Its `CHECK` constraints accept no
kind that describes an app run, and a false kind is worse than none. The usage
operation, a new kind `app_run`, is the record.

## A fact about subscriptions

An app token runs an Agent with no member present. Today a subscription
answers people's Slack messages and the schedules they saved. This note adds
programmatic use and takes no position on a provider's terms.

## What goes wrong, and what stops it

| Failure | What stops it |
| --- | --- |
| Input from the caller tries to borrow a member's authority | No principal and a plan that lists only what is allowed, so no Slack, memory, file or management tool exists to call. Connections come only from the token's list, filtered to team accounts when it is saved and again when a run starts. What remains is whatever the listed connections can write. |
| A leaked token or a loop spends money | The live-run cap, a per-token rate limit, the body cap, the installation and funding checks before dispatch, the deadline, and revoke. |
| A dispatch lands after a cancel, or a receipt is lost, and a run lives forever | The lifecycle rules copied from practice runs, and model access that binds only to a live row. |
