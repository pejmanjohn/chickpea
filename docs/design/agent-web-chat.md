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
that T4 requires before code.

## The rules

1. **A web chat is a Slack DM with the Agent, drawn in the browser.** Any
   difference from a DM is a defect unless this note lists it.
2. **Who may chat.** A person may chat with an Agent in Admin when they may
   DM it in Slack, by the same evaluation (`resolvePrivateAgentAccess`,
   `src/slack/agent-access.ts:76`). They must be a full member with a linked
   Slack user. The check runs on every send and every press, not only when
   the panel opens.
3. **As whom.** A turn runs as the signed-in person's Slack user. It uses
   their membership, their personal connection accounts, and their Slack
   read access. It never runs as the Agent's creator, and the Admin role
   grants nothing extra.
4. **Same powers.** Write tools, memory, management tools (self-edit,
   schedules, Channel grants, connections by link), approvals, and usage
   accounting are those of a DM. Practice runs cannot serve this. They
   omit the management prompt parts and tell the Agent it can act "once
   they ask you in Slack" (`src/agents/test-turn.ts:117`, `:134`). Node also
   has no practice store (`src/config/state-backend.ts:305`).
5. **One conversation per person per Agent.** It is kept until the person
   presses **New chat**, which deletes it and starts another. There is no
   list, no title, no sharing, and no copy in Slack.
6. **Looks like Slack.** The panel draws what the turn would have sent to
   Slack: Block Kit, mrkdwn, streamed markdown, the working status, and the
   footer. The web chat is a preview of the DM, not a restyled summary.

## Deliberate differences from a DM

| In a Slack DM | In web chat | Why |
| --- | --- | --- |
| The thread lives in Slack. Chickpea's thread record keeps at most 200 messages and goes after 30 idle days (`src/config/store.ts:198`). | Chickpea keeps the conversation until New chat, member removal, or Agent deletion. | The maintainer's call. A demo is prepared ahead and must survive a reload. No Slack copy exists to fall back on. |
| A schedule that delivers "here" posts in the DM thread. | It posts in the person's Slack DM with the Agent. | A schedule runs when no browser is open. Slack is where deliveries land. |
| Mentioning another Agent hands the thread over in the open. | Not available. The Agent names who to ask. | A web conversation has one Agent and no audience. |
| The Stop button in Slack's Agent view. | A Stop button under the composer while a turn runs. It calls the same stop path. | Same control, drawn in the browser. |

## Transport

The turn path stays the Slack DM path. A web conversation is a DM channel
that only Chickpea knows. Every Slack Web API request that names that
channel is answered by Chickpea's web conversation store instead of Slack.

The spike behind this note ran a synthetic web DM through
`processDirectSlackEvent`, canonical admission, `executeTurnJob`, and
`runTurn` to a delivered reply. No validator needed changing. A press on an
approval card went through the unchanged `handleSlackUiAction` and
`authorizeUiResponse`. A refused presser got the usual ephemeral, and the
person's press applied the proposal. A direct instructions edit and an
approved proposal both applied.

### Identity of a web conversation

- **Channel id.** `Dweb_` plus 16 lowercase base32 characters. Slack ids are
  uppercase, so one can never collide with a Slack id. The leading `D` keeps
  every DM-by-prefix inference correct, such as `src/config/resolver.ts:44`
  and `src/slack/ui/host-surfaces.ts:276`. The id also passes the runtime
  plan's channel pattern (`src/agents/runtime-plan.ts:2452`).
- **One thread.** The first message is the thread root. Every later message
  is a reply in that thread, so the Agent keeps one transcript and thread
  continuity for the whole conversation.
- **Timestamps.** The store issues Slack-shaped `ts` values (epoch seconds,
  a dot, six digits) that strictly increase within a conversation.
- **Requester.** The person's real Slack user id. `users.info` and other
  calls about people still go to Slack.

### Routing at the Slack choke points

A Slack request leaves Chickpea through a small number of places:

- `createSlackWebClient` (`src/slack/web-client.ts:17`)
- the gateway client (`src/slack/gateway/web-client.ts`)
- routine delivery's own client (`src/routines/delivery.ts:796`)
- raw-fetch helpers in `src/slack/credentials.ts` and
  `src/slack/attachment-client.ts`

Each choke point asks one function whether the request names a web
conversation in `channel` or `channel_id`. If it does, the web conversation
store answers. If it does not, the request goes to Slack unchanged.

This covers the Agent's own tools as well as the host. The spike showed
that the Agent's tools build their own clients
(`src/slack/reading/tools.ts:136`) and that swapping clients per call site
misses cases. Examples are `update_card`'s redraw
(`src/slack/ui/agent-card-redraw.ts:31`), the browser hand-off post, and
`conversations.info` on the current conversation.

The store answers like Slack for these methods:

- `chat.postMessage`, `chat.update`, `chat.delete`, `chat.postEphemeral`
- `chat.startStream`, `chat.appendStream`, `chat.stopStream`
- `assistant.threads.setStatus`, `assistant.threads.setTitle`,
  `agents.sessions.setStatus`
- `reactions.add`, `reactions.remove`, `reactions.get`
- `conversations.replies`, `conversations.history`, `conversations.info`
  (`is_im: true`, the person as `user`), and `conversations.members`
- `views.open`, `views.update` for the person
- `files.completeUploadExternal`

Any other method that names a web conversation fails with Slack's
`channel_not_found`. No such request reaches Slack.

A test fails when code outside the choke points constructs a `WebClient`
or writes a `slack.com/api` URL. The rule is enforced in structure, not by
review.

### Entry points

All entry points are Admin JSON routes under
`/admin/api/agents/:agentId/chat`, behind the Admin gate and mutation
provenance checks (`src/auth/request-provenance.ts:20`).

- **Send** (`POST .../chat/messages`).
  1. Resolve the person: membership and linked Slack user.
  2. Run the DM access evaluation.
  3. Create the conversation if none exists, and pin the Agent with a
     thread route on its root, as the spike did.
  4. Store the person's message with a new `ts`.
  5. Admit a Slack `message` event for that channel and thread through the
     same admission core a Slack event takes. That core is extracted from
     `processSlackEvent` so both callers share it.
- **Read** (`GET .../chat`). Returns the conversation for rendering:
  messages, stream chunks, status, the open modal, a names map, and whether
  a turn is running. The browser polls about once a second while a turn
  runs and stops when it settles. Admin has no streaming responses today,
  and it serves Admin requests one at a time behind one state store
  (`assets/admin-ui/admin.js:18053`), so a held connection could stall
  other Admin calls.
- **Press** (`POST .../chat/press`). Names a message `ts` and an element
  path, plus input values. The server finds the element in the stored
  blocks and builds the `block_actions` body Slack would have sent. It
  hands that to the same UI action handler with the real presser's id. No
  `action_id` or `value` reaches the browser, so none can be forged.
  Modal submits do the same with `view_submission`.
- **Stop** (`POST .../chat/stop`). The same stop path as Slack's Stop
  button.
- **New chat** (`POST .../chat/new`). Stops a running turn, deletes the
  conversation, and returns an empty one.

### Places that must branch on web

The spike's sweep found these:

- **Links.** Run history and usage build `slack.com/archives/<channel>`
  links (`src/management/mcp-v5/run-history.ts:913`,
  `src/admin/usage-api.ts:224`, `:317`). For a web conversation they link
  to the Agent's page in Admin with the chat open.
- **Schedules.** Routine delivery opens the real DM for a `direct_thread`
  destination (`src/routines/delivery.ts:670`). A destination saved from a
  web conversation delivers to the person's real DM with the Agent.
- **Receipts and Agent apps.** `src/management/receipts.ts:853` and
  `src/slack/agent-apps/place.ts:84`, `:159` open a real DM with an Agent
  app's token. For a web conversation they post into the web conversation
  instead.
- **Validators.** These are widened to accept web conversation ids:
  - the artifact receipt id pattern (`src/slack/artifact-receipts.ts:20`,
    `:58`)
  - the Slack channel pattern that `read_slack_thread` uses
    (`src/slack/ui/text.ts:55`)
  - the stop event's channel (`src/slack/types.ts:395`, `:417`)
- **Files.** The Agent uploads bytes to Slack as a private file, then
  completes the upload naming the channel (`src/slack/file-transport.ts:203`).
  The completion lands in the web conversation store with the Slack file id.
  Admin serves the file to the person through a download route that reads it
  with the bot token, scoped to files in their own conversation.

## Rendering

The browser draws Slack's own wire format. Chickpea writes the renderer
itself, as plain string-building functions in Admin's script.

Two independent prior-art surveys found no renderer that runs without React
and covers what Chickpea sends:

- `slack-blocks-to-jsx` (MIT) needs React and Tailwind. It serves as the
  visual reference.
- `slack-to-html` (MIT) covers only mrkdwn text and does not sanitize.
- Chickpea has no markdown parser dependency, and Slack's markdown block is
  a small subset.

So a vendored parser would add a dependency and a second escaping model
for little gain.

- **Three grammars.** mrkdwn appears in `section` and `context`. Standard
  markdown appears in `markdown` blocks and `markdown_text` stream chunks.
  Plain text appears in buttons, labels, and card fields. Mixing up `*bold*`
  and `**bold**` is the likeliest visible bug, so each grammar has its own
  function.
- **Coverage.** The renderer covers the block and element types Chickpea
  emits to DMs:
  - blocks: `markdown`, `section`, `context`, `actions`, `input`, `table`,
    `data_table`, `card`, `carousel`, `container`, `data_visualization`
  - stream `task_update` chunks
  - buttons with `primary`, `danger`, `confirm`, and `url`
  - selects, checkboxes, pickers, and text inputs

  An inventory test fails when `src/slack` starts emitting a block type the
  renderer does not list.
- **Names, never ids.** The read route resolves a names map for the users,
  Channels, and user groups each message mentions. An unknown id renders as
  `@someone` or `#channel`, never as the raw id.
- **Safety.** The renderer works in a fixed order:
  1. Tokenize `<…>` first.
  2. Decode only `&amp;`, `&lt;`, and `&gt;`.
  3. Escape every text run.

  Links pass `new URL` with `http:`, `https:`, or `mailto:` only. Raw HTML
  in markdown is text. Card hero images outside Admin's `img-src` render as
  a link.
- **Fidelity.** The message row, block spacing, button styles, context
  text, code, quotes, tables, the status line, and the task timeline follow
  Slack's client. They sit inside the Chickpea panel.
- **Streaming.** A turn's updates repaint only the changed message and the
  status line. The composer and scroll position survive Admin's full
  re-renders.

Tests:

- Golden fixtures produced by Chickpea's real emitters:
  - `renderUiSurface`
  - the table presentation
  - the footer
  - change-set cards
- An XSS corpus.
- Streaming tests that check the draft and scroll survive.

## Storage and retention

There are two tables in the installation's state store, built in
`buildTagStateStores` with `CREATE TABLE IF NOT EXISTS` like the other
stores. Node gets the same SQLite store.

- `web_chat_conversations`: id, workspace, Agent, membership, Slack user,
  channel id, root `ts`, the open modal, status line, created and updated
  times. There is one live row per (workspace, membership, Agent).
- `web_chat_messages`: conversation, `ts`, author (person or bot),
  ephemeral recipient, sender name and avatar, `text`, `blocks`, stream
  chunks, reactions, file references, updated time.

Retention:

- A conversation is kept until New chat, until its person's membership is
  removed, or until its Agent is deleted. Archiving an Agent keeps it, like
  a DM thread.
- The Flue transcript and turn rows follow the same rules as a DM thread.
  They are named by the conversation's thread key, and their bindings
  expire as a DM's do. Each turn rereads the conversation from the store
  through `conversations.replies`, so continuity holds past a binding's
  expiry.
- Hosted installation erasure deletes both tables with the state store.
- New store methods ship behind `withStoreFallback`, per the RPC contract
  (`docs/runbooks/releasing.md`).

## Admin

- **Opening.** A gold **Chat** button sits in the Agent header. It shows
  only when the viewer may DM the Agent. It opens a panel docked beside the
  Agent page, which stays live. An expand control widens the panel for
  screen sharing.
- **The panel.**
  - The header shows the Agent and has New chat, expand, and close.
  - The transcript is drawn like Slack.
  - The composer has Stop while a turn runs.
  - One line says the chat is private and separate from Slack.
- **After a turn that changed the Agent.** The page rereads the Agent, and
  the tray moves to the changed tab. An unsaved draft is never overwritten.
- **Nothing internal.** The panel shows no internal ids, receipts, traces,
  or run records (`AGENTS.md`, "Product UI requires product intent").

## Docs this changes

These documents name web chat conversations, where they live, and how long
they last:

- `README.md`: the "Reads Slack" row, the FAQ line on the conversation
  archive, and "Good to Know"
- `docs/shared-gateway-data-handling.md`
- `docs/runbooks/slack-reading.md`
- `TELEMETRY.md`

## Delivery

Each step lands on its own and is verified before the next.

1. **This note (T0, privacy weight).** Adversarial multi-model review.
2. **The web conversation core (T3).**
   - The id scheme, the store, and routing at every choke point.
   - The fail-closed test.
   - The send, read, press, stop, and New chat routes with the access
     check.
   - The cleanup hooks, the branches listed above, and the docs.

   It is proven headless: a turn, a self-edit, a proposal approval, and a
   refused presser, through the offline harness, on Node and workerd.
3. **The Admin panel and the Slack renderer (T2).** Golden fixtures, the
   XSS corpus, and the streaming tests.
4. **Files and modals (T2).** The file download route, modal forms, and
   the key card.
5. **Live check on a QA lane.** The definition of done:
   - A person who may DM an Agent opens it in Admin, presses Chat, and asks
     a question. The answer appears as Slack would show it.
   - Asked to change itself, the Agent changes, and the page shows it, with
     Undo.
   - Asked to post to a Channel on a schedule, it proposes. Approving adds
     the schedule.
   - A reload keeps the thread, and New chat clears it.
   - A member who may not DM the Agent sees no Chat button, and the routes
     refuse them.
