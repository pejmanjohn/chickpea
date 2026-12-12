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
- It deletes the conversation under a tombstone, and keeps the Agent's
  working records as a DM's are kept (see "Retention").

An earlier revision erased every copy of the text, including the Agent's
transcript, once the retired generation's work settled. Its reviews kept
finding races between that erase and work still in flight, and Node and
standalone Cloudflare had no erase for a production transcript. A DM's
working records are not erased per conversation, so the erase went.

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
| The thread lives in Slack. Chickpea's thread record keeps at most 200 messages and goes after 30 idle days (`src/config/store.ts:198`). | Chickpea keeps the conversation the panel shows until New chat, member removal, or Agent deletion. The Agent's working records are kept as a DM's are. | The maintainer's call. A demo is prepared ahead and must survive a reload. No Slack copy exists to fall back on. |
| A schedule that delivers "here" posts in the DM thread. | It posts in a new thread in the person's Slack DM with the Agent. The thread is made when the schedule is created. | A schedule runs when no browser is open. This reuses the path that schedules made through MCP already take (`src/management/service.ts:6900`, `:6940`, `:6959`). |
| Mentioning another Agent hands the thread over, and an Agent can ask a teammate in the open. | Neither happens. The Agent names who to ask. | A web conversation has one Agent and no audience. |
| People and Agents attach files, and Slack keeps them. | Files appear under the message in the panel and download from Admin. Chickpea keeps them with the conversation: at most 8 MB a file and 64 MB a conversation. | File bytes never go to Slack for a web conversation. |
| Slack's Stop button in the Agent view. | A Stop button under the composer while a turn runs. | Same control, drawn in the browser. |
| A modal can push a second view over the first, and closing it shows the first again. | The conversation holds one modal. A pushed view takes the place of the one under it. | The panel draws one dialog, and no modal Chickpea opens pushes a view. |
| A submitted form or key form closes at once, and the card shows the check while it runs. | The form stays open, with its button busy, until the answer is admitted or the key is saved and checked. Then it closes. | A modal submit answers inline, so field errors and the result come from one request. |
| A modal is the Slack client's own. A reload loses it. | The open modal is kept with the conversation. It comes back after a reload, and in another tab, until it is dismissed, submitted, or New chat. It also stays after its card is answered, replaced or expired, and a submit then gets the card's refusal in the form. | The read route is the panel's only source, so what it shows must be what the server holds. |
| Closing a modal always closes it. | A dismiss can be refused, and the dialog comes back: when the modal was drawn again since the panel read it, and while a submit of it is being answered. | The server holds the modal, and a dismiss addresses one drawing of it. |
| `views.update` keeps what the person typed in every block that keeps its ids. | A view drawn again has a new revision, and its fields come back empty. Only a handler's own update or push draws one again. A picker whose options changed does not: the modal keeps its revision, and every other field keeps what was typed. | A field's token binds the revision it was drawn at, and the panel restores typed values by token. |
| Two submits of one modal each reach the handler, and a card answers the first. | One submit holds the modal while it is answered. A second submit, and a dismiss, are stale until it ends. | The handler checks a key and writes it, so it runs once for a modal. |
| A refusal says "Reply in the thread instead." The key form says the key "won't be posted in Slack" and that a long value is "too long for Slack". | "Reply in the chat instead." "It isn't kept in this chat". "Too long to add here". The Agent's wake note says "Chickpea's Add key form", without "in Slack". | A web chat has no thread, and Slack is not where the key was typed. |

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
  surface store, which returns a web conversation's card only to a caller
  acting in that conversation: a scope, a channel named beside an id or a
  turn, or `getWebSurface` for the web press route. No Slack handler holds
  a web channel, so a Slack press, submission, key form, or gateway receipt
  naming a web card is answered as for a card that is gone, and claims none.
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
  `chat.startStream`, `chat.appendStream`, `chat.stopStream`. A
  `chat.postMessage` may name the conversation's own staged files in
  `web_files`, which only this client reads (see "Files" below).
- `assistant.threads.setStatus`, `assistant.threads.setTitle`,
  `agents.sessions.setStatus`
- `reactions.add`, `reactions.remove`, `reactions.get`
- `conversations.replies`, `conversations.history`, `conversations.info`,
  `conversations.members`
- `views.open` and `views.push` with a web trigger, and `views.update`
  with a web view id

A bot's `client_msg_id` is kept with its message. A repeat of the id by
the same bot answers the message stored first and writes nothing, as Slack
does for a retried post. A bot's ids and the person's client message ids
never meet, because each author's ids are their own.

The store issues each web trigger and keeps it for 30 seconds. A press on
a control that opens a modal gets one, and so does a modal submit, as
Slack gives each a `trigger_id`. `views.open` and `views.push` spend it,
and answer `expired_trigger_id` for a trigger that is spent, expired, or
was never issued. `views.push` with no modal open answers `not_found`.
`views.update` with a `hash` that is not the open modal's latest answers
`hash_conflict`. A submit claims the open modal first (`claim_modal`), which
names the view id and the hash it was drawn at, and gets its trigger with
the claim. While the claim lasts, another claim and a close that does not
name it answer `modal_claimed`. The claim ends when its holder settles or
releases the modal, when the view is drawn again, when a new modal takes
its place, at New chat, and after 60 seconds. A claim changes no revision.
A trigger and a view id each start with the channel id of
the conversation that issued them, so a call that names another
conversation's is refused before it reaches the store.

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

- **File staging.** For a `web` destination it stages only through the web
  file transport, which holds no Slack client and writes to the web
  conversation store. Handed a Slack transport for a `web` destination, or
  the web transport for a Slack one, it refuses. The web conversation
  client still refuses every `files.*` call.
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
  opens the DM and starts the thread (`src/management/service.ts:6959`,
  `:6995`, `:7068`). A web turn then lists and changes the person's own
  DM schedules, as a signed-in MCP caller does. No schedule ever stores a
  web id, so routine runtime, recovery, and validation need no branch: the
  request kept with a schedule is filed under a digest of the turn's event,
  which marks it as typed in a web chat, and no readback quotes its words.
- **Files.** A web plan mounts the file and image tools a DM plan mounts:
  `post_artifact`, `complete_file_delivery`, `generate_image`,
  `recover_image`, and the browser step's screenshot and recording
  attachments. For `web`, artifact staging uses a web file transport in
  place of `stagePrivate`'s Slack upload (`src/slack/artifact-staging.ts`,
  `src/slack/web-file-transport.ts`).
  - The bytes go to the web conversation store (`web_chat_files`), in the
    transaction that checks the generation live. A file is at most 8 MB,
    and a conversation's files 64 MB together. Over either, staging
    refuses, and the tool's result tells the Agent which limit it met.
  - Every conversation's files together are at most 1 GiB in one state
    store, summed in the same transaction (`WEB_CHAT_STORE_FILES_MAX_BYTES`).
    The bytes live in the installation's one state store beside
    configuration, identity, and turn jobs, and a SQLite Durable Object
    holds 10 GB. Base64 costs a third more than the counted size, so the
    ceiling is about 1.4 GB on disk and leaves over 8 GB to everything
    else. The one conversation limit alone would not: about 150 full
    conversations reach 10 GB, and then every write in the installation
    fails. At the ceiling staging refuses as `store_files_full`, which the
    tool reports as `workspace_files_full`, and the Agent is told to say
    that files cannot be attached in a web chat for now. It is not told
    that this chat is full. Other writes go on. Longer term the bytes
    belong in object storage; that is accepted for step 5a.
  - Both sums charge a file more than its bytes (`webChatFileCharge`):
    4 KiB for the file, which covers its row, its index entries and its
    name in the message that shares it, and 8 KiB for each chunk, which
    covers the chunk's row, its key and a last page partly filled. A
    one-byte file is charged 12,289 bytes, so a conversation holds at most
    5,460 of them and an 8 MB file is charged 1.6% more than its size. In
    an isolated check 500 one-byte files grew a Node store by about 426
    bytes each, so the charge is well above what a small file costs.
  - A state store keeps at most 10,000 files, however small
    (`WEB_CHAT_STORE_MAX_FILES`), and refuses the next as
    `store_files_full`. The count bounds what a stage reads: one
    conversation's sizes by a range of the index
    `idx_web_chat_files_usage` (conversation, size), and every file's
    count and sizes from that index alone, at most 10,000 entries of about
    50 bytes. It reads no file row and no bytes. A running total was not
    used: five writes delete files (staging's own drop, a message's
    deletion, retirement, the sweep, and a conversation's purge), and a
    total any of them missed
    would be wrong for good, where a sum over the rows cannot drift.
  - The store takes a file's chunks only as `webChatFileChunks` cuts
    them: every chunk full but the last. A file's chunk rows therefore
    follow from its size, at most 16, which is what the charge and the
    sweep's bound assume.
  - The store reads a file's type from its first bytes, never from the
    name the Agent chose.
  - The reply carries a web file receipt with the file's opaque id, name,
    type, and size. It does not use the Slack artifact receipt, which
    requires a Slack file id and permalink
    (`src/slack/artifact-receipts.ts`). A file's id starts with its
    conversation's channel id, so the wire guard refuses any Slack request
    that carries one.
  - A reply with files is posted fresh, as a DM reply with files is. Its
    final message names the files in `web_files`, and the store shares
    them with that message in the transaction that stores it. Nobody reads
    a staged file before then. A file goes with one message: a later
    message that names an already shared file shares nothing, so deleting
    the first cannot leave a chip with no file behind it.
  - A file no message came to share becomes eligible for deletion once it
    is a day old: a failed turn's, a discarded receipt's, the first copy
    from a turn replayed after a disconnect. A sweep deletes it
    (`src/web-chat/file-sweep.ts`) in batches of at most 25 files, oldest
    first, each batch with its bytes in one transaction, over a partial
    index on unshared files. It runs every scheduled minute: on Cloudflare
    inside the state Durable Object's `maintainWork`, and on Node among
    the scheduled duties, so a conversation that never stages again loses
    its orphans too. Staging also drops the conversation's own before it
    counts them. A shared file is never swept.
  - One run makes batches until none is left, up to 40 batches (1,000
    files), and starts no batch after 2 seconds. A store holds at most
    10,000 files, so the largest backlog there can be is gone in ten runs
    that reach their 40 batches; a Node run that stops at the time limit
    deletes fewer and leaves the rest to the next. The guarantee is eligibility after a day and deletion
    in the runs that follow, not deletion at a moment: a run is skipped
    when the deployment is stopped, and on Cloudflare when the work purge
    or the presentation maintenance before it in `maintainWork` throws.
    The clock of a Durable Object does not advance during synchronous
    work, so there the batch count is the bound that applies.
  - A browser recording arrives as a stream with a declared length. The
    transport refuses a declared length over 8 MB unread, reads into one
    buffer of the declared length, cancels the stream at the first byte
    past it, and refuses a stream that ends short. Nothing is staged in
    either case.
  - The download route serves it with `Content-Disposition: attachment`,
    `X-Content-Type-Options: nosniff`, and `Content-Security-Policy:
    sandbox` (see "The read route and the display model").
  - The thread record and the image inventory name Slack files only, so a
    later turn cannot pass a web chat's earlier file back to a tool by an
    `img:N` handle. It can still resend a generated image by its
    `savedImage` handle, as in a DM.
- **Links and run history.** Usage rows carry the channel id, which gives
  the kind. Run history and
  usage show "Web chat" and link to the Agent's page with the chat open.
  They make no `chat.getPermalink` call and build no `slack.com/archives`
  link (`src/admin/usage-api.ts:223`,
  `src/management/mcp-v5/run-history.ts:913`). The MCP run history path
  quotes a DM's thread record to its own person
  (`src/management/mcp-v5/run-history.ts:121`, `:757`). For a web run it
  quotes only to the person whose conversation it is, while that person
  passes rule 2; once they do not, the run stays listed with no words
  quoted. From everyone else the run is hidden and counted, as another
  person's DM is. Usage names the run "Web chat" in its activity row and
  in the by-channel breakdown, links the chat only for the run's own
  person, and sends the browser no id that holds the conversation's id.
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
  Slack pattern in one place, the current-conversation read. A Slack
  artifact receipt and Slack's `agent_session_stopped` event stay strict:
  a web turn stages no Slack file, and a web Stop is the web conversation
  store's own operation.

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
(`openSlackUiModal`, `src/channels/slack.ts`) with a web trigger, and the
web conversation client records the modal. These are the modals a DM
opens: a form too long for its card, a question's "Something else…", and
the key form of the Add key card. A click that cannot open its modal goes
on to the click handler, which tells the person why, as in Slack.

The conversation holds one open modal, and the read route gives it with
every read (see "The read route and the display model"). The modal's
record is the view as it was opened. Nothing a person types into it is
stored with it.

A modal submit is a press addressed to the modal: the modal's key, the
revision it was drawn at, and its submit token. The server refuses a
revision the modal is no longer at, a token that is not this modal's, and
a key from another conversation. Each field is named by its control's
token, and its value is read as a message's field is: a choice must be one
the server issued, and a picker's options are read again from Slack and
the stores. A picker that offers something else by now makes the submit
stale. The modal keeps its revision, so the next read gives the picker its
options of that moment under a new token, and every other field keeps its
token and what was typed in it.

The route then claims the modal in the store, as it was drawn. A dismiss,
a redraw, another modal, New chat, or another submit that got there first
makes this submit `stale_control` (or `conversation_replaced`), and the
handler is not called. A state owner from before the claim refuses it, and
the route answers 503 without calling the handler.

The route builds a typed `SlackUiViewSubmission`, which is what the Slack
interaction route produces after parsing a `view_submission`, with the
person's own Slack user id, the view's `callback_id` and
`private_metadata` from the modal's record, and a web trigger. It hands
that to the same handler (`submitWebConversationModal`,
`src/channels/slack.ts`). The submission is read first as Slack's request
is read:

- **Field errors**, and a card that can no longer be answered, are
  Slack's `response_action: errors`. The route answers them keyed by field
  token, the claim ends, and the modal stays open at the same revision.
  Errors that name no field the modal shows answer 409 `stale_control`, so
  the panel reads the latest and says that something changed.
- **A valid submission** goes to the view submission handler, which
  admits the answer through the web admission or saves the key. The route
  waits for it. Then it closes the modal, before it answers.
- **`update` and `push`.** A handler that answers `response_action:
  update` or `push`, or that calls `views.update` or `views.push` while it
  runs, leaves a modal open. The route settles only the modal it
  claimed, so the next read gives the new one with a new revision. A
  pushed view has a new key. A settle the store refuses for any other
  reason answers the refusal, and the answer is not kept.

A modal answers a card of the conversation it was opened in. The
submission handler reads its card through the surface store as the press
route does, and a card of another conversation is answered as one that is
gone.

A dismiss is a press on the modal with `dismiss` and no control. It
closes the modal, so a reload does not show it again. A dismiss of a
modal that is already closed, or that closes while the dismiss is served,
succeeds and changes nothing. A dismiss at a revision the modal is no
longer at, or while a submit holds it, answers `stale_control`. A view that set
`notify_on_close` is told, as Slack's `view_closed` tells it. No modal
Chickpea opens sets it, and the Slack interaction route handles no
`view_closed` either, so an installation wires no listener.

**The key card.** The Add key card works as in a DM. Its button opens the
key form. The submit carries the key in the request body, and the route
hands it to the key form's own handler (`saveKeyFromForm`,
`src/slack/key-form.ts`), which checks it and saves it through the save a
Slack form uses (`saveSlackFormKey`). The key is kept only where that
save keeps it. It is not in `web_chat_messages`, the modal's record, a
display model, a log line, an audit row, or any response:

- A key submit is fenced on the conversation. The handler asks whether the
  generation is live and its person passes the whole chat rule
  (`authorizeWebTurn`) at each of these points:
  - before anything else;
  - before each request that carries the key to the service: an API
    check and each redirect it follows, the second request a replacement's
    check sends, and an MCP check's initialize, listing, account probe and
    redirects;
  - once more, last, before the connection's row and the key are written.

  Nothing is asked between those two writes. A replacement writes the row
  first, with its account name and tool list, then the key; a refusal
  comes before both, and a key write that then fails puts the row back as
  it was (`saveConnectionCredential`,
  `src/management/connection-credential.ts`).

  One refusal ends the submit. Nothing more is sent or written, and the
  refusal is not a finding about the key: no reason reaches the card or
  the Agent (`KeyNoLongerTakenError`, `src/management/slack-key-save.ts`).
  The key is written by the settings store and the chat rule reads Slack,
  the identity store and the conversation, so no one transaction holds
  both. The write is the next thing done after the last answer, and New
  chat that lands between that answer and the write does not stop it.
- What the service answers is never copied. A check that sends a key a
  person just typed, here, in Slack's form, on the setup page or in Admin,
  gets its reason from one function (`typedKeyReason`,
  `src/connections/connection-reason.ts`). That function takes the HTTP
  status, the connection's own host and address, and Chickpea's reading of
  the failure. It has no input for the service's text, so the reason, the
  Agent's wake and the setup page's error hold no scope, no `Retry-After`
  and no body text. A 429 says to wait a minute. An MCP status comes from
  the transport's error or the HTTP answer, never from an error's message.
  A sign-in's check still names the scope and reads the wait.
- An MCP server's tools and account name are stored only without the key.
  Each field is kept only when it holds none of the credential the request
  carried (`src/connections/reflected-credential.ts`). The comparison
  ignores case and reads the field as sent, percent-decoded up to three
  times, with JSON escapes undone, and inside any base64, base64url or hex
  run. Text it cannot read that far is dropped. A tool whose name or input
  schema holds the credential is dropped whole. In a schema, a JSON Schema
  keyword and a type name under `type` are not read as the server's
  words, so a key such as `OBJECT` keeps an ordinary tool. Discovery
  applies this to each tool as the server sent it, before a title or
  description is shortened. When no tool is left, setup saves no empty
  tool list: it reports that the list could not be checked. A
  conversation's own later listing is read the same way before it is
  stored, and its drift line names no listed, stored or granted tool that
  holds the credential (`src/management/mcp-listing-record.ts`).
- The modal's record is the view, which has no value in its key field.
  After a field error the read gives that same view, so nothing typed
  comes back from the server.
- A field error names a field token and a fixed sentence.
- The answer kept under the Idempotency-Key is a handle and a revision.
  The key's request fingerprint is a digest keyed by the installation's
  secret (`CHICKPEA_AUTH_SECRET`), so the stored row cannot be used to
  guess a short secret.
- The card's redraws, the receipt and the Agent's wake are the Slack
  form's, which never carry the key.

Gateway installations never see `views.*` for web chat. The web
conversation client serves it.

### Sends, Stop, and New chat

- **Send.** The browser sends a client message id with each send. The store
  keeps an id of at most 128 letters, digits, dots, dashes and underscores,
  and refuses any other.
  1. The store names the message's `ts`, which is the earlier message's
     when a send of the same client message id stored one. This step writes
     nothing, and answers only the conversation's own person: the request
     names the signed-in membership, the Agent and the linked Slack user,
     and any other caller gets one refusal whatever the id or its text.
     It answers the `ts` and the thread's root, nothing else: the
     conversation, and whether the id was sent before with other text, are
     answered only to a request that carries the authority step 2 read,
     while the store still reads the same.
     The turn is built on that `ts`, because its job id, thread key and Run
     carry it.
  2. The chat rule (rule 2) is decided before anything reads the message's
     text. It runs outside any transaction, because it awaits Slack's record
     of the person and Slack facts about Channel placement. Those facts have
     the same freshness they have when a Slack DM is admitted. The decision
     records the local authority it read: the membership's role, whether
     it is active (its status, its access overlay, and its link to the Slack
     user who chats), and the Agent's configuration revision, which covers
     its DM setting, with its Channel grants.
  3. Then, in one store transaction, the server:
     1. checks that the generation is live;
     2. checks that the authority is unchanged;
     3. checks that the `ts` still follows every message of the
        conversation, and refuses the send to be built again when it does
        not;
     4. admits the turn;
     5. stores the person's message under that `ts`;
     6. records the send on the message: that it was admitted, the turn
        queued for it, and what its words answered (see "A send is admitted
        once").

  If the authority changed, the rule is decided again and the admission is
  tried again, at most three times. An edit of the Agent during a send
  therefore refuses nothing. The send is refused as unavailable only when
  the person no longer passes the rule, and nothing is stored. The
  event claim is `web:<channel id>:<client message id>`. The stored
  message's text binds the id: a retry with the same id and different text
  is refused. A retry with the same id and text takes the whole path again,
  so the chat rule is decided before anything of the conversation is
  answered. It finds the send recorded as admitted and is reported as a
  duplicate, read back under the authority the rule just passed on. A send
  that stored its message and queued no turn is finished by its retry. A job
  committed before its hand-off failed is picked up by the existing
  reconcile, as for a Slack event. A send this request admitted answers the
  conversation as its admitting transaction read it when the read-back
  fails, never one read before the rule. A repeat of a send admitted
  before has no such reading: when its read-back fails or reports a changed
  authority, it is answered `unavailable`, with nothing of the conversation.

  **A send is admitted once.** The stored message records its send, in
  three states:
  - *stored*: the conversation holds the words and no turn. Only a send
    whose words are read against a waiting change set before its turn is
    built is ever left here, and a send whose admission failed after that. Its retry admits it.
  - *held for judging*: one request reads the words against a waiting
    change set. It holds the message for 30 seconds, longer than the
    reading takes. A retry in that time is answered `unavailable` and may
    ask again: it cannot admit the send without that reading, and cannot
    read it a second time. A holder that never returns loses the message
    to the next retry. A request whose hold another request replaced is
    never admitted with what it read, even after the newer hold lapses.
    The hold names the change set the words were first read against. A
    later reading or admission of the same message answers only that
    change set, and only while it still waits. If it is gone, or another
    waits in its place, the words are read by no judge and the send is
    admitted as ordinary conversation: it approves and declines nothing,
    and answers no browser step asked for since.
  - *admitted*: written by the transaction of step 3, with the turn's id
    and what the words answered. It is final. A repeat of an admitted send
    is handed to no admission, whatever became of its Slack claims, which
    expire after two hours. So a "stop" sent again later spends no browser
    step asked for since and stops no later run, and an "approve" sent
    again approves nothing.

  A typed stop that the running turn takes is stored and reported as
  accepted. If that turn had already ended, the same message is admitted
  again under its own `ts` and queued as an ordinary turn, and the send is
  accepted only once that admission succeeds. A stop or check-in phrase as
  the conversation's first message steers nothing: it is admitted and stored
  as an ordinary message.

  The person's message enters the thread record only after this admission.
  A typed "approve" or "stop" that answers a browser step is read before the
  admission, and the admission's transaction answers the step with the
  message: only the step that was read, while the thread still points at it
  and it is still pending. A step that replaced it is left as it is. The
  store answers a step only when its scope is the admitted turn's own: the
  turn's workspace, conversation and thread, the conversation's Agent, and
  its person.

  A typed answer to a waiting change set in other words than the exact
  approval is judged by a model. For a web send the store first stores the
  message, under the checks of step 3 and with no turn, and holds it for
  the request that reads it. The exact approval words are stored and held
  the same way before they approve, so a send whose admission failed keeps
  its `ts` and the change set it approved. The judge's answer writes nothing. A decline is
  written by the transaction of step 3, after it checked the generation
  live and the authority unchanged: it retires the change set only while it
  still waits, and only one made in this conversation by its person. A
  decline whose send is refused, because New chat committed or the person
  lost access while the judge read, retires nothing. A change set proposed
  by a turn that began after the message is never the one its words
  answer, in a Slack conversation too. The admission queues
  the turn for the stored message. A send refused at the store, or a repeat
  of an admitted one, reaches no judge.

  A press, a modal submit, a setup wake, a follow-up turn and a task
  resumed after a connection's authorization decide the same rule first and
  are admitted by the same store method, which compares their authority the
  same way. A resumed task is one turn in the conversation's thread, as the
  conversation's person, for the Agent the task ran as. It is admitted,
  refused for good (the continuation is cancelled), or left for the next
  pass when Slack or a store cannot answer. A store that fails on any read
  of the generation, the admission's own included, is "cannot answer",
  never a generation that was replaced. A continuation records that the
  running task itself asked for the authorization. One built from
  coordinates a browser supplied names no task Chickpea saw, and is refused
  for good, as is one for a thread that is not the conversation's.

  **Web work enters only through web admission.** Every shared Slack entry
  point that can admit, resume, claim or steer work refuses a web
  conversation: the top-level DM steering branch and its thread listing,
  the Slack admission, the turn queue, steering, an edit, the Slack resume
  after authorization, and the generic proposal claim. Each refuses on any
  coordinate it is handed, not the first: a channel id, or a thread key or
  claim key built from one. A repeat of a row web admission queued is
  answered as a repeat before the queue is swept, so it never queues a row
  in place of one that ended. `tests/web-conversation-entry-points.test.ts`
  reads the state store, the claim store and the turn queue, and fails for
  a method that takes a channel, a key, a job, an edit or a delivery, or
  whose parameter's declared type carries a channel, thread key, continuity
  key or claim key field, unless it is tested to refuse a web conversation or listed with the reason it
  may take one.
- **Stop.** The same stop record and delivery as Slack's Stop button,
  decided by the web conversation store's own stop: one transaction checks
  the generation live, the stop its person's, and the thread that
  generation's own. The stop takes the turns the thread holds in that
  transaction and none admitted later: its cutoff is one microsecond after
  the last of them, read from the queue and from no clock. Generic steering
  takes no web thread. The stop reads the legacy turn queue, so a web
  conversation is never placed on the ledger canary, even when the
  deployment names its id.
- **New chat.** The server stops a running turn through that stop,
  then, in one transaction:
  1. retires the generation;
  2. tombstones its channel id;
  3. deletes the conversation (see "Retention");
  4. starts the next generation with a fresh channel id.

  The stop is Slack's Stop: a step already under way may finish. Its
  writes to the conversation hit the tombstone, and its other effects are
  those of a DM turn that finished.

  Every request names its generation, so a stale tab cannot stop or clear
  the new conversation. The browser names it with an opaque handle, and the
  server maps that handle to the generation's channel id. The browser never
  receives the channel id.

### Fencing a retired or unauthorized conversation

Retiring a generation stops new work and refuses late writes. Member
removal and Agent deletion retire every generation they touch. Work
already running is handled as in a DM: New chat stops it as Slack's Stop
does, and member removal and Agent deletion let it end as they do in a
DM.

An Agent's deletion treats a web chat's thread as it treats a Slack DM
thread. The thread holds the Agent while the configuration it froze has
been idle for under 30 days, in every generation, live or retired, and the
deletion is refused until then. Nothing is stopped and no web chat is
ended to let a deletion through. Admin's refusal, the Agent reads, and the
management delete name such a thread as a web chat, with no conversation
id, no thread key, and no link.

- **At admission.** Every admission into a web conversation reads its
  channel id in the web conversation store and checks, in its own
  transaction, that the generation is live:
  - a send
  - a press
  - a modal submit
  - a setup wake
  - a follow-up turn
- **Before dispatch.** For a `web` turn, the executor reruns a cheap
  authorization before it dispatches, repairs, or reattaches a turn, and
  before any of the turn's text leaves for classification. It reads the
  turn's channel id in the web conversation store, and checks the live
  generation and the whole chat rule (rule 2): the member facts Slack
  admission checks, edit access, and DM access. Sends and every other
  admission use the same rule. The store then checks, with the generation,
  that the authority the rule read is unchanged; when it changed, the turn
  is asked again. The turn must also be the conversation's person's own.
  Today the direct-turn preflight trusts admission
  (`src/slack/installation-execution.ts:217`). A `web` turn does not. A web
  run's presentation is repaired only after the same check passes; a refused
  one records a repair attempt, so it is asked again only after the repair's
  backoff.
- **As the dispatch is sent.** The preflight keeps the authority its rule
  read. Every submission of the turn to Flue goes through one function,
  which asks the store, immediately before it sends, that the generation is
  live and reads that same authority: the first dispatch, a retry with a
  saved envelope, and the keyed send that follows when Flue reports the
  instance exists and the envelope is reconciled. When it does not, nothing
  is sent: the turn waits with no attempt spent, and its next attempt decides
  the rule again. The state store wakes no Agent object and shows no status
  for a web turn at hand-off, so neither precedes the rule. One await is
  left between this check and Flue accepting the dispatch; a change that
  lands inside it is treated as a step already under way.
- **On write.** Late writes from a stopping turn hit the tombstone and get
  `channel_not_found`. A late copy for the thread record is refused the
  same way.
- **Deletion.** The conversation is deleted in the transaction that
  retires it. Nothing waits for the retired generation's work to settle,
  so no deadline is needed. A stopped or late turn's writes to the
  conversation hit the tombstone.

- **At apply.** An approval applies inside the turn, after dispatch
  (`src/slack/run-turn.ts:1989-2031`), when the proposal is claimed
  (`src/management/service.ts:4243`). For a proposal made in a web
  conversation, the claim reads the channel id from the proposal's own
  stored scope and checks in the same transaction that the generation is
  still live. A claim that names any other conversation is refused. The
  management store shares the state database, so this is one transaction.

So an approval pressed after New chat commits is refused. One claimed
before it finishes applying, as an approval in a Slack thread the person
has moved on from does.

## Retention

A web chat is a DM, so it keeps what a DM keeps. It adds one thing a DM
keeps in Slack: the conversation the panel shows.

**The conversation** is the `web_chat_*` rows: messages, the open modal,
the status line, modal triggers, and files. The generation's own row stays
with no content: it says whose generation it was.
It is deleted when the person presses New chat, when their membership is
removed, and when the Agent is deleted, in the transaction that retires the
generation and tombstones its channel id. A turn still running at New chat
is stopped first. A write it makes afterwards hits the tombstone and is
refused, so the conversation cannot come back. Tombstones are kept. Each is
a channel id and a time, with no text. On Node the files tables are made
when the web chat store first opens, and the config and identity stores
retire conversations on the same database without opening it. So
retirement deletes from the two files tables in a step of its own: a
database that has neither has no file, and still retires the conversation
and clears its first answers.

Three stores consult the tombstone, each in the transaction of its own
write: the web conversation store (every read and write of `web_chat_*`),
the thread record (`config_slack_public_context`), and the claim of a
proposal made in the conversation. No other store does.

**Everything else is kept as for a DM**, by the retention its store already
has. A new generation is a new thread, so the Agent does not see an earlier
one's history in its context. What it saved to memory stays, as in a DM.

| Copy | Kept |
| --- | --- |
| Thread record and routes (`config_slack_public_context`, `src/slack/public-context.ts:121`) | As for a DM thread: at most 200 messages, which go after 30 idle days, and the thread's route. The person's message enters the record only with its accepted admission. |
| Flue binding (`slack_agent_bindings`) | 30 idle days, as for a DM. |
| Agent transcript (the thread's Flue instance) | As for a DM: until the installation's data is erased or Chickpea is uninstalled. |
| Turn jobs, staged input, runner jobs and stops, presentation snapshots, run receipts | By their existing sweeps, as for a DM. |
| UI surfaces, Agent snapshots, browser actions, sign-in continuations, receipts owed | As for a DM, and the tombstone does not fence them: a running turn that finishes after New chat can still write a surface or a browser action record for the retired id. Such a record follows DM retention and holds no panel content, because the panel reads only `web_chat_*`. Its controls resolve against the live generation, so none acts on a retired one. |
| Run bodies | Work ledger, 30 days by default (`src/work/retention.ts:1`). |
| Browser screenshots and recording handles, generated images kept for `recover_image`, sandbox session counts | As for a DM. The files a reply shares are part of the conversation, above. |
| Usage and run history | As for a DM. Run history quotes a web chat run only to its own person while they pass the chat rule, from any generation, as a DM's earlier threads are quoted. |
| Schedule provenance and drafts, management proposals and requests | Kept with the schedule, or as the Agent's change history. The typed request kept with a schedule is quoted in no readback: not in Slack, and not in Admin's schedule history, which shows none of a DM schedule's request either (`src/routines/provenance.ts`). The claim fence refuses an open proposal from a retired conversation. |
| Help-improve copies (`src/review/capture.ts:83`) | Captured as a DM is when the workspace has the setting on. Their retention is the setting's. |

The purge registry (`src/state/conversation-purge.ts`) is not used by web
chat.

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
  times, retired time, and the Agent's configuration revision a read last
  saw with the conversation revision at which it changed. There is a
  unique live row per (workspace, membership, Agent). The channel id is
  unique across generations, and it is how every other record finds its
  conversation.
- `web_chat_messages`: conversation, `ts`, revision, author, ephemeral
  recipient, sender name and avatar, `text`, `blocks`, stream chunks,
  reactions, file references, the client message id (unique per
  conversation), and times.
- `web_chat_files`: conversation, file id, name, type, size, the `ts` of
  the message that shares it, and a time. `web_chat_file_chunks` holds its
  bytes in order, as base64 text in chunks of at most 512 KiB, because a
  state store binds text and numbers. A message's `files_json` names the
  files it shares, with no bytes. Staging a file bumps no revision: nothing
  a reader sees changes until its message is posted. A partial index on
  `created_at` covers the files no message shares yet, for the sweep, and
  an index on conversation and size answers a stage's two sums.
- `web_chat_triggers`: the modal triggers issued and not yet spent, each
  with its expiry.
- `web_chat_tombstones`: retired channel ids, kept.
- `web_chat_answers`: the first answer a press, Stop, or New chat got, by
  person, Agent, and Idempotency-Key, with the action, a digest of the
  request the key was first used for, keyed by the installation's secret,
  the request that holds the key
  while it is served and when it took the key over, and the id of the turn
  a Stop stopped. Each answer is a handle and a revision, with no text. A
  row is read for a day at most, from the key's first reservation. Rows past
  their day are deleted by the next press, Stop, or New chat in the
  installation, and an Agent's deletion or a member's removal deletes
  theirs.

Every write bumps the conversation's revision. The store itself enforces
the build's level: below the level a web turn needs it starts no
generation, admits nothing, and claims no web proposal. New store methods ship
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
the proposal. A runner below the level refuses a web turn's hand-off before
it imports the turn's presentation or arms any work. A stop owed to a web
turn the build never submitted goes to no runner and no Flue object; the
notice stays owed until the turn ends. A prepared envelope with no receipt
is such a turn: the envelope is saved before the dispatch, and this build
sends none. A web run that Flue accepted (a receipt or a settlement), or
one whose submission is in doubt (an envelope on a turn that needs
recovery), is still stopped, because a stop only ever ends work.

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
admitted and nothing is applied. A store from before files answers a request
to keep one as it answers any request it does not know, with a refusal, so
the tool reports that the file was not attached and no reply names it. The proposal claim checks the
conversation's live generation in the same transaction, as "Fencing a
retired or unauthorized conversation" requires. Step 3 adds both methods
before the change that raises the build's level to 1.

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
raised. The level is raised by its own change, with the end-to-end tests
and the docs.

## The read route and the display model

`GET .../chat?since=<revision>` returns what changed since that revision,
plus the generation and the new revision. The first read returns the
latest page, with a cursor for older pages. When more than a page changed
since the revision, the read returns the latest page as a first read
does, the keys of what was deleted, and `resync: true`. A resync names
1,000 deleted messages at most; the panel replaces what it holds with the
page, so a key past the 1,000 is dropped with the rest.

The route projects stored payloads into a display model. The browser never
receives `action_id`, `block_id`, `value`, `private_metadata`, or any
Slack, surface, or proposal id.

- **Handles, keys, and tokens.** The handle of a generation is a keyed
  digest of its channel id under the installation's secret
  (`CHICKPEA_AUTH_SECRET`). A message key, a page cursor, and a control
  token are sealed under a key derived from that secret and the channel
  id. Neither leaves the server. One issued in another conversation, to
  another person, or for another Agent does not open, and a channel id
  that got out makes none. A web conversation id in a message's text or
  in the status line is sent to the browser as "this chat".
- **Controls** carry opaque tokens.
- **Pickers.** A select, user picker, or Channel picker gets its options
  from the server, limited to what the person may choose. A submitted
  choice must be one the server issued. A press reads the options again
  from Slack and the stores, with nothing reused: when they differ from
  what the card was drawn with, the press is stale and the card counts as
  changed, so the next read gives it again with the options of that
  moment. The current Slack path checks only an id's shape
  (`src/slack/ui/render-form.ts:353`, `:376`), and that is not enough
  without Slack's own picker.
- **Dates and times.** A date field sends `YYYY-MM-DD`, a time field
  `HH:MM`, and a date and time field `YYYY-MM-DDTHH:MM`, as the browser's
  inputs give them. The server reads a date and time in the timezone of
  the person's Slack profile, or UTC when the profile has none, and hands
  the form reader epoch seconds, as Slack's picker does.
- **The open modal** is `modal` in every read, or `null`: its title, its
  submit and close labels, and its blocks, projected by the same allowlist
  as a message's. It carries a key, the revision it was last drawn at, and
  the token of its submit control. Each input's control token is its field
  token. A view drawn again has a new revision, and a modal opened again
  has a new key and a new revision. The view's `callback_id`,
  `private_metadata` and id stay on the server.
- **Modal field errors** are keyed by opaque field tokens, not by block id.
- **Mentions** resolve to names on the server, with the viewer's own
  Channel visibility. Names are kept in memory for a minute and asked of
  Slack again after it, and so is a name Slack could not give. One
  response asks Slack for 50 names at most, and for the workspace's
  groups in one listing. An id the viewer may not see, or one past the
  50, renders as `@someone` or `#private-channel`.
- **Deletions.** A change set reports deleted messages as well as changed
  ones.
- **Files.** A message lists the files it shares: name, type, size, and a
  download token. The token is the file's id sealed like a control token,
  so it opens only in the generation it was issued in, which is the
  viewer's own. An image of type PNG, JPEG, GIF, or WebP is marked for an
  inline preview. Nothing else is, SVG included.

`GET .../chat/files/<token>` serves one file. It is decided by the whole
chat policy, like every chat route, and audited. It then opens the token
against the viewer's live generation and asks the store for the file, which
answers only for a file that a message the viewer sees shares. A token from
another person, another conversation, or a retired generation, a forged
token, and the file's own id all answer 404. Every response carries
`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`,
`Content-Security-Policy: sandbox`, and `Cache-Control: private, no-store`.
The `Content-Type` is the image's own for the four inline types and
`application/octet-stream` for everything else, so nothing renders as a
document at Admin's origin. The download's name is the name the chip
shows: the name as written, as Slack shows a file's, with the
conversation's id taken out. The stored chunks are decoded into one buffer
of the file's recorded size, and chunks that are not that size answer 404.

The panel's preview is an `<img>` that loads from this route and no other,
and the smallest design that bounds it was chosen over a thumbnail
rendition, which would need an image decoder in the Worker:

- The image is drawn with no address. It takes its link's address once it
  is within 200 px of the view, so opening a long chat reads only what is
  on screen.
- At most two previews load at a time in a page, so one viewer has at most
  two file reads in flight.
- A redraw of the message, for a reaction or an edit, keeps the image node
  it already has. A preview is read once for a page however often its
  message is redrawn, and `no-store` stays, so no file bytes rest in the
  browser's cache after New chat.
- Closing the panel, New chat, and another Agent empty the transcript and
  give up its previews (`ChickpeaSlackRender.forget`): each is unwatched
  and taken from the queue, and a load under way is stopped. A redraw
  that drops a preview and a deleted message do the same for theirs. A
  load that finishes after Close therefore starts no other, and a
  reopened panel watches only the previews it drew.
- Each request is audited as before. With the above that is one record for
  each download and one for each preview a person scrolls into view, per
  page load, and none for a redraw.

Accepted for step 5a:

- **Slack-side revocation.** A download reuses Slack's record of the person
  and of the Agent's Channels for up to 30 seconds, exactly as the read
  that shows the transcript does (below). A person Slack deactivated, or
  who lost a qualifying Channel, can for those seconds download a file of a
  conversation whose text the same reuse still shows them. Membership,
  edit access, the Agent, and the live generation are read on every
  download. Asking Slack afresh for each file would call Slack once for
  every preview on a page.
- **Decoded size.** The 8 MB limit bounds a preview's bytes, not its
  pixels. The browser decodes it, off the server.
- **`HEAD`.** A `HEAD` is decided, audited, and read as its `GET`. The
  panel sends none.
- **A receipt the tool rejects.** When staging keeps a file and then
  cannot write its receipt, the file waits for the sweep, as a failed
  turn's does.

The browser polls about once a second while a turn runs. While the panel
is visible and idle it rereads every 15 seconds and on focus. Repaired
replies and work started from another tab therefore appear without a
send. A chat request is audited once the chat rule has decided it: a
refusal by the rule writes `authorization:denied`, on a poll too, and any
other request writes its success rows, except the poll: a permitted read
that names the live generation by its handle, which only an earlier read
gives, and a revision the conversation has reached, and that got what
changed since. Revision 0 counts only while the conversation is still at
it, when it holds nothing. Every other read writes them: a page of
history, revision 0 of a conversation that holds anything, a revision
with no handle, and a revision the conversation has not reached. A
request for a chat route by `HEAD` is
decided and audited as its `GET`, and under an Agent's chat path no
method tells an Agent that is missing from one the person may not see. A
read
reuses Slack's record of the person and of the Agent's Channels for up to
30 seconds, so the poll does not call Slack once a second. Membership,
edit access, and the Agent are read from the stores on every request, and
every send, press, Stop, and New chat asks Slack again, for the chat rule
and for a picker's options.

A press, Stop, or New chat is taken once per Idempotency-Key. The key is
reserved for the request, by its route, handle, and payload, before
anything is done. A repeat of the same request waits for the first answer
and gets it; the key with any other request, on any of the three routes,
is refused. Only the request that holds a reservation gives the key back
or keeps an answer under it: one whose reservation ran out after a minute
and was taken over by a repeat does neither. A press keeps its
answer only when the click handler admitted it, so a refused press is
decided again when it is retried. A Stop that names a generation that is
not live is refused before anything is bound, and keeps nothing under its
key. The state store binds a Stop's reservation to the turn it stopped,
in the transaction that stops it, and under a key already bound it stops
nothing: a repeat never reaches a later turn. The route gives the stop no
time. A takeover of the key renews the minute it is held for, never the
day it is kept. Its
answer is the handle and revision it read before stopping, so nothing read
afterwards can lose it. Admin has no streaming responses today, and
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
  placeholder. An Agent in a Channel on a gateway installation carries the
  avatar URL the gateway publishes for Slack. The panel shows that Agent's
  avatar from Admin's own avatar route, which serves the same revision.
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
  - The transcript is drawn like Slack. A reply's files sit under it as
    Slack's file chips: the name, the size, and a download, with a preview
    for an image.
  - The composer lets a person attach a file and shows Stop while a turn runs.
  - One line reads: "Only you can see this chat in Admin. It isn't posted
    to Slack."
- **After a turn that changed the Agent.** The page rereads the Agent, and
  the tray moves to the changed tab. An unsaved draft is never overwritten.
- **Nothing internal.** The panel shows no internal ids, receipts, traces,
  or run records (`AGENTS.md`, "Product UI requires product intent"). One
  address is the exception, and it is not shown: a file's link and its
  preview load from `/admin/api/agents/<agent id>/chat/files/<token>`. The
  route keeps the Agent id because the chat policy is decided for that
  Agent before any token is opened, and the id is already the page's own
  address. The panel test strips only those `href` and `src` values and
  finds the id nowhere else.

## Docs this changes

These documents name web chat conversations, what is kept, and for how
long:

- `README.md`: the "Reads Slack" row, the FAQ line on the conversation
  archive, and "Good to Know"
- `docs/shared-gateway-data-handling.md`
- `docs/runbooks/slack-reading.md`
- `TELEMETRY.md`

## Files from the person

T4 data handling with T3 storage and authorization checks. A person picks
one file per send in the composer. The browser sends bounded bytes to an
authenticated chat route scoped to the current generation. Use the existing
file staging transaction, type sniffing, charges, expiry and retirement.
Return only a sealed generation-bound upload reference. Bind the send key
to the text and file identity, and link the staged file to the person's
message in the admission transaction. Refuse a missing, expired, already
shared or foreign file. A retry of an accepted send reuses that message.
Clear the selection on close or generation change.

Only the store-issued reference enters DM admission. Resolve it from the
live conversation's shared files through a local attachment client, with
the same analysis limits, normalization and untrusted-content handling as
Slack. Never fall back to Slack or its gateway. The panel uses existing
download tokens and safe previews. The visible copy retires with the chat.
As in DMs, model input and working records may include derived content.
Test byte limits, retries, retirement, wrong viewers, reads by the Agent,
and absence of Slack file traffic.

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
     key families. Web chat no longer uses it (see "Retention").
   - The spike repeated in gateway mode and on workerd, with the Flue agent
     running and the guard failing closed.
3. **The web conversation core (T3).**
   - The store, and the deny-by-default web conversation client bound at
     the resolvers.
   - The kind switches: routing, hydration and current reads, schedules,
     links and run history, receipts and the outbox, and validators.
   - The routes with the chat policy, the send transaction, generations,
     fencing, and deletion of the conversation.
   - Web-only store methods for web admission and for the apply of a web
     approval. An older store rejects them as unknown. The proposal claim
     checks the generation in the same transaction.
   - The build's web conversation level raised to 1, in its own change
     after the methods and fences, with the end-to-end tests and the docs.
   - Every web turn row is written with a thread key.
   - The docs.

   Proven headless in `tests/web-chat-end-to-end*.test.ts`, on a direct
   Node installation with the offline harness's fake Slack and a stand-in
   model that calls the Agent's tools (a gateway installation through
   admission, in `tests/web-chat-routes-admission.test.ts`):
   - a turn, a Slack DM turn beside it, and a self-edit
   - a question pressed, a card updated, Stop, and a failed turn
   - a proposal approval, pressed and typed, and a refused presser
   - a retried send, and a retry with changed text
   - New chat during a turn, and an approval after New chat
   - member removal during a queued turn
   - a refused machine principal, and a person who may edit but not DM
   - a schedule that posts in the person's Slack DM
   - a turn whose tool tries a Slack write or file upload, refused with no
     request sent
4. **The Admin panel and the Slack renderer (T2).** Golden fixtures, the
   XSS corpus, and the streaming tests.
5. **Files and modals.** The web file transport, `web_chat_files`, and the
   download route (T3: stored bytes and a route at an auth boundary). Modal
   forms and the key card.

   Modals and the key card are T3, because a key is typed through a new
   path. Proven headless in `tests/web-chat-routes-modals.test.ts`,
   `tests/web-chat-end-to-end-modals.test.ts` and
   `tests/web-chat-end-to-end-key-races.test.ts`, with a gateway
   installation's modal in `tests/web-chat-routes-admission.test.ts`:
   - an Agent's form opens a modal, field errors keep it open, and the
     submitted form continues the turn
   - a question's "Something else…", a dismiss, and a modal opened again
   - a view updated and pushed, by a handler's answer and through the
     client
   - a dismiss with and without `notify_on_close`
   - a stale revision, a forged token, another person's modal, a retired
     generation, and a token principal, each refused
   - a picker in a modal read again at the submit
   - the key card saves a key, and no stored row, response, log line or
     Slack request holds it
   - a submit paused at its claim loses to a dismiss, a redraw, another
     modal, New chat and another submit, and its handler hears nothing
   - a key submit paused before its handler, or during its check, sends
     and saves nothing once New chat or the chat rule ends it
   - a service that echoes a short key in its 403 challenge, for a new
     connection and for a replacement
   - a service that sends a numeric key back as its 429's `Retry-After`
   - a key whose check is redirected, or in flight, when New chat or the
     chat rule ends it

   `tests/typed-key-boundaries.test.ts` refuses the submit at each point
   the conversation is asked, for an API key, a held key, a replacement,
   an MCP key and an MCP replacement, and finds the connection, its
   account name, tool list and key as they were. `tests/reflected-credential.test.ts` and
   `tests/mcp-listing-record.test.ts` cover the encodings an MCP server
   can send a key back in, at setup and at a later listing.
   - a card that is closed, answered or gone, refused in the chat's words
6. **Live check on a QA lane.** The definition of done:
   - A person who may DM and edit an Agent opens it in Admin, presses Chat,
     and asks a question. The answer appears as Slack would show it.
   - Asked to change itself, the Agent changes, and the page shows it, with
     Undo.
   - Asked to change itself and to post to a Channel on a schedule, it
     proposes. Approving applies both. Asked only for a Channel schedule, it
     proposes that schedule alone, as it does in a Slack DM.
   - A reload keeps the thread, and New chat clears it.
   - A person who may edit the Agent but may not DM it sees no Chat
     button, and the routes refuse them.

## Channel schedules from private conversations

T4 privacy work with a T3 authority boundary. A new schedule for a named
Channel from a one-to-one Slack DM or web chat uses the existing
`propose_workspace_changes` path with one `save_routine`. The proposal
shows the destination and work before approval. Apply checks the requester,
conversation, acting Agent and Channel authority as for a compound proposal.
The direct scheduling tool retains its current-conversation checks, including
the owner check on a web edit. No destination override enters its ledger.
A schedule for "here" keeps its existing behavior.

Keep the typed request for run authority. Mark requests safe to quote only when typed
in the destination Channel, using the trusted origin independently of the
destination. Both Slack detail and Admin revision history must withhold the
words and their hash. Older records lack a reliable origin, so treat
ambiguous requests as private. Test typed approval, button approval,
ordinary Channel requests, unauthorized destinations and old records.
