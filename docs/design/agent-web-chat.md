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
(Claude Fable, GPT, Gemini) changed the first draft's mechanism. The first
draft routed Slack requests by their channel argument and listed
exceptions. This revision carries a typed conversation kind and refuses
web ids at the wire.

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

A turn carries a typed conversation kind: `im`, `mpim`, `channel`, or
`web`. It comes from admission and is stored with the turn job, and the
runtime plan carries it. Code that behaves differently for web chat
switches on the kind exhaustively, so the compiler finds every place a new
kind matters. Code never infers web chat from a channel id prefix.

A web conversation still has Slack-shaped coordinates, so the unchanged
DM path can carry it:

- **Channel id.** `Dweb_` plus 16 lowercase base32 characters, fresh for
  every conversation. Slack ids are uppercase, so one can never collide
  with a Slack id. The leading `D` keeps existing DM-by-prefix code on its
  DM branch.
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
`src/channels/slack.ts`. Each takes the conversation it serves.

For a `web` conversation each returns a context whose `client` and
transport are the web conversation client. That client is bound to that
one conversation and that one person, and it writes through the
installation's own store.

The Agent's own tools resolve their clients the same way
(`src/slack/reading/tools.ts:136`), with the conversation from their
runtime plan. So the browser hand-off post, `update_card`'s redraw, and
reads of the current conversation reach the web client.

The web conversation client answers like Slack for its own conversation:

- `chat.postMessage`, `chat.update`, `chat.delete`, `chat.postEphemeral`,
  `chat.startStream`, `chat.appendStream`, `chat.stopStream`
- `assistant.threads.setStatus`, `assistant.threads.setTitle`,
  `agents.sessions.setStatus`
- `reactions.add`, `reactions.remove`, `reactions.get`
- `conversations.replies`, `conversations.history`, `conversations.info`,
  `conversations.members`
- `views.open` and `views.update` with a web trigger or view id

It refuses every other method that names a web id with `channel_not_found`.
That includes another person's conversation, and any web conversation other
than its own. Every call that names no web id passes through to the real
client, such as `users.info` for the person.

### The guard at the wire

Every Slack request leaves Chickpea through one of these paths:

- `WebClient.apiCall`, from `createSlackWebClient`. Routine delivery's own
  client (`src/routines/delivery.ts:796`) moves onto this factory.
- `GatewayDeploymentClient.call`, which the gateway web client and the
  gateway transport (`src/slack/transport/gateway.ts`) both use.
- The raw-fetch helpers that take conversation ids:
  - `src/slack/credentials.ts`
  - `src/slack/attachment-client.ts`
  - `src/slack/agent-apps/slack-api.ts`

Each runs one stateless check before any I/O. A request that carries a web
id anywhere in its arguments is refused, and nothing is sent. The check
needs no store, so it holds on Cloudflare and Node, in every isolate. It
also holds during a deploy, when an older object has no web client.

A missed seam therefore fails closed. The Agent sees `channel_not_found`,
and no conversation text leaves the deployment. A test fails when code
outside these paths constructs a `WebClient` or writes a `slack.com/api`
URL. The auth flows that never carry a conversation id are on its
allowlist by name.

### Places that switch on the kind

- **Routing.** Admission passes the conversation's Agent as a trusted
  target. For `web`, `resolveAgentRoute` returns that Agent alone, and
  mention-based selection, co-addressing, and hand-off do not run
  (`src/slack/agent-routing.ts:382-493`). Teammate asks are skipped
  (`processSlackAgentAsks`, `src/channels/slack.ts:2070`). The DM access
  evaluation still runs at admission.
- **Hydration.** Turn context for `web` reads the conversation from the web
  store directly. It never goes through Slack's read gate or the shared
  app's record-only path (`src/slack/web-client-context.ts:118-204`), and it
  never spends the workspace's Slack read budget. The usual context bounds
  and watermark still apply.
- **Schedules.** When a schedule is created from a `web` turn with "deliver
  here", the destination is resolved at creation in
  `routineMutationChannelId`. The schedule opens the person's real DM with
  the Agent and starts a real thread through `startInitiatorScheduleThread`.
  No web destination is ever stored, so routine runtime, recovery, and
  validation need no branch. A schedule that posts to a Channel is
  unchanged.
- **Files.** For `web`, artifact staging uses a web file transport in place
  of `stagePrivate`'s Slack upload (`src/slack/artifact-staging.ts:89`).
  The bytes go to Chickpea's state storage, owned by the conversation and
  capped in size. The reply carries a file reference that the panel turns
  into a download.
- **Links.** Run history and usage show "Web chat" and link to the Agent's
  page with the chat open. They make no `chat.getPermalink` call and build
  no `slack.com/archives` link (`src/admin/usage-api.ts:223`,
  `src/management/mcp-v5/run-history.ts:913`).
- **Receipts and Agent apps.** Receipts that a DM turn would post in its
  thread go into the web conversation. Receipts that a DM turn would send
  to the person's DM are unchanged (`src/management/receipts.ts:735`,
  `:853`). An Agent app's place check skips `conversations.open` for `web`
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

- **Send.** The browser sends a client message id with each send. In one
  store transaction, the server:
  1. checks the live conversation generation;
  2. mints the `ts`;
  3. stores the person's message;
  4. admits the turn with the client message id as its event id.

  A retried send finds its earlier admission and returns it. A refusal
  stores nothing. Admission rechecks the membership and the DM access
  evaluation inside that transaction, so a send cannot outlive an access
  change made between the route's check and the commit. The extraction of
  the admission core from `processSlackEvent` is its own commit, with no
  behavior change for Slack.
- **Stop.** The same stop path as Slack's Stop button.
- **New chat.** In one transaction, the server:
  1. retires the generation;
  2. tombstones its channel id;
  3. issues a new conversation with a fresh channel id.

  Late writes from a stopping turn hit the tombstone and get
  `channel_not_found`. The purge of the retired conversation runs after its
  turns settle. Every request names its generation, so a stale tab cannot
  stop or clear the new conversation.

## Retention: every copy of the text

New chat, member removal, and Agent deletion purge the conversation's
generations. Each copy is handled like this:

| Copy | Store | On purge |
| --- | --- | --- |
| Messages, modals, files | `web_chat_*` tables | Deleted. |
| Thread record and routes | `config_slack_public_context`, thread routes (`src/slack/public-context.ts:121`) | Rows for the channel deleted. |
| UI surfaces | `ui_surfaces` | Rows for the channel deleted. |
| Turn jobs and staged input | `turn_jobs`, `slack_turn_inputs`, runner jobs | Rows for the thread key deleted once settled. |
| Agent transcript | The thread's Flue instance | Erased with the host erase that practice runs use (`src/state/test-run-instance.ts:170`). On Node, its rows in Flue's database. Step 3 proves both. |
| Run bodies | Work ledger | Kept for run retention (30 days by default, `src/work/retention.ts:1`), as for a DM. The docs say so. |
| Usage and run history | `usage_operations`, run history | No conversation text. They are kept as for a DM. |
| Help-improve copies | Hosted run review (`src/review/capture.ts:83`) | Captured exactly as a DM is, when the workspace has the setting on. Their retention is the setting's. The docs and the panel's privacy line say so. |

The panel's line reads: "Only you can see this chat. It isn't in Slack."
It does not promise that nothing is kept beyond the chat.

## Storage

These tables live in the installation's state store and are built in
`buildTagStateStores` with `CREATE TABLE IF NOT EXISTS`. Node gets the same
SQLite store.

- `web_chat_conversations`: id, generation, workspace, Agent, membership,
  Slack user, channel id, root `ts`, revision, open modal, status line,
  times, retired time. There is a unique live row per (workspace,
  membership, Agent).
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
Worker admitted. The chat routes therefore stay off until the executing
objects report support for the `web` kind. Admission also refuses a web
turn on an object that does not report it. The wire guard means even a
missed case fails closed.

## The read route and the display model

`GET .../chat?since=<revision>` returns what changed since that revision,
plus the generation and the new revision. The first read returns the
latest page, with a cursor for older pages.

The route projects stored payloads into a display model. The browser never
receives `action_id`, `block_id`, `value`, `private_metadata`, or any
Slack, surface, or proposal id. Controls carry opaque tokens. Mentions
resolve to names on the server, with the viewer's own channel visibility,
and are cached on the message. An id the viewer may not see renders as
`@someone` or `#private-channel`.

The browser polls about once a second while a turn runs. Otherwise it
rereads when the panel regains focus. The poll is exempt from the
per-request success audit row. Admin has no streaming responses today, and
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
  - One line says the chat is private and isn't in Slack.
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
   - The typed conversation kind, carried through admission, turn jobs,
     and the runtime plan.
   - The wire guard and its inventory test.
   - Routine delivery's client moved onto the factory.
   - The admission core extracted from `processSlackEvent`, with no change
     for Slack.
   - The capability report.
   - The spike repeated in gateway mode and on workerd, with the Flue agent
     running and the guard failing closed.
3. **The web conversation core (T3).**
   - The store and the web conversation client at the resolvers.
   - The kind switches: routing, hydration, schedules, links, receipts,
     and validators.
   - The routes with the chat policy, generations, and purge.
   - The docs.

   Proven headless through the offline harness on direct and gateway
   installations: a turn, a self-edit, a proposal approval, a refused
   presser, a retried send, New chat during a turn, and a refused machine
   principal.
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
