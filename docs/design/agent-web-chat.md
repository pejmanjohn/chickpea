# Web chat with an Agent

A person opens an Agent in Admin, presses **Chat**, and talks to it the way
they would in a Slack DM. The Agent answers with the same instructions,
tools, connections, memory, and approvals it has in that DM. It can change
itself, add schedules, and join Channels under the same rules. The panel
shows each reply the way Slack would show it. The first use is a demo to a
team whose Slack the presenter cannot use. The everyday use is people who
build Agents trying them without switching apps.

Risk class of the implementation: T4, because Chickpea keeps conversation
text that no Slack thread holds. The code is T3 work: storage, an auth
boundary, and a new way into the turn path. This note is the design review
that T4 requires before code. An adversarial review by three model families
(Claude Fable, GPT, Gemini), and then a delta review, changed the first
draft's mechanism twice. The first draft routed Slack requests by their
channel argument and listed exceptions. The revision after it carried a
copy of the web destination on every derived job. Reviews of that
groundwork kept finding copies that could disagree, so the copies went.
This revision makes four changes to the first draft:

- Each generation of a web conversation has its own channel id, and that id
  is the web destination. No record carries a copy.
- The web client refuses everything outside an allowlist.
- It checks authorization and support again where work is consumed.
- It registers a purge for every conversation-keyed store.

## The rules

1. **A web chat is a Slack DM with the Agent, drawn in the browser.** Any
   difference from a DM is a defect unless this note lists it.
2. **Who may chat.** A person may chat when both of these hold:
   - They can open the Agent in Admin, which today means they may edit it
     (`src/admin/routes.ts:10720`).
   - They may DM it in Slack, by the same evaluation
     (`resolvePrivateAgentAccess`, `src/slack/agent-access.ts:76`).

   They must be a full member with a linked Slack user. The check runs on
   every chat request: read, send, press, stop, New chat, and download.
   Only a signed-in browser session may chat. Personal access tokens and
   other machine principals are refused, so no client can run turns or
   press approvals with no person present.
3. **As whom.** A turn runs as the signed-in person's Slack user. It uses
   their membership, their personal connection accounts, and their Slack
   read access. It never runs as the Agent's creator, and the Admin role
   grants nothing extra.
4. **Same powers.** Write tools, memory, management tools (self-edit,
   schedules, Channel grants, connections by link), approvals, usage
   accounting, and Help-improve capture are those of a DM. Practice runs
   cannot serve this. They omit the management prompt parts and tell the
   Agent it can act "once they ask you in Slack"
   (`src/agents/test-turn.ts:117`, `:134`). Node also has no practice store
   (`src/config/state-backend.ts:305`).
5. **One conversation per person per Agent.** It is kept until the person
   presses **New chat**, which deletes it and starts another. There is no
   list, no title, no sharing, and no copy in Slack.
6. **Looks like Slack.** The panel draws what the turn would have sent to
   Slack: Block Kit, mrkdwn, streamed markdown, the working status, and the
   footer. The web chat is a preview of the DM, not a restyled summary.

## Deliberate differences from a DM

| In a Slack DM | In web chat | Why |
| --- | --- | --- |
| Anyone who may DM the Agent. | Only people who may also open the Agent in Admin. | Admin hides an Agent's page from people who cannot edit it. Widening that is a separate product change. |
| The thread lives in Slack. Chickpea's thread record keeps at most 200 messages and goes after 30 idle days (`src/config/store.ts:198`). | Chickpea keeps the conversation until New chat, member removal, or Agent deletion. | The maintainer's call. A demo is prepared ahead and must survive a reload. No Slack copy exists to fall back on. |
| A schedule that delivers "here" posts in the DM thread. | It posts in a new thread in the person's Slack DM with the Agent. The thread is made when the schedule is created. | A schedule runs when no browser is open. This reuses the path that schedules made through MCP already take (`src/management/service.ts:6900`, `:6940`, `:6959`). |
| Mentioning another Agent hands the thread over, and an Agent can ask a teammate in the open. | Neither happens. The Agent names who to ask. | A web conversation has one Agent and no audience. |
| The Agent attaches files to its reply. | Files appear in the panel and download from Admin. Until delivery step 5 lands, the Agent says it cannot attach a file here. | File bytes never go to Slack for a web conversation. |
| Slack's Stop button in the Agent view. | A Stop button under the composer while a turn runs. | Same control, drawn in the browser. |

## Conversation kind

Each generation of a web conversation has its own channel id, which
Chickpea mints. Every record a turn produces already carries its channel
id: the turn job, the runtime plan, the dispatch signal, a surface, a
delayed receipt and its wake, and a presentation. So the channel id is the
web destination. No record carries a copy of the conversation or the
generation, so no two records can disagree about where work belongs.

A conversation's kind is `im`, `mpim`, `channel`, or `web`. It is `web`
exactly when its channel id has the web id format below. The kind is
parsed from that exact format, and code never infers web chat from a `D`
prefix. One helper gives the kind from the channel id and the Slack kind,
and code that behaves differently for web chat asks it.

The conversation, the person, the Agent, and whether the generation is
live are read from the web conversation store by channel id. Nothing else
names them.

These boundaries hold the rule:

- **Slack ingress.** Slack never sends a web id. A Slack delivery that
  names a web id in one of these positions reaches no handler: an event's
  `channel` and `item.channel`, an interaction's `channel.id` and
  `container.channel_id`, and a gateway frame's `channelId` and the same
  event positions in its envelope. The check covers the installation's
  app and every Agent app. On the gateway's HTTP path such a frame is
  answered `400 delivery_invalid`, the answer an unparsable body gets, so
  the status does not read as a temporary fault. Only the web entry point
  admits a turn into a web conversation. Message text is not checked,
  because a person may type an id. A view submission names no channel, and
  `view.private_metadata` and a gateway frame's `privateMetadata` are not
  read at ingress. A submission or a press finds its card through the
  surface store, and every read of that store but one returns no card in a
  web conversation. So a Slack press, submission, key form, or gateway
  receipt that names a web card by id is answered as for a card that is
  gone, and a turn in Slack cannot claim one. The one read that returns a
  web card is `getWebSurface`, for the web press route.
- **DM shape.** A web conversation has a DM's Slack shape, so its Slack
  kind is `im`. Admission refuses a web id under any other Slack kind. So
  do the turn job's reader and writer, and a delayed receipt's wake. A
  plan in a web conversation must use the direct-message surface. A record
  that breaks the rule is refused, not repaired.
- **Routing.** A web conversation's turn goes to the conversation's Agent
  and to no other. "Places that switch on the kind" has the detail.
- **The outbox.** A delayed receipt this release cannot read is settled as
  failed with code `unreadable_record`, so it does not hold the receipts
  behind it. When its JSON still parses, the drain gives up on it as on
  any receipt that failed for good: it logs the failure, counts it, and
  settles what waited on it, such as an Agent welcome's Run. When its JSON
  does not parse, the store logs and counts it, and nothing more can be
  read from it.

A stored row for a Slack conversation decodes as it does today, and no
stored shape gains a field.

A web conversation still has Slack-shaped coordinates, so the unchanged
DM path can carry it:

- **Channel id.** `Dweb_` plus 16 lowercase base32 characters (`a-z` and
  `2-7`), fresh for every generation. Slack ids are uppercase, so one can
  never collide with a Slack id. The leading `D` keeps existing
  DM-by-prefix code on its DM branch, which is the intended parity.
- **One thread.** The first message is the thread root, and every later
  message replies in that thread. The Agent keeps one transcript for the
  whole conversation.
- **Timestamps.** The store mints Slack-shaped `ts` values (epoch seconds,
  a dot, six digits) inside its own transaction. They strictly increase
  within a conversation.
- **Requester.** The person's real Slack user id.

## Transport

The turn path stays the Slack DM path. The Slack client and transport that
the turn, the UI handlers, and the Agent's own tools receive are a web
conversation client when the conversation kind is `web`.

A throwaway spike ran a synthetic web DM through the real admission,
`executeTurnJob`, and `runTurn` to a delivered reply. A press on an approval
card went through the unchanged `handleSlackUiAction` and
`authorizeUiResponse`, and a refused presser got the usual ephemeral. A
direct instructions edit and an approved proposal both applied. The spike
ran in direct mode on Node, with the model stubbed and an open-ended sink.
Delivery step 2 repeats it in gateway mode, on workerd, with the Flue agent
running, and with a sink that fails closed.

### Where the web client comes from

Slack clients are built from an installation's execution context. On
Cloudflare that context comes from code that owns the installation's
environment and stores. These are `resolveSlackInstallationExecutionContext`
(`src/slack/installation-execution.ts:133`), the turn executor's
`resolveInstallation` port, and the admission and UI execution factories in
`src/channels/slack.ts`. Each takes the channel id it serves.

For a web id each returns a context whose `client` and transport are the
web conversation client, and which holds no token. The binding names the
channel id only. It reads nothing when it is made, so a client can be bound
to a retired generation or to an id that was never minted.

The store decides on every call. Each call the client answers runs in one
store transaction that checks the generation is live and finds its person
from the channel id. Each read the client passes to Slack first asks the
store the same question. A generation that is not live gets
`channel_not_found` for both, and no request leaves for Slack. A store
that cannot be reached answers `service_unavailable`, which a caller
retries, and that call does not reach Slack either.

A context that does not know its bot user id binds no web conversation.
The resolver's conversation argument is required: a caller passes its
channel id, or `null` when it serves no conversation, such as an identity
check or a DM to an Owner.

The binding happens last, after two other steps:

1. The installation's credentials are resolved, using the cache keyed by
   workspace, Agent, and speaker (`src/slack/installation-execution.ts:91`).
2. The speaker is selected.

So a cached context never carries a web binding to another person or
generation. An Agent app's own bot, which replaces the client for some
tools (`src/slack/agent-apps/files.ts:63`), is wrapped the same way and
never replaces the binding.

The Agent's own tools resolve their clients the same way
(`src/slack/reading/tools.ts:136`), with the channel id from their
runtime plan. So the browser hand-off post, `update_card`'s redraw, and
reads of the current conversation reach the web client.

**Deny by default.** A web turn may reach real Slack only through calls on
an explicit allowlist. These are reads the requester could make in a DM:

- `users.info` and the profile reads
- `team.info`, `auth.test`, and `bots.info`
- user group and emoji lists
- `conversations.info`, `conversations.replies`, and
  `conversations.history` on a real conversation, through the reading
  tools' own access checks

Any other call is refused. That includes every write, every file call,
and every call to a web id that is not its own. Carrying no web id does
not make a call allowed.

Real Slack effects that a web turn causes on purpose do not go through
this client. Adding the Agent to a Channel or opening the person's DM for
a schedule are examples. They run in the management service with the
installation's own context, after the approval or the rule that allows
them, exactly as they do for a DM turn.

The web conversation client answers like Slack for its own conversation:

- `chat.postMessage`, `chat.update`, `chat.delete`, `chat.postEphemeral`,
  `chat.startStream`, `chat.appendStream`, `chat.stopStream`
- `assistant.threads.setStatus`, `assistant.threads.setTitle`,
  `agents.sessions.setStatus`
- `reactions.add`, `reactions.remove`, `reactions.get`
- `conversations.replies`, `conversations.history`, `conversations.info`,
  `conversations.members`
- `views.open` and `views.update` with a web trigger or view id

A bot's `client_msg_id` is kept with its message. A repeat of the id by
the same bot answers the message stored first and writes nothing, as Slack
does for a retried post. A bot's ids and the person's client message ids
never meet, because each author's ids are their own.

The store issues each web trigger and keeps it for 30 seconds.
`views.open` spends it, and answers `expired_trigger_id` for a trigger
that is spent, expired, or was never issued. `views.update` with a `hash`
that is not the open modal's latest answers `hash_conflict`.

It refuses every other method on its own conversation with
`channel_not_found`. It refuses every method on another conversation the
same way, including another person's web conversation and a retired
generation of its own.

### The guard at the wire

Every Slack request leaves Chickpea through one of these paths:

- `WebClient.apiCall`, from `createSlackWebClient`. Routine delivery's own
  client (`src/routines/delivery.ts:796`) moves onto this factory.
- `GatewayDeploymentClient.call`, which the gateway web client and the
  gateway transport (`src/slack/transport/gateway.ts`) both use.
- The raw-fetch helpers that take conversation ids:
  - `src/slack/credentials.ts`
  - `src/slack/agent-apps/slack-api.ts`

Each runs one stateless check before any I/O. A request that carries a web
id anywhere in its arguments is refused, and nothing is sent. The check
needs no store, so it holds on Cloudflare and Node, in every isolate. It
also holds during a deploy, when an older object has no web client.

The guard is a backstop for a seam that hands out a real client by
mistake. Deny-by-default in the web conversation client is the rule. The
wire guard catches requests that carry a web id. It cannot catch a
request that carries none, such as a file upload ticket. That is why the
web client refuses everything outside its allowlist, rather than passing
id-free calls through.

Two paths that could post with no web id are closed explicitly:

- **File staging.** For a `web` destination it refuses until the web file
  transport is bound, in delivery step 5.
- **Response URLs.** A web press never carries a Slack `response_url`, so
  the response-URL helper (`src/slack/action-response-url.ts:27`) has
  nothing to post to.

A test fails when code outside the wire paths constructs a `WebClient` or
writes a `slack.com/api` URL. The auth flows that never carry a
conversation id are on its allowlist by name, as is
`src/slack/attachment-client.ts`, which sends only a file id that must
match `^F[A-Z0-9_]+$` first.

### Places that switch on the kind

- **Routing.** Admission reads the conversation's Agent from the web
  conversation store by channel id, and passes it to routing as a trusted
  target. For `web`, `resolveAgentRoute` checks the kind before anything
  else and returns that Agent alone. Mention-based selection, co-addressing,
  hand-off of prior context, and the front desk do not run
  (`src/slack/agent-routing.ts`). The Agent is told of no teammates, and
  its replies ask none (`createAgentAskCollector`,
  `src/slack/agent-asks.ts`). A setup wake and a card answer in a web
  conversation use the same pin: one that names another Agent is not
  admitted. An ask or a wake continues a thread the Agent already holds
  and opens none, as in Slack. Without a trusted target, no turn in a web
  conversation is admitted. A thread that another Agent holds is not taken
  over, and a created Agent's welcome hands no web thread over
  (`handoffCreatedAgentThread`). The DM access evaluation still runs at
  admission. A turn that is not routed is ignored and never denied. A
  denial is answered through the Slack client, and a web id is not a Slack
  channel.
- **Hydration and reads of the current conversation.** Turn context for
  `web` reads the conversation from the web store directly, and so does the
  read tool when it is asked for the current conversation. Both are routed
  before any read reservation, so neither goes through Slack's read gate or
  the shared app's record-only path, and neither spends the workspace's
  Slack read budget:
  - `src/slack/web-client-context.ts:118-204`
  - `src/slack/reading/service.ts:252`

  The usual context bounds and watermark still apply.
- **Schedules.** When a schedule is created from a `web` turn, the
  destination is normalized before it is saved. "Deliver here"
  (`current_dm_thread`) becomes a new thread in the person's real DM with
  the Agent (`initiator_dm`). The existing save and compensation path then
  opens the DM and starts the thread (`src/management/service.ts:7342`,
  `:7463`). No schedule ever stores a web id, so routine runtime,
  recovery, and validation need no branch. A schedule that posts to a
  Channel is unchanged.
- **Files.** For `web`, artifact staging uses a web file transport in place
  of `stagePrivate`'s Slack upload (`src/slack/artifact-staging.ts:89`).
  - The bytes go to Chickpea's state storage, owned by the conversation and
    capped in size.
  - The reply carries a web file receipt with an opaque file token, name,
    type, and size. It does not use the Slack artifact receipt, which
    requires a Slack file id and permalink
    (`src/slack/artifact-receipts.ts:48`).
  - The download route serves it with `Content-Disposition: attachment`,
    `X-Content-Type-Options: nosniff`, and `Content-Security-Policy:
    sandbox`.
- **Links and run history.** Usage rows carry the channel id, which gives
  the kind. Run history and
  usage show "Web chat" and link to the Agent's page with the chat open.
  They make no `chat.getPermalink` call and build no `slack.com/archives`
  link (`src/admin/usage-api.ts:223`,
  `src/management/mcp-v5/run-history.ts:913`). The MCP run history path
  quotes a DM's thread record to its own person
  (`src/management/mcp-v5/run-history.ts:121`, `:757`). For a web run it
  quotes only to the person whose conversation it is, while that person
  passes rule 2. Everyone else sees the run without an excerpt.
- **Receipts and Agent apps.** Receipts that a DM turn would post in its
  thread go into the web conversation. Receipts that a DM turn would send
  to the person's DM are unchanged.
  - A delayed receipt in the outbox stores its channel id and thread, as
    it does for Slack. Delivery resolves the web client from that channel
    id before any speaker is chosen (`src/management/receipts.ts:728`,
    `:758`, `:866`). A wake runs in its receipt's thread, so it has no
    place of its own to disagree with.
  - An Agent app's place check skips `conversations.open` for `web`
    (`src/slack/agent-apps/place.ts:78`).
- **Validators.** A narrow web-or-Slack channel pattern replaces the strict
  Slack pattern only in these places:
  - the current-conversation read
  - artifact receipts
  - the stop event

  The shared `SLACK_CHANNEL_ID` (`src/slack/ui/text.ts:55`) stays strict.

### Presses and modals

The press route builds a typed `SlackUiAction`, which is what the Slack
interaction route produces after parsing. It hands that action to the same
handler with the real presser's id. Chickpea never builds a `block_actions`
body only to parse it again.

A press names an opaque control token. The display model issued that token
for one revision of one message. The server refuses a token whose message
has changed since, so a press can never land on a control the person did
not see.

A control that opens a modal goes through the existing open-modal path
(`src/channels/slack.ts:3194-3210`) with a web trigger, and the web
conversation client records the modal. A modal submit answers inline. Field
errors return to the open modal, as Slack's `response_action: errors`
does, and the modal closes only on success.

Gateway installations never see `views.*` for web chat. The web
conversation client serves it.

### Sends, Stop, and New chat

- **Send.** The browser sends a client message id with each send.
  1. The DM access evaluation runs first, outside any transaction, because
     it awaits Slack facts about Channel placement. Those facts have the
     same freshness they have when a Slack DM is admitted. The evaluation
     records the local authority revisions it read: the membership's status
     and role, and the Agent's configuration revision, which covers its DM
     setting and Channel grants.
  2. The store names the message's `ts`, or returns the message an earlier
     send of the same client message id stored. The turn is built on that
     `ts`, because its job id, thread key and Run carry it.
  3. Then, in one store transaction, the server:
     1. checks that the generation is live;
     2. checks that those local revisions are unchanged;
     3. checks that the `ts` still follows every message of the
        conversation, and refuses the send to be built again when it does
        not;
     4. admits the turn;
     5. stores the person's message under that `ts`.

  If a revision changed, the send is refused and nothing is stored. The
  event claim is `web:<channel id>:<client message id>`. The stored
  message's text binds the id: a retry with the same id and text finds the
  earlier admission and returns it, and a retry with the same id and
  different text is refused. A job committed before its hand-off failed is picked up by the
  existing reconcile, as for a Slack event. The extraction of the
  admission core from `processSlackEvent` is its own commit, with no
  behavior change for Slack.
- **Stop.** The same stop path as Slack's Stop button.
- **New chat.** In one transaction, the server:
  1. retires the generation;
  2. tombstones its channel id;
  3. starts the next generation with a fresh channel id.

  Every request names its generation, so a stale tab cannot stop or clear
  the new conversation. The browser names it with an opaque handle, and the
  server maps that handle to the generation's channel id. The browser never
  receives the channel id.

### Fencing a retired or unauthorized conversation

Retiring a generation must stop work, not only late replies. Member
removal and Agent deletion retire every generation they touch.

- **At admission.** Every admission into a web conversation reads its
  channel id in the web conversation store and checks, in its own
  transaction, that the generation is live:
  - a send
  - a press
  - a modal submit
  - a setup wake
  - a follow-up turn
- **Before dispatch.** For a `web` turn, the executor reruns a cheap
  authorization before it dispatches, repairs, or reattaches a turn. It
  reads the turn's channel id in the web conversation store, and checks
  the live generation, the active membership, and the DM access
  evaluation. Today the direct-turn preflight trusts admission
  (`src/slack/installation-execution.ts:217`). A `web` turn does not.
- **On write.** Late writes from a stopping turn hit the tombstone and get
  `channel_not_found`.
- **Purge.** It runs only after the retired generation's pending and
  running work has settled or been cancelled. A retired generation owes
  nothing that can no longer be written: a delivered turn's cleanup is
  closed, a settled run's presentation is no longer repaired, and a receipt
  not yet posted is dropped. A dispatched turn whose run has not settled is
  ended fifteen minutes after its dispatch once its generation is retired,
  and after a day otherwise.

- **At apply.** An approval applies inside the turn, after dispatch
  (`src/slack/run-turn.ts:1989-2031`), when the proposal is claimed
  (`src/management/service.ts:4243`). For a proposal made in a web
  conversation, the claim reads the proposal's channel id and checks in
  the same transaction that the generation is still live. The management store shares the state
  database, so this is one transaction.

An approval press that races New chat therefore either applies before the
retirement commits, or is refused. It cannot apply afterwards.

## Retention: every copy of the text

New chat, member removal, and Agent deletion purge the conversation's
generations. Each copy is handled like this:

| Copy | Store | On purge |
| --- | --- | --- |
| Messages, modals, files | `web_chat_*` tables | Deleted. |
| Thread record and routes | `config_slack_public_context`, thread routes (`src/slack/public-context.ts:121`) | Rows for the channel deleted. |
| UI surfaces | `ui_surfaces` | Rows for the channel deleted. |
| Agent snapshots | `agent_snapshots`, the Agent's instructions and model frozen at a thread's first turn | Rows for the thread key deleted. |
| Turn jobs and staged input | `turn_jobs`, `slack_turn_inputs`, runner jobs and stops | Rows for the thread key deleted once settled. |
| Run receipts | Slack write ledgers and receipts of the conversation's turns in `app_settings` (`src/slack/run-receipt-keys.ts:6`) | Deleted with their turn jobs, once settled. |
| Browser actions | Browser action records in `app_settings`, with their thread pointers and index (`src/browser/actions.ts:30`) | Records for the channel deleted, with their pointers and index entries. |
| Sign-in continuations | `connection-oauth-continuation.*` in `app_settings`, with their provider-state pointers and resume index (`src/connections/oauth-continuation.ts:18`) | Records for the channel deleted, with their pointers and index entries. A sign-in still open then connects its account and resumes no turn. |
| Receipts owed to the chat | `management_receipt_outbox` | Rows for the channel deleted once delivered or failed. |
| Presentation snapshots | `slack_run_presentations` in the state store and in the thread's runner (`src/slack/run-presentations.ts:2690`, `src/slack/thread-runner.ts:396`) | Rows for the thread key deleted once settled. |
| Agent transcript | The thread's Flue instance, found through its binding by continuity key | Erased. The practice-run eraser (`src/state/test-run-instance.ts:170`) erases only practice bindings, so step 3 adds an erase for a production binding: the host erase on Cloudflare, and its rows in Flue's database on Node. Step 3 proves both. The host erase runs only on a deployment serving many installations, so a standalone Cloudflare installation needs its own. Until a target has an erase, a conversation with a transcript there is held whole, never purged around it. |
| Flue binding | `slack_agent_bindings` | Deleted after the transcript erase reads it. |
| Run bodies | Work ledger | Kept for run retention (30 days by default, `src/work/retention.ts:1`), as for a DM. The docs say so. |
| Generated images and screenshots | `generated_images:v1:*` in `app_settings` (`src/images/output-store.ts:4`) | Kept until the 24-hour sweep, as for a DM. They are scoped by a one-way hash of the workspace, Agent, channel, and file thread, and a purge is given only the workspace and channel. |
| Browser recording handles | `browser_recordings:v1:index` in `app_settings` (`src/connections/file-handles.ts:32`) | Kept as for a DM. A handle holds the provider's session id, a file name made from the time, and a size, under the same hash. It expires after 24 hours. |
| Sandbox session counts | `sandbox.monthlySessions.*` in `app_settings` (`src/sandbox/session-cap.ts:5`) | Kept as for a DM. A month's count keeps its last 1,000 reservation ids, which are turn ids: a channel id and a timestamp, no text. |
| Usage and run history | `usage_operations`, run history | No conversation text. They are kept as for a DM. |
| Schedule provenance and drafts | `routine_request_provenance`, `routine_confirmations`, `routine_schedule_actions` | Kept with the schedule, as for a DM. |
| Management proposals and requests | `management_change_set_proposals`, `management_requests` | Kept as the Agent's change history, as for a DM. The claim fence refuses an open proposal from a retired conversation. |
| Help-improve copies | Hosted run review (`src/review/capture.ts:83`) | Captured exactly as a DM is, when the workspace has the setting on. Their retention is the setting's. The docs and the panel's privacy line say so. |

The table is enforced in code as well as written here. Every store that
keeps rows keyed by a conversation registers a purge for a thread key or
channel. A test lists every table of the state store and of a thread
runner's storage. It fails when a table has neither a registered purge nor
an exemption with its reason. The same test lists every file that writes
`app_settings` with the key families, by prefix, of the keys it gives. It
traces the key of each write, a settings store call or SQL, through the
source to the text the key starts with. The trace follows constants in the
file or imported, functions that build keys, and keys a helper is given,
read at each call of the helper. A key belongs to the longest family listed
for its file that it starts with. The test fails when a file gives a key
that no listed family covers, when a file lists a family that none of its
keys falls in, and when a listed family has neither a registered purge nor
an exemption with its reason. A write whose key cannot be traced fails the
test unless its site is listed with a reason. The state Durable Object's
settings RPC methods are listed. The settings proxy calls them through a
stub, so their keys are traced where the proxy is called.

The panel's line reads: "Only you can see this chat in Admin. It isn't
posted to Slack." It does not promise that nothing is kept beyond the chat.
When the workspace has Help-improve on, the docs say web chats are
captured like DMs.

## Storage

These tables live in the installation's state store and are built in
`buildTagStateStores` with `CREATE TABLE IF NOT EXISTS`. Node gets the same
SQLite store.

- `web_chat_conversations`: id, generation, workspace, Agent, membership,
  Slack user, channel id, root `ts`, revision, open modal, status line,
  times, retired time. There is a unique live row per (workspace,
  membership, Agent). The channel id is unique across generations, and it
  is how every other record finds its conversation.
- `web_chat_messages`: conversation, `ts`, revision, author, ephemeral
  recipient, sender name and avatar, `text`, `blocks`, stream chunks,
  reactions, file references, the client message id (unique per
  conversation), and times.
- `web_chat_files`: conversation, file id, name, type, size, and bytes in
  bounded chunks.
- `web_chat_tombstones`: retired channel ids until their turns settle.

Every write bumps the conversation's revision. New store methods ship
behind `withStoreFallback`. The web conversation client's fallback is
always a refusal and never a Slack call.

## Version skew

During a deploy, an older runner or Flue object can run a turn that a newer
Worker admitted. An object built before the guard has no guard. A support
report taken at admission can also go stale before dispatch or repair.

So support is checked where work is consumed. Each build declares a web
conversation level, and `src/slack/web-conversation-support.ts` defines the
levels. A runner or Flue instance refuses to dispatch, repair, or reattach
a `web` turn unless its own build's level is at least the level a `web`
turn needs. Its level is read at that moment, not from a cached report.

An object built before the guard cannot refuse, so the newer side refuses
for it. A runner declares its level when it takes a turn up, and the state
store hands a `web` turn to no runner below the needed level. A runner that
declares none counts as level 0.

A build below the needed level leaves a `web` row inert on every path. Its
state store hands the turn to no runner, whatever level the runner declares.
It wakes no Agent object and shows no status for it. It resolves no Slack
client for the turn's repair, cleanup, or failed receipt. It applies no
proposal whose origin is a web conversation, and refuses before it claims
the proposal.

A refused turn waits and retries like any turn whose object is unavailable,
for 15 minutes from its admission. The wait spends no attempt. That includes
a turn whose staged input an older Flue object refuses. After the wait the
turn ends as not runnable, with an operator log line and no Slack call. Its
Slack cleanup closes in the same write, so the ended row pins nothing. A
waiting `web` run takes none of a drain's claim budget, so Slack runs behind
it are not delayed.

An older state store cannot refuse inside a method it already has. A check
of the caller's level in an existing method does not protect a store that
has no such check. So the two writes that start work in a web conversation
use store methods that only web conversations use:

- web admission
- the apply of an approval made in a web conversation

A store from before these methods rejects the call as unknown. Nothing is
admitted and nothing is applied. The proposal claim checks the
conversation's live generation in the same transaction, as "Fencing a
retired or unauthorized conversation" requires. Step 3 adds both methods in
the change that raises the build's level to 1.

The chat routes also stay off until the installation's state store reports
the needed level. That keeps the panel from offering what cannot run yet.

Skew only ever runs one way. Chickpea rolls forward and never back
(`AGENTS.md`), and a state store admits a `web` turn only once it reports
the needed level. So a state store that holds a `web` row never runs code
below that level again. The objects that can be older than the store holding
a `web` row are runners, Flue instances, and a Node process while it
restarts. The guards above cover those. A state store below the needed
level never meets a `web` row, so the paths that would matter only inside
such a store are not part of this design. Rolling a store back after it
admitted `web` turns is unsupported, like any other rollback.

The two store methods and the fences are in the build before the level is
raised. The level is raised by the change that completes the transcript
erase on every target, because a build at level 1 may hold conversation
text, and the purge deletes a conversation only after its transcript.

## The read route and the display model

`GET .../chat?since=<revision>` returns what changed since that revision,
plus the generation and the new revision. The first read returns the
latest page, with a cursor for older pages.

The route projects stored payloads into a display model. The browser never
receives `action_id`, `block_id`, `value`, `private_metadata`, or any
Slack, surface, or proposal id.

- **Controls** carry opaque tokens.
- **Pickers.** A select, user picker, or Channel picker gets its options
  from the server, limited to what the person may choose. A submitted
  choice must be one the server issued. The current Slack path checks only
  an id's shape (`src/slack/ui/render-form.ts:353`, `:376`), and that is not
  enough without Slack's own picker.
- **Modal field errors** are keyed by opaque field tokens, not by block id.
- **Mentions** resolve to names on the server, with the viewer's own
  Channel visibility. Names are cached on the message for a short time and
  checked again after it. An id the viewer may not see renders as
  `@someone` or `#private-channel`.
- **Deletions.** A change set reports deleted messages as well as changed
  ones.

The browser polls about once a second while a turn runs. While the panel
is visible and idle it rereads every 15 seconds and on focus. Repaired
replies and work started from another tab therefore appear without a
send. The poll is exempt from the per-request success audit row. Admin has no streaming responses today, and
it serves Admin requests one at a time behind one state store
(`assets/admin-ui/admin.js:18053`), so a held connection could stall other
Admin calls.

## Rendering

The renderer and the panel ship as their own static assets under
`assets/admin-ui/`. They do not go into `admin.js`, which is already 23,099
lines.

Two prior-art surveys found no renderer that runs without React and covers
what Chickpea sends. `slack-blocks-to-jsx` (MIT) needs React and Tailwind,
so it serves as the visual reference. `slack-to-html` (MIT) covers only
mrkdwn text and does not sanitize.

Chickpea writes its own three small grammars:

- mrkdwn, in `section` and `context`
- Slack's markdown subset, in `markdown` blocks and `markdown_text` chunks
- plain text

A full CommonMark parser would render things Slack's markdown block does
not, so it would cost fidelity, and it would add a browser dependency.

- **Coverage.** The renderer covers the block and element types Chickpea
  emits to DMs. An inventory test fails when `src/slack` starts emitting a
  type the renderer does not list.
- **Safety.** The display model is untrusted. The renderer works in a fixed
  order:
  1. Tokenize `<…>` first.
  2. Decode only `&amp;`, `&lt;`, and `&gt;`.
  3. Escape every text run.

  Links pass `new URL` with `http:`, `https:`, or `mailto:` only. Every
  attribute is escaped for its context. Raw HTML in markdown is text.
  Avatars and card images outside Admin's `img-src` render as a link or a
  placeholder.
- **Fidelity.** The message row, block spacing, button styles, context
  text, code, quotes, tables, the status line, and the task timeline follow
  Slack's client, inside the Chickpea panel.
- **Streaming.** Updates repaint only the changed message and the status
  line. The panel's nodes sit outside the region that Admin's `render()`
  replaces, so the composer's draft, its focus, and the scroll position
  survive.

Tests:

- Golden fixtures produced by Chickpea's real emitters.
- An XSS corpus, checked by scanning the output for any tag or attribute
  outside an allowlist.
- Streaming tests that check the draft and scroll survive.

## Admin

- **Opening.** A gold **Chat** button sits in the Agent header. It shows
  only when the viewer may chat by rule 2. It opens a panel docked beside
  the Agent page, which stays live. An expand control widens the panel for
  screen sharing.
- **The panel.**
  - The header shows the Agent and has New chat, expand, and close.
  - The transcript is drawn like Slack.
  - The composer has Stop while a turn runs.
  - One line reads: "Only you can see this chat in Admin. It isn't posted
    to Slack."
- **After a turn that changed the Agent.** The page rereads the Agent, and
  the tray moves to the changed tab. An unsaved draft is never overwritten.
- **Nothing internal.** The panel shows no internal ids, receipts, traces,
  or run records (`AGENTS.md`, "Product UI requires product intent").

## Docs this changes

These documents name web chat conversations, what is kept, and for how
long:

- `README.md`: the "Reads Slack" row, the FAQ line on the conversation
  archive, and "Good to Know"
- `docs/shared-gateway-data-handling.md`
- `docs/runbooks/slack-reading.md`
- `TELEMETRY.md`

## Delivery

Each step lands on its own and is verified before the next. Steps 2 and 3
change no behavior until the routes turn on.

1. **This note (T0, privacy weight).**
2. **Groundwork (T3).**
   - The conversation kind, derived from the channel id, and the
     boundaries that hold it: Slack ingress refuses a web id, admission
     and the stored records require the DM shape, routing is pinned to
     the conversation's Agent, and the outbox settles an unreadable row
     as failed.
   - The wire guard and its inventory test.
   - Routine delivery's client moved onto the factory.
   - The admission core extracted from `processSlackEvent`, with no change
     for Slack.
   - The execution-time support check on runners and Flue instances.
   - The purge registry and its inventory test of tables and `app_settings`
     key families.
   - The spike repeated in gateway mode and on workerd, with the Flue agent
     running and the guard failing closed.
3. **The web conversation core (T3).**
   - The store, and the deny-by-default web conversation client bound at
     the resolvers.
   - The kind switches: routing, hydration and current reads, schedules,
     links and run history, receipts and the outbox, and validators.
   - The routes with the chat policy, the send transaction, generations,
     fencing, and purge.
   - Web-only store methods for web admission and for the apply of a web
     approval. An older store rejects them as unknown. The proposal claim
     checks the generation in the same transaction.
   - The build's web conversation level raised to 1, in the same change.
   - Every web turn row is written with a thread key. The purge finds turn
     rows by thread key, and a row written without one, as when its
     coordinates are unusable (`src/slack/turn-jobs.ts:3245`), outlives it.
   - A dispatched web turn whose Flue run never settles has a deadline or
     an operator path that settles it. Until then it holds the purge
     (`src/state/conversation-purge.ts:221`).
   - The docs.

   Proven headless through the offline harness on direct and gateway
   installations:
   - a turn
   - a self-edit
   - a proposal approval
   - a refused presser
   - a retried send, and a retry with changed text
   - New chat during a turn, with a racing approval press
   - member removal during a queued turn
   - a refused machine principal
   - a turn whose tool tries a Slack write or file upload, refused with no
     request sent
4. **The Admin panel and the Slack renderer (T2).** Golden fixtures, the
   XSS corpus, and the streaming tests.
5. **Files and modals (T2).** The web file transport and download route,
   modal forms, and the key card.
6. **Live check on a QA lane.** The definition of done:
   - A person who may DM and edit an Agent opens it in Admin, presses Chat,
     and asks a question. The answer appears as Slack would show it.
   - Asked to change itself, the Agent changes, and the page shows it, with
     Undo.
   - Asked to post to a Channel on a schedule, it proposes. Approving adds
     the schedule.
   - A reload keeps the thread, and New chat clears it.
   - A person who may edit the Agent but may not DM it sees no Chat
     button, and the routes refuse them.
