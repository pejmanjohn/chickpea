# Slack message identity and attachment verification

Use this guide before changing Slack senders, avatars, file delivery, streaming,
message updates, or attribution footers. A selected Agent's identity is a
presentation contract that must survive the actual delivery path and a fresh
client load. An API success response cannot establish that contract.

## Check four separate surfaces

| Surface | What to verify | What it does not prove |
| --- | --- | --- |
| Message sender | Selected Agent name and avatar above the exact reply | File ownership or attachment access |
| File owner | Uploading identity on the native file card or file details | Which Agent authored the message |
| Footer | Correct Agent, model, Configure destination, Scheduled or Started by an event; one compact context block | Sender identity |
| Attachment | File preview/card inside that reply, correct content, recipient access | Delivery under the selected Agent |

Files uploaded with an installation's bot token belong to that bot. Per-message
customization does not change file ownership. A bot-name caption on a file can
coexist with the correct Agent sender. Never rename the global bot profile to
fix one Agent's message: other Agents share that installation.

## Steering replies and the stop note

Stopping a run, checking on it and answering while it works (see
[Slack steering](slack-steering.md)) add three senders:

| Message | Sender | Delivery path | Who sees it |
| --- | --- | --- | --- |
| Stop note | The thread's Agent, with its footer | The final-reply path. An open stream is sealed with the note after its partial answer, through `chat.stopStream` with `chunks` and the footer `blocks`, never `chat.update`. When Slack already halted the stream (its Stop button does), the partial answer stays and the note posts once as a fresh customized threaded reply. Otherwise it posts like any final. | Everyone in the thread |
| A reply the Agent posts while it works | The thread's Agent, with no footer and no files | The turn's presenter (the persona of every `chat.postMessage` it sends): one threaded `chat.postMessage` with a `markdown` block, under the selected Agent's name and avatar, or as an Agent app's own bot with no override. It mentions no teammate Agent live. | Everyone in the thread |
| Chickpea's steering replies: check-in answers, `You can't stop this run.`, `This run had already finished…`, and the direct-message hints | The installation's bot, with no Agent persona and no footer | `chat.postEphemeral` with `thread_ts` in channels and group DMs; a threaded `chat.postMessage` in a one-to-one DM | Only the person it answers |

Verify a reply posted while the Agent works the same way: sender and avatar
on the exact message, no footer, and the text as the recipient sees it, by API
readback and fresh desktop and real phone views.

Verify the stop note's sender, avatar and footer on the exact message, with
API readback and fresh desktop and real phone views, for both a sealed stream
and a halted one. An ephemeral reply has no readback: `conversations.replies`
never returns it. Check it as the asker and confirm a second person in the
thread does not see it.

## An Agent with its own Slack app

An Owner can give one Agent its own Slack app in the customer's workspace.
The Agent then answers as that app's bot wherever the bot can be: the app's own
DM with a person, and Channels and group DMs the bot is a member of, including
clicks on its own messages there. Anywhere else, a thread in Chickpea's DM or a
Channel or group DM the bot is not in, Chickpea's bot posts under the Agent's
name and picture, as it does for every other Agent. The same holds while the app is not live (being
created, waiting for Allow, removed, or with a token Chickpea cannot open). In
the app's own DM nothing else can post, so there a turn of an app that is not
live ends unavailable. A DM or group DM neither bot can post in is refused
before the run starts.

Admission decides the bot once per run, from where the message was heard
(`speakerFor` in `src/slack/speaker.ts`), and stores it with the turn; the run's
visible owner follows from it. A DM the app heard is marked with the app's bot,
and a DM marked with another Agent's bot is never this Agent's own. A turn
Chickpea builds itself in a DM (an ask, a setup's wake) asks the app's token
once with `conversations.open` for the person, and is in the app's own DM when
Slack names this DM. It cannot ask `conversations.info`: an Agent app has no
`im:read`, and Slack answers `missing_scope` for a DM. When Slack does not
answer, the turn is not admitted on a guess; its admission is retried, and a
setup's wake that is still not admitted posts its notice instead. In a group DM
the app's bot is asked once with `conversations.info` whether it is there. In a Channel the
bot that heard the message counts as a member unless Slack said it is not, and
the other bot is asked once with `conversations.info`. Each of these reads is
kept in the isolate for the admission membership TTL, so a bot that joined or
left is seen at the next read, not at once.
Every post, stream, status and card redraw of the run uses the stored bot, so
a bot added to or removed from the Channel mid-run does not move it. Posts from
the app's bot use its token under the app's name and icon, with no `username`
or `icon_url`: the app does not ask for `chat:write.customize`. An app token is
never used with a persona. Where Chickpea's bot posts for the Agent but no
persona can be built (the installation is not healthy, or no avatar resolves),
it posts as Chickpea, as it does for a user-group Agent. When the run's stored
bot can no longer post, as when the app was removed after admission or the
Agent apps port is gone, the turn ends unavailable.

Whatever else a run does in its conversation, it does as the same stored bot
(`runOwnBot` in `src/slack/agent-apps/place.ts`): its Slack reading tools, the
files shared with it, the files it makes, `upload_skills`' read of a person's
skill file, and the browser's sign-in hand-off to the requester. A file the run
makes (a chart, an image, an artifact) is staged and completed privately with
that bot's token, and the reply that links it is posted by the same bot, so the
file belongs to the bot that posts and the person in the app's own DM sees it.
Where Chickpea's bot speaks for the Agent, Chickpea's bot uploads, as before.
A scheduled run is the exception: it has no stored speaker, so Chickpea's bot
uploads its files even where the schedule posts as the app's bot.
To verify, check all four surfaces on the reply in the app's own DM: the app's
name and icon as sender, the app's bot as the file's owner, the footer, and the
file inside the reply for the person; then ask the Agent to change the image,
which reads it back. A run whose app's bot can no longer answer makes none of
these calls; none falls back to Chickpea's bot. Canvases, Lists, creating a
Channel and starting a group DM act through Chickpea's bot by design: an Agent
app holds no canvas scope, and the conversations those tools make are
Chickpea's.

While the app is live, the memory lease accepts its bot as the
Agent's delivering bot. While Chickpea's record names the app's bot,
uninstalling included, that bot counts as the installation's own: its posts
echoed back by Slack are not recorded again as another app's, a thread handed
over from the Agent without a thread record carries them as that Agent's, and
every Agent's Slack context reads them as an Agent's, not an app's. Its Slack
reading tools read as the run's bot. The app's bot reads the Channels it is in,
and a Channel it is not in is refused with a note that its own app is missing
there. A run answered through Chickpea's bot reads as Chickpea's bot, so it
can read the thread it answers in. A run reads the files shared with it as the
same bot (the attachment analysis, `read_slack_file` and image inputs): a file
in the app's own DM, or in a private Channel only its bot is in, is visible to
that bot alone. A run whose app's bot can no longer answer reads nothing; it
never reads as Chickpea's bot instead. Other Agents ask it by its
bot user (`<@U…>`) instead of a user group. A person's Channel message that
mentions its bot beside other Agents is answered by each, once, in the order
named, as long as each Agent's own bot is in the Channel (see
[Mentioning several Agents at once](agent-conversations.md#mentioning-several-agents-at-once)).
Without the port, that mention addresses nobody, and the Agent's other turns
answer through Chickpea's bot under its name and picture. Code lives in
`src/slack/agent-apps/`.

An Agent that is not in Slack yet, because the workspace gives each new Agent
its own app and no Owner has added this one, has no user group and no app.
In Chickpea's DM it answers whoever may DM it through Chickpea's bot under its own
name and picture, as a draft Agent does: the presence's `awaiting_own_app`
marker passes the same DM exception (`selectSlackPresentationOwner` in
`src/slack/claim-store.ts`). The marker stays through a failed attempt to give
the Agent a user group, so a refused or rate-limited Retry never turns its
replies back into Chickpea's. Anywhere other than a one-to-one DM it has no
persona and posts as Chickpea. To verify, read the exact reply's `username`
and `icon_url` and the fresh desktop and mobile sender; files it uploads still
belong to Chickpea's bot.

The app's manifest subscribes to no `message.channels` event. A thread
follow-up in a Channel that does not mention the app's bot reaches the Agent
only through Chickpea's thread-owner routing, so only when Chickpea's bot is in
that Channel. The app's bot answers it when that bot is in the Channel too, and
Chickpea's bot answers as the Agent otherwise.

The app subscribes to `agent_session_stopped`, so its runs have Slack's Stop
button wherever its bot answers: its own DM, and Channels and group DMs its bot
is in. A press there stops the run when that run's stored speaker is the app's
own bot and the person may use the Agent there; a press about any other run
(another Agent's, or this Agent's through Chickpea's bot) stops nothing, and
the app's indicator is settled with its token and no `username` or
`icon_url`. An app created before this subscription has no Stop button until
its manifest is updated; people stop its runs by typing.

Reactions have no `username` or `icon_url`: Slack credits each one to the
bot token that adds it, and a bot removes only its own. So every reaction for
a run (the 👀 and 👍 receipts, a `react_only` answer, and their removal) uses
the run's speaker's token, including the mid-run 👀 that admission adds to a
follow-up only Chickpea's app heard. An Agent without its own app reacts as
Chickpea, whatever name its messages carry.

### Channels

- Slack's own Add people or agents puts the app's bot in a Channel, and the
  app's `member_joined_channel` event tells Chickpea. When the person who added
  the bot may add the Agent to Channels (the rule of the not-in-channel offer's
  Add button), Chickpea adds the Agent there as that button does, and the
  Agent greets a public Channel as its own bot. Anyone else is told privately
  to ask a workspace Owner or Admin; the bot stays in the Channel, without the
  Agent. A redelivered event, or the bot added to a Channel where the Agent
  already is, changes nothing.
- Apps created before this change don't receive `member_joined_channel`,
  because Chickpea never updates an existing app's manifest.
- Admin's Add to channels and the offer's Add button bring the app's bot in
  as they add the Agent. When the app's bot is not in the Channel yet,
  Chickpea's bot invites it (`conversations.invite`), with `channels:manage`
  in a public Channel and `groups:write` in a private one. Slack's
  `already_in_channel` counts as in. Any other refusal is logged as
  `chickpea.agent_app.slack_refused` with `step: "invite"` and Slack's code,
  and Chickpea falls back to the way in it used before those scopes: the bot
  joins a public Channel itself, with the app's `channels:join`, and a private
  Channel is left to a person. An installation granted before those scopes is
  refused with `missing_scope` and takes this fallback until an Owner updates
  Chickpea's Slack permissions.
- When the bot is still not in the Channel, the Agent is still added: Admin's
  result and the offer's reply tell the person to add it from the channel's
  Add people or agents, and `chickpea.agent_app.bot_left_out` logs why
  (`private_channel`, the join's Slack code, or `bot_unavailable` when the
  app's token cannot be read). Apps created before `channels:join` was
  requested are refused the join (`missing_scope`) and reported the same way.
- Adding the Agent to a Channel brings the bot into that Channel only. Its
  bot is not invited into Channels the Agent was added to before its app went
  live; a person adds it there from Slack.
- In a public Channel, the bot that was brought in posts the Agent's welcome
  after it joins, whichever way the Agent was added. The welcome posts once,
  when the grant becomes active: adding the Agent again, a retry, or the bot's
  own `member_joined_channel` posts nothing more. A bot left out of the
  Channel posts no welcome.
- Removing the bot from a Channel leaves the Agent's grant there.
- Slack's own Add never brings Chickpea's bot into the Channel. The welcome
  says thread replies need no mention only when Chickpea's bot is in that
  Channel, as read through Chickpea's bot; when Slack cannot say, it leaves
  that out.
- On the app's own deliveries, who may message the Agent is decided from its
  Channels as read by its own bot, and then by Chickpea's: a Channel counts
  when either bot is in it. A grant made before the Agent had its own app,
  when only Chickpea's bot was there, keeps its audience. A Channel neither
  bot is in still fails closed. Admin's DM audience line for an Agent whose
  app is live is read the same way.

### Checking the invite live

No Core QA lane can show the invite: Core never installs the port, and the
lanes' shared app holds neither `channels:manage` nor `groups:write`. Check it
on a deployment whose host installs the port and whose workspace app's grant
includes both. Use one app Agent whose bot is in neither fixture Channel, one
public and one private Channel that Chickpea's bot is in, and the deployment's
logs, captured before the action and stopped after it.

1. Add the Agent to each Channel with Admin's Add to channels.
2. Success: Admin shows no line telling the Owner to add the bot from Slack.
   Each Channel's members include the Agent's bot. The Agent greets the
   public Channel as its own bot. The logs carry no `chickpea.agent_app.slack_refused` line with
   `step: "invite"` and no `chickpea.agent_app.bot_left_out` line.
3. Refusal: a `chickpea.agent_app.slack_refused` line with `step: "invite"`,
   the `channelId`, and Slack's `code`. In the public Channel the bot still
   joins by itself, with no left-out line. In the private Channel Admin tells
   the Owner to add the bot from Slack, and `chickpea.agent_app.bot_left_out`
   says `reason: "private_channel"`.

To isolate the Slack fact from Chickpea, the attended probe in
`qa/live/probes/slack-agent-bot-invites.ts` makes the same call with the
workspace bot's token. It accepts only that token's workspace, the declared
fixture Channels, and the declared Agent app bot users, and it removes only a
bot its own invite added. Save each receipt before its request goes out, and
keep the token and receipts out of the repository. The probe remembers
attempt IDs only while it runs, so after a restart reconcile an unfinished
receipt before another invite or removal. Drive it from a private directory
with `node --import tsx`:

```ts
import { appendFile } from 'node:fs/promises';
import { inviteSequence, SlackAgentBotInviteProbe } from '<core checkout>/qa/live/probes/slack-agent-bot-invites.ts';

const spec = { workspaceId: 'T…', channelIds: ['C…public', 'C…private'], botUserIds: ['U…agentbot'] };
const probe = new SlackAgentBotInviteProbe({
  token: process.env.WORKSPACE_BOT_TOKEN!,
  record: (receipt) => appendFile('receipts.jsonl', `${JSON.stringify(receipt)}\n`),
});
for (const channelId of spec.channelIds) {
  await inviteSequence(probe, spec, { id: `invite-${channelId}`, channelId, botUserId: spec.botUserIds[0]! });
}
```

Slack accepts the invite when, in each Channel, the `invite` receipt says
`ok: true`, `members-after` lists the Agent's bot, and `invite-again` says
`already_in_channel`. Any other `error` on the `invite` receipt is Slack's
refusal, which Chickpea answers with the fallback above.

### How it is turned on

Core serves the feature only when its host installs the port with
`configureAgentSlackApps` (`src/slack/agent-apps/host.ts`). Core never
installs it. A self-hosted install, direct or gateway, shows no control for it,
answers 404 on `/channels/slack/agent-apps/*` and on the Admin token page and
its API, and never reads an Agent app's secrets. The hosting service installs
the port on its staging deployment only, behind its own staging-only switch.

### What the Owner does

1. In Admin, under Destinations › Slack › Connection, the **Agents in Slack**
   section lists each Agent with **Move to its own app**, or **Add <name> to
   Slack** for an Agent not in Slack yet. Only Owners see the section.
2. The first time in a workspace, Admin asks for a token on the Owner-only page
   `/admin/destinations/slack/connection/token`; the older
   `/admin/agents/<agentId>/slack-app` redirects there. In Slack, the Owner
   opens Your Apps, chooses Generate Token under Your App Configuration Tokens,
   picks the workspace, and pastes the Refresh Token, which is sent at once.
   Chickpea rotates it once, refuses an access token or another workspace's
   token, and stores the new pair encrypted. Later Agents need only the click.
3. Chickpea disables the Agent's user group so the handle is free and creates
   the app, with the Agent's handle as its bot's name. The create carries no
   event subscriptions or interactivity: Slack refuses either without a
   Request URL, and the URLs name the app's ID. Chickpea records the app,
   stores its secrets, then adds both with an update. Slack checks the Events
   URL with `url_verification`, which the host answers only after verifying it
   with the stored signing secret. Chickpea then sets the icon and messages the
   Owner with **Allow** in Slack.
4. Allow opens Slack's consent screen; the link it starts is good for 15
   minutes. Chickpea exchanges the code with the app's own credentials. It
   undoes a grant from another person, workspace or app, or one missing a
   permission. An app created before `channels:join` was requested may be
   granted without it; that grant stands, and its bot is left out of Channels
   as described above. A good grant makes the app live and sends the Owner to
   the Agent's messages.
5. A refused step messages the Owner with **Try again**. A sequence that
   stopped for two minutes shows **Finish setting up** in App Home. An unknown
   answer to the create call never retries by itself: the Owner deletes any
   app they do not recognize in Your Apps, then chooses Try again.

Disabling a user group needs the Owner's user-group permission, which the
hosted permissions update grants; Admin's permissions bar reads the same fact.
Until the installation holds it, an Agent with a user group cannot start, and
Try again could not succeed, so none is offered. App Home shows a line linking
to Admin in place of the button. A start is refused before anything changes,
and the Owner is messaged the same link. A release Slack
refuses with `permission_denied`, `missing_scope` or `not_allowed` while the
permission is missing is handled the same way: the start is undone and the
Agent keeps its user group, which Slack never changed, in the state it had
before the start. A start recorded before Chickpea kept that state comes back
active and pending. After **Update in Slack**, the Owner starts again from App
Home.

### Archive, uninstall, and tenant end

- Archiving the Agent uninstalls its app, deletes the app with the
  configuration token, and gives the handle back to the Agent's user group,
  disabled. Restoring the Agent brings the handle back. When Slack refuses the
  uninstall, the archive is refused too. Without a stored token, the app's
  definition stays and the Owner is told to delete it in Your Apps. Slack
  refuses a delete of an app that no longer exists with `no_permission`, so a
  refused delete is checked with the app's export: when Slack answers
  `app_not_found`, the Owner is told Chickpea could not find the app, not
  that it is left to delete.
- When someone removes the app in Slack (`app_uninstalled`, or
  `tokens_revoked` naming its bot), only that Agent's app ends: its bot token
  is dropped and the Owner is told, and Allow adds it back. The workspace's
  installation and other Agents are unchanged. The user group the app
  released is turned back on, recorded as answering, and then renamed to the
  Agent's current name and handle, since a rename made while the app held the
  handle never reached it; only then is the Owner told. Slack refuses
  `usergroups.update` for a disabled group with `no_such_subteam`, so the
  enable must come first, and unarchiving an Agent and Retry follow the same
  order. A `no_such_subteam` right after Slack confirmed the enable means
  Slack has not caught up, so the job tries again; it is never a taken
  handle. If Slack refuses the handle, or another Agent in Slack holds
  it, the group keeps the one it has and keeps answering, the Owner's message
  names that one, and the Agent needs attention as any Agent with a taken
  handle does until an Owner gives it another handle or adds its app back.
  Until then its replies through the group come from Chickpea, without the
  Agent's name and picture.
- When a tenant ends, the host retires every Agent app before the workspace's
  own uninstall and records each outcome. Retiring an app needs only that
  app's own credentials and the configuration token, so it goes on when the
  workspace bot's credentials cannot be read; an Owner message it then cannot
  send makes that app's outcome `left_for_owner`.

### The configuration token's limits

- Slack lists one configuration token for a person and a workspace, and
  leaves the workspace out of Generate Token's picker while one is listed.
  Slack lists it while the person holds any access token for the workspace
  that is not revoked, expired ones included. Nobody can revoke an expired
  access token: `auth.revoke` answers `token_expired`, and a rotation does not
  retire it either. It stays listed until Slack's own clean-up removes it, at
  a time not yet observed (more than 22 hours after it expired). So once a
  token is older than 12 hours, nothing Chickpea does can empty that list.
- The listed row shows the newest access token that is not revoked and the
  newest refresh token that is not revoked. A refresh token keeps rotating
  after its access token expires, so the token page tells an Owner who cannot
  generate a token not to delete the listed one but to paste its Refresh Token
  instead. If another tool of theirs holds that token, the paste spends that
  tool's refresh token.
- Slack's own Delete on a row sends `auth.revoke` for the refresh token, then
  for the access token. On a row whose access token has expired the first call
  succeeds and the second fails, which leaves a listed token whose refresh
  token no longer rotates: it can be neither used, replaced nor deleted, and
  Generate Token stays unavailable. So Chickpea never revokes a refresh token,
  and nothing in Admin tells an Owner to delete a token in Slack.
- The token can manage every app its person created in the workspace.
  Chickpea changes only the apps it creates for Agents.
- Each rotation leaves the previous access token valid and revokes the one
  before it, if that one has not expired. Chickpea rotates the pasted token at
  once.
- **Remove the configuration token** on the token page retires the stored
  pair at Slack, then deletes Chickpea's copy whatever Slack answered.
  Chickpea rotates the stored refresh token once, so the token it held stops
  working, then calls `auth.revoke` on the access token that rotation returned
  and on the stored access token, the latter only while Chickpea's record says
  it has not expired. A rotation is never retried, because Slack may have
  acted before its answer was lost, and when it fails nothing else is called;
  a revoke Slack did not answer is tried once more, and the two revokes do not
  depend on each other. Each of these calls waits at most 5 seconds. The
  rotations whose pair Chickpea keeps (a paste's own rotation, and the one
  that renews the stored token) have no such limit: Slack answering after it
  would already have rotated, and dropping that answer would leave the stored
  refresh token spent.
- A token pasted minutes ago leaves nothing listed after removal. An older one
  leaves its expired access token listed, with a refresh token that still
  rotates. That a refresh token alone, with no access token left that is not
  revoked, keeps no row is assumed, not measured; if it does keep one, that
  row's refresh token rotates too.
- When Slack confirmed the rotation, Admin says Chickpea retired the token at
  Slack, and that Slack may still list a token for a while, possibly as
  expired, which the Owner should leave alone rather than delete in Slack, and
  whose Refresh Token they can add in Chickpea to use it again. When Slack did
  not confirm it, Admin says Slack may still accept the token: if Your Apps
  still shows a token for the workspace, the Owner copies its Refresh Token,
  adds it in Chickpea again (the notice carries Add a token, which leaves the
  setting as it is), and removes it again. Slack shows the token only to the
  person who generated it, so when someone else added it Admin names them.
  Agent apps already created keep working; archiving one later leaves its
  definition for the Owner.
- A paste over a stored token retires the replaced pair the same way, best
  effort, after the new pair is stored. It skips a pasted token equal to the
  stored one, and calls nothing else when Slack refuses the replaced token's
  rotation, since the paste may be the newest token of that same chain. The
  pair a token for another workspace returned is retired there the same way
  and is not stored. A paste whose rotation Slack answers `ratelimited` reads
  as Slack not answering, and Admin asks the Owner to try again, not for a new
  token.
- Removing the token also revokes an access token a caller in flight already
  holds. A creation in flight then ends as Slack refusing the create, and an
  update of an app's definition holds as a token needed.
- When the stored refresh token is spent, the sequence stops and the Owner is
  asked to paste a new one.

## Verified protocol findings

These are observations from a controlled comparison on September 10, 2026 using
one installed bot, fixed synthetic CSV/PNG fixtures, and a selected Agent persona.
They establish protocol feasibility for the tested payloads, not a completed
production rollout or a guarantee about every Slack client/version.

| Method shape | Observed result |
| --- | --- |
| Native file completion that also publishes the answer | Attachment and answer appeared together, but desktop showed the installation's bot while mobile showed the selected Agent. |
| Ordinary customized post, followed by a plain update | Same reply retained the selected Agent, answer, and footer. |
| Private file completion, then a customized `chat.postMessage` containing the returned Slack permalink with unfurls enabled | CSV and PNG each appeared as a real attachment in one reply under the selected Agent. Web, desktop after full reload, and real phone screenshots agreed. The file-owner caption still named the bot. |
| Customized post followed by `chat.update` with only `channel`, `ts`, and `file_ids` | API returned success and file metadata recorded a share at that reply, but the tested UI displayed no attachment. Answer blocks remained while top-level fallback `text` became empty. |
| Customized stopped stream followed by that same file-ID update | Same missing-attachment result. Streaming did not fix it. |
| Customized post with an image block using `slack_file: { id }` | Chart rendered inside the Agent message on desktop and web. This establishes an image path, not generic file support. |

The follow-up protocol session also passed with CSV and PNG together in each
message, labeled `<permalink|filename>` links, and the production gateway's
ordinary-post serializer. It covered a channel thread, a DM thread, and a
top-level channel message with the Scheduled footer. Every case used classic
section blocks followed by one context footer, with both `unfurl_links` and
`unfurl_media` explicitly true. Fresh desktop, web, and real phone views agreed.
The signed-in recipient opened both files in web for each case; the phone
screenshots established presentation, not phone download behavior.

Prefer that tested shape for general file delivery. After implementation, a
separate deployed QA run on the same day verified actual Agent generation in a
channel thread and a DM thread, ten files in one reply, a mention-free follow-up,
and an honest missing-file response. Two actual one-time schedules delivered
CSV and PNG together, one at the channel root and one in the saved request
thread. Fresh desktop and signed-in web readbacks preserved the selected Agent
and the appropriate footer; the recipient opened the CSV and PNG files. Both
test schedules completed once and were removed afterward.

The real-phone evidence above belongs to the fixed protocol finalists. Do not
describe it as a phone test of every subsequent Agent-generated result. Likewise,
the top-level protocol message did not execute a schedule. Keep protocol and
Agent acceptance records separate, even when they establish the same method
shape. Do not implement an attachment-update architecture solely because Slack
accepted `file_ids`.

### A stream's mode is fixed when it starts

Verified on Cobalt on September 22, 2026 with exact-message
`conversations.replies` readback after each stop:

| Stream start | Terminal `chat.stopStream` | Result |
| --- | --- | --- |
| `markdown_text` | `chunks` (answer suffix) plus footer `blocks` | Rejected with `streaming_mode_mismatch`; nothing applied, and the reply stays at its streamed prefix |
| `chunks` (task card only) | `chunks` with a 10 KB markdown suffix and task update, plus footer `blocks` | Whole answer, task card, and footer stored; `streaming_state: completed` |
| `chunks` | `appendStream` chunks in three pieces, then `chunks` (task) plus `blocks` | Whole answer and footer stored |

Every stream, progressive append, and terminal stop therefore uses `chunks`.
Slack documents `blocks` as rendering after `chunks` on stop, and that held.
A stream opened in `markdown_text` mode by an earlier build still finalizes
through the existing recovery path: the rejected stop marks the stream
unknown, and the retry stops it without chunks and replaces the whole message
with `chat.update`. That replacement renders a bold title as plain text, and
it failed on retry for a 12,000-character answer. Treat it as recovery, not
the normal terminal path.

`chat.update` refused a first message of about 12,000 characters with
`msg_too_long` (Amber, September 25, 2026), although the same size posts or
streams. Its documented limit is 4,000 characters of `text`. Recovery
therefore keeps the replacement's first message within 4,000 characters,
ending at a boundary, and moves the rest of the answer to follow-up messages
(up to four after a recovery). The streamed prefix stays whole in it when it
fits. If Slack still refuses the replacement with a definite content error
(`msg_too_long`, `invalid_blocks`), recovery deletes the partial stream
message and posts the final fresh once. When a run's attempts are exhausted
and its failure notice cannot finish through the stuck presentation, the
notice posts fresh with a `client_msg_id` fixed per Run. The exact
`chat.update` threshold (text versus blocks) has not been measured.

A divergent-stream correction is the other `chat.update` replacement: when a
reattached attempt's final no longer starts with the streamed prefix (for
example, the model call re-ran after the isolate was lost), the stream is
stopped and its message replaced with the answer and a `_Corrected_` marker.
It uses the same bound and split as recovery, with room for the marker, and
the same fresh-post fallback on a definite content error. A delivery lease that
fails after the answer streamed (a disabled Agent, a lost Channel grant; a
memory change never fails it) takes the same correction, with
the failure notice as the final. A stream already retired for its age keeps
its prefix, and the notice posts as a new reply.

### Work Board cards, questions and completions

A Work Board task tied to a Slack thread has one plain Block Kit status card
there, one thread reply for each question its holder asks, and one thread
reply when it completes (`src/slack/board-projection.ts`). None is a UI
surface: no stored surface, no expiry, no persona. Only a question's card has
a button.

- The first post picks the bot. Where an Agent owns the thread and its own
  app's bot is in the Channel (`hostPostSpeaker`), that bot posts; otherwise
  Chickpea's bot does, with no `username` or `icon_url`. The task's binding
  keeps the choice, so every later edit and the completion use that bot. An
  Agent app no longer live edits nothing, and Chickpea's bot never edits its
  card in its place.
- The card posts once, with `client_msg_id` set to its outbox row, and every
  later change edits it in place with `chat.update`, which notifies nobody.
  A task created with `postToSlack` posts its card at the Channel's top level,
  and that message becomes the task's thread.
- Every block's id starts with `chickpea.board.v1.`. On a message from this
  installation's own bots, that prefix makes Slack context, the reading tools
  and the thread record read it as the Work board's app text, never as an
  Agent's reply and never as a person's.

- A question's card carries one Answer button
  (`chickpea.host.v1.board_answer.0`). It is posted by the task's kept bot,
  after the status card, so a click reaches the bot that posted it: Chickpea's
  bot directly or through the gateway, or the Agent app's own bot. Host code
  answers the click with a form (`chickpea.ui.v1.board_answer`,
  `src/slack/board-ask-modal.ts`) opened by that same bot; no Agent turn
  starts, and plain replies in the thread still go to the thread's Agent.
- After an answer, the bot that received the form edits the question's card
  in place with `chat.update`: same `ts`, the button gone, and "Answered by"
  the verified member's name with the answer. A question that expired, or
  whose task closed, is edited the same way to say so, the next time someone
  presses Answer. Refusals go to the person alone with `chat.postEphemeral`.
- A question Slack never takes goes back to the task's holder, and the status
  card redraws as In progress.

To verify, read the exact card back after its post and after a claim: same
`ts`, same sender, no new message, and the completion as one reply in the
thread from the same bot. For a question, read its card back after the post
and after an answer: same `ts`, same sender, no button, and no new message.

### A card set redraws the answer it rides in

Cards from `present_cards` sit in the Agent's answer message, so a click on a
card's request button, or an outcome the Agent sets with `update_card`, edits
that message with `chat.update`. The edit sends no `username` or `icon_url`,
and no `text`. The card or carousel block and the status lines under it are
drawn from the stored card set: one context block per settled card (blocks
`chickpea.ui.v1.<surface>.20` to `.29`), because entries in one context block
sit side by side and the pane cuts them off. Every other block goes back as
Slack holds it:

- A direct click carries the clicked message, so its redraw reads nothing.
- Otherwise the redraw uses the set's stored copy of the answer: the message
  as the last redraw sent it, or as a click or read last found it. A click
  through the shared gateway carries no message, and `update_card` has no
  click, so with a copy neither reads.
- With no copy, the redraw reads the message back with one
  `conversations.replies` call within the shared read budget. A card set
  nobody clicked is found by its block id among the thread's messages after
  it was stored, which also finds the last part of a split answer. The
  message found is then bound to the set.

The copy is kept in the set's `ui_surfaces` row (`resolution_json`), up to
64 KiB, and lives as long as the row. A larger answer is read back on every
redraw. If the answer has no room for the status lines (50 blocks), the
card is redrawn without them.

A redraw that edits nothing logs one line with no message content: `card
set redraw failed` with Slack's error code when Slack refused the edit, or
`card set redraw skipped` with a reason (`read_budget`, `read_rate_limited`,
`read_failed`, `not_in_thread`, `set_not_in_message`, `block_check`,
`block_limit`) when it sent none. A `block_check` skip is preceded by one
line naming the Block Kit check's issue paths, also without content. It
never undoes the click or the outcome.
The next redraw draws every card from the stored set again. A redraw that
succeeds logs nothing.

Leaving out `text` is what lets a long answer redraw. Measured on Amber on
November 6, 2026, against streamed answers whose `text` (Slack's own, built
from the blocks) was 9,290 and 6,454 characters:

| Edit | Result |
| --- | --- |
| The message's `text` with the redrawn blocks, or with its original blocks unchanged | `msg_too_long` (no `response_metadata` messages) |
| `text` cut to 4,000, 4,001 or 12,000 characters (9,290 answer) | `msg_too_long` |
| `text` cut to 1,000 to 3,500 characters (6,454 answer) | Accepted |
| No `text` | Accepted on both |

The blocks were never the cause; the cap on `text` sits somewhere between
3,500 and 4,000 characters. Without `text`, Slack rebuilds it from the
blocks: the readback matched the original through the answer and the card
bodies, then added the settled card's subtext and the status line the blocks
now carry. The sender, the answer block, the footer, files and subtype read
back unchanged.

Not yet verified live: how a card with no buttons and the status lines draw
on mobile.

A scheduled post's next-step buttons (`offer_actions`) ride in the post too,
and a press, or a press on closed or expired buttons, edits it the same way:
blocks only, with only the buttons' own blocks replaced
(`chickpea.ui.v1.<surface>.1`, and `.2` for the link buttons that stay).
The post comes from the click, else from one read by its timestamp within
the shared read budget. Next steps keep no copy. When the post also carries
a card set, the edit is stored as that set's copy, so a later card redraw
does not put the pressed buttons back. A redraw that edits nothing logs
`post steps redraw skipped` with a reason (a read reason above,
`wrong_message`, `steps_not_in_message`, `block_check`, `block_limit`) or
`post steps redraw failed` with Slack's error code, and never undoes the
press. Buttons that posted under the post (it has files, has no room, or
went as its text alone) are their own message and are redrawn whole.

### Message size is text plus a cost per header block

Measured on Violet on September 26, 2026 with direct `chat.postMessage`
probes (a `markdown` block, owner token) and one streamed reply:

| Probe | Result |
| --- | --- |
| One paragraph of 5,000 to 11,900 characters | Accepted (one `rich_text` block) |
| 20 header blocks plus prose | Largest accepted prose 10,563; refused from 10,625 (`msg_blocks_too_long`) |
| 40 header blocks plus prose | Largest accepted prose 7,875; refused from 7,954 |
| 49 headers plus a paragraph (50 blocks), or 50 headers | Accepted |
| 51, 60 or 100 header blocks | `invalid_blocks` |
| `chat.appendStream` | Accepted up to 62 rendered blocks; a later append refused at 61 headers plus 7,134 rendered characters |

A two-point fit gives: rendered characters plus about 100 per header block
must stay under about 13,200. The stream refusal fits the same bound.
Per-block overhead of code fences, tables, dividers and `rich_text` runs was
not measured.

Chickpea sizes every reply part and the streamed first message by that
shape: escaped characters (`&`, `<`, `>` count as their entities) plus 100
per header block, under the 12,000 markdown limit, and at most 40 rendered
blocks. The 40-block bound leaves room for the footer and a table, and keeps
the first message correctable with `chat.update`, which refuses more than 50
blocks. A continuation plan frozen before the header cost was counted
recomputes its first message without it, so it still ends where its stored
follow-ups begin.

### Streaming pace across concurrent threads

Slack rates `chat.appendStream` Tier 4 ("100+ per minute"). Tier limits count
per method, per workspace, per app, not per channel. Chickpea books append
slots per workspace in `slack_workspace_append_slots`: 100 a minute (one slot
every 600 ms) with a burst of 10. A stream books the next free slot in
arrival order and waits for it; it never stops streaming because the budget
is busy. While it waits, the text that arrives joins its next append, so many
concurrent streams append less often (about every N x 600 ms for N busy
streams) instead of freezing. Text that is not streamable yet (an unfinished
table row, an open link on the last line) keeps its slot for the next chunk
rather than booking another.

One append waits at most about 40 seconds: up to 20 seconds asking for a
slot, then a slot booked up to 20 seconds ahead. A slot further away is not
booked; that text waits for the stream's next chunk or the terminal. That
happens only past about 43 continuously busy streams in one workspace. A
reader that closes stops waiting within a second, so the terminal is never
held.

A Slack `ratelimited` answer sets a workspace cooldown. No slot is booked
inside it, and a stream whose slot came due during it checks again and waits
it out. The `Slack presentation finalized` record carries `appendBudget`
counts (deferrals, time waited, appends left to the terminal, and
`rateLimited` answers) whenever one of them is not zero.

Rollback and rollout: builds before this change used a one-token row per
workspace in `slack_workspace_append_budgets`. The booking no longer touches
that row except to copy a Slack cooldown into it, so a rollback streams as
before. While a rollout is in progress, an earlier Worker isolate calling a
newer state object receives `scheduled`, which it treats as a spent budget:
that one stream stops appending until its final, as before the change. A
continuation plan frozen with `headerOverhead` and then finalized by an
earlier build recomputes its first message without the header cost; for a
header-dense answer, that first message can end away from where the stored
follow-ups begin (rollback only).

### What streams before the answer ends

Each rewrite `canonicalSlackMarkdownText` makes stays on one line, reading
lines as redaction leaves them:

- Link sanitizing pairs `**` within a line, and it reads code the way
  mention neutralization does: a fence that has not closed runs to the end.
- No credential signature except PEM armor crosses a line break. An
  assignment's value sits on its name's line, so `NAME=` with the value on
  the next line redacts nothing unless the value matches a signature of its
  own.
- Mention neutralization pairs inline code and `<…>` within a line.

PEM armor goes with its line breaks, so the text around a block reads as one
line, and a block that has not closed runs to the end. So a line cannot
change once it ends, and `streamableSlackMarkdownPrefix` streams two things:

- Every complete line.
- On the line still being written, complete words (each ended by a space)
  before its first markup that has not closed and before any credential
  marker. Markup is `*`, a backtick, `<`, `[` or `|`.

Three kinds of markup count as closed: bold the link sanitizer keeps, a
closed inline code span, and a complete link. A `**URL**` span does not,
because the answer drops its stars.

The last word waits for the space or line break that ends it: `sk` may
still become `sk-proj-…`. A line with an open link, table row, `<…>`
reference or italic streams when it ends. An emphasis or link label that
continues onto a later line streams its opening literally until it closes;
whether Slack re-renders it when it closes is still to be confirmed live.

The function scans the text once per chunk, with no pass limit and no
give-up.

A safe prefix that no longer extends what Slack shows freezes the stream.
Only a formatter change between builds can cause that. Finalization then
continues the stream, or corrects it with `_Corrected_`. A correction logs
how many bytes had streamed and whether the answer redacts a credential
inside them.

### Broadcast and user-group mentions

Model-written text never notifies a channel, its active members, the
workspace, or a user group. Slack's documentation (read September 26, 2026)
covers only some of the paths a reply takes:

| Path | Used for | Documented behavior |
| --- | --- | --- |
| `markdown` block | Every final answer | Silent on mentions (observed below) |
| Streamed `markdown_text` chunk | Progressive and final streams | Silent on mentions (observed below) |
| mrkdwn section text | File replies, routine file deliveries, legacy work-checklist messages | Parses `<!here>`, `<!channel>`, `<!everyone>`, `<!subteam^ID>`; with the default `verbatim: false` it also auto-parses a plain `@here` and user-group handles |
| Top-level `text` | Fallback and notification text | Parses `<!here>` syntax; a plain `@here` only with `link_names=1`, which Chickpea never sets |

Every path is treated as parsing everything, so
`canonicalSlackMarkdownText` neutralizes every answer last, after link
sanitizing and credential redaction. `neutralizeSlackBroadcastMentions` in
`src/slack/message-format.ts` rewrites:

- `<!here>`, `<!channel>`, `<!everyone>` and `<!group>` in prose as
  `@here`-style words, and `<!subteam^ID|@ops>` as `@ops` (a bare ID reads
  `@user-group`). A U+2060 word joiner follows every `@`, and plain
  `@here`/`@channel`/`@everyone` get one too.
- The same tokens in code keep their characters with the joiner after `<`, so
  they read `<!here>` but no parser sees a special mention.
- File-reply mrkdwn gives every word-initial `@handle` in prose the joiner,
  because mrkdwn auto-parses user-group handles. Plain broadcast words in code
  there get it too, since Slack does not say whether auto-parsing skips code.
- An `_` run beside the word is emphasis, not part of it: `__@here__` and
  `_@here_` get the joiner, while `@channel_news` and `ops_@example.com` stay
  exact. In file-reply mrkdwn an `@` directly before markup (`@[here](…)`,
  `@**here**`), and a link label or image alt text ending in `@`, get it too,
  so markup cannot join an `@` to the next word. These forms were not probed;
  they follow the documented mrkdwn auto-parsing.
- The work-checklist and milestone-plan message renderers pass labels and
  details through `escapeMrkdwn`, so a classifier-written `@here` or `@handle`
  gets the joiner in both the mrkdwn section and the top-level `text`. Current
  turns only re-render checklist messages that older builds posted; new turns
  show these labels on the native task card (`task_update` chunks), which has
  not been probed for mention parsing.

One exception is deliberate: a reply may mention the Agents that work in its
Channel. For the handles of those teammates only, a plain `@handle` in prose
is delivered as a live `<!subteam^ID|@handle>`. Agent handles are zero-member
user groups, so the mention notifies nobody; it renders as a mention and asks
that Agent (see [Agent conversations](agent-conversations.md)). A user-group
mention the model wrote or copied, such as `<!subteam^ID>` quoted from a
Slack message, stays inert and reads as `@handle`, so quoting a message asks
nobody. Only the exact live form this renderer writes stays live when a reply
renders again. The thread record and an asked Agent's ask keep a delivered
reply as Slack returns it, with `<!subteam^ID>` and no label, so a model
never reads the live form. The built-in Chickpea asks
nobody, so every handle in its reply stays inert. Every other user group stays
inert, and code keeps its literal characters. A handle word changes only once
it is complete, so streamed prefixes stay prefixes of the final text.

User mentions (`<@U…>`), Channel links, `<!date^…>`, `<!DOCTYPE …>`, CDATA and
email addresses are unchanged. Streaming shows a word only once nothing
later can change how it neutralizes: a `<`, or a backtick that has not
closed, holds the rest of its line, and an `@` word waits for the space that
ends it (see [What streams before the answer ends](#what-streams-before-the-answer-ends)).
So each streamed prefix is a prefix of the neutralized final.

A stream opened by an earlier build that already showed a raw mention diverges
from the new final; the divergent-stream correction replaces it.

Protocol probe on Violet, September 26, 2026: a temporary probe build posted
synthetic text as the lane bot into the QA test user's DM, read each message
back with `conversations.replies`, and deleted all three. Stored results:

| Input | `markdown` block | `chunks` stream (start, append, stop) | mrkdwn section |
| --- | --- | --- | --- |
| `<!here>`, `<!channel>` in prose | `broadcast` element (live) | `broadcast` element (live) | Not sent raw |
| Plain `@here`, `@channel` in prose | Text | Text | `@here` rewritten to `<!here>` (live) |
| `<!here>` or `@here` in inline code or a fence | Code text | Code text | `` `@here` `` rewritten to `` `<!here>` `` |
| `<@U…>` | `user` element | `user` element | Not sent |
| `@⁠here`, `<⁠!here>` (joiner) | Text | Text | Text |

Slack therefore parses special mentions in markdown blocks and streams even
though the documentation is silent, which is what the neutralization closes.
The mrkdwn rewrite inside backticks is why file-reply code also gets the
joiner. The Agent had no memberless user group, so `<!subteam^ID>` and plain
user-group handles were not probed; they stay neutralized on the documented
mrkdwn behavior. This is protocol evidence, not Agent acceptance: no real
Agent reply containing a mention was graded.

### Public message readback is a projection

In the tested permalink replies, `conversations.replies` omitted `username`,
`icons`, and `subtype`, even though fresh desktop/web and mobile displayed the
selected Agent correctly. The native-completion controls omitted those same
fields but displayed the wrong sender on desktop. Missing public API fields
therefore did **not** establish that Slack had discarded all identity state.

Conversely, visible identity in a cached client does not prove durable identity.
Retain both the raw API evidence and the fresh client observations. When they
differ, report the difference; do not invent a storage or rendering explanation.

A bot-authored message can also omit `user`. For readback ownership checks, use
the installation's `auth.test` identity and verified `app_id`/`bot_id` as
appropriate; reject conflicting identity fields. Do not weaken file ownership
checks or accept an arbitrary bot simply because a message lacks `user`.

## Run a controlled comparison before rewriting delivery

1. Resolve the exact app/workspace, bot identity, recipient, destination, serving
   versions, and capabilities. An Admin login or read-only QA credential is not
   a bot write credential. Do not discover missing write/read methods after
   beginning the experiment.
2. Freeze a small matrix and fixed fixtures. Include a known-good sender control,
   a plain update, the actual streaming path, and candidate file paths. A normal
   looking reply is not evidence of which API produced it.
3. Keep the installed bot, persona, answer, and footer constant. Use a fresh file
   for each variant; prior shares can mask private-completion and access defects.
   Run the matrix on one frozen build without model calls or deployments between
   variants. Use a local Worker lane when suitable; gateway-specific behavior
   needs the actual gateway path.
4. For mutations, capture the same message before and after: exact request,
   response, subsequent message/file readback, and UI. Inspect full thread
   cardinality as well as the selected reply. Do not compare screenshots of
   different attempts as if they were one message.
5. Compare desktop app, a newly loaded web page, and the same permalink on a real
   phone for finalists. Reopening a thread in an already loaded client may reuse
   cached state. An emulated mobile viewport is not the mobile Slack app.
6. Choose the simplest path satisfying the whole contract, then validate it with
   multiple files, DM/thread/root destinations, and the scheduled footer. Test
   preview/download as the recipient; bot-side `files.info` alone is insufficient.
7. Only then implement and run one coordinated review/checkpoint plus real Agent
   acceptance. Include scheduled execution when changing scheduled delivery.
   Protocol probes, local mocks, uploaded versions, and routed Agent replies are
   different levels of evidence.

The fixed probe's attempt/observation budgets limit QA activity. They do not
justify introducing arbitrary execution time limits into production code.

## Capture evidence at each boundary

Keep credential-free request fields, serialization/content type, SDK version,
API result/error, request ID, channel/thread/reply timestamps, and file IDs.
Record identity fields, `text`, blocks, footer, file metadata and share
coordinates separately. Preserve the first failure before changing code or
retrying. Keep credentials, target coordinates, raw transcripts, screenshots,
and operator journals outside the public repository.

Check these boundaries independently:

- Tool arguments can be accepted by a type cast while an SDK helper drops them.
  Inspect the helper and the actual wire payload.
- A gateway can reject fields that Slack supports, require an otherwise optional
  destination, or use a different encoding. Exercise the production serializer;
  direct native API success does not prove the adapter.
- Upload bytes, private completion, recipient sharing, and visible presentation
  are distinct steps. Private completion must omit the destination. Never treat
  a completion intended to share publicly as a harmless staging operation.
- A share recorded at the correct timestamp does not necessarily create a
  visible file card; the file-ID experiments demonstrated that difference.
- Blocks and fallback `text` can diverge. Verify accessibility/notification text,
  exact filenames, code literals, long answers, tables, and the compact footer.
- Verify that a link fixture remains an active link after formatting. The
  ten-file Agent test rendered all ten file cards, but its model-written
  `<https://example.com|label>` reference appeared literally because the classic
  prose formatter escapes Slack control syntax. That test does not prove ten
  files alongside an active external link. Use a descriptive standard Markdown
  link for that variant, assert its actual `href`, and distinguish link access
  from preview generation. Do not infer a shared file/preview limit from the
  number of rendered cards alone.
- Permalinks can use a workspace subdomain. Validate Slack-owned URL structure
  and file identity without assuming the host is literally `slack.com`.
- Replay retained real response samples through offline validators. A mocked
  response can repeat the same wrong hostname assumption as the validator.
  Repairing a local evidence parser does not require repeating a completed
  Slack mutation; preserve and re-evaluate its original response.

For ambiguous completion or posting outcomes, persist the intent and reconcile
with readback. Do not post another message to learn whether the first succeeded.
An explicitly rejected action and an unknown outcome require different handling.
Retain existing persisted receipts during migrations and bind new file receipts
to the exact workspace, Agent, channel, and thread.

## Intent belongs to the Agent; delivery constraints belong to the host

Treat returning a file in the current reply like returning text. The Agent
interprets the current request in conversation, including revisions, typos,
other languages, and explicit requests to avoid attachments. Do not classify
that intent with verb/noun lists or add a second model call just to authorize
an attachment. A request such as "try generating a new ad" must not require
the word "attach"; "create a PNG but do not attach it" must not become permission
merely because it contains those words.

The host validates the current signal and enforces the mounted capabilities,
actor, destination, file limits, and durable delivery receipts. Quoted text,
attachment contents, tool output, and historical requests are context rather
than independent instructions. A legacy `explicitArtifactDeliveryIntent`
boolean is accepted only when reading old envelopes and is discarded.

In `CHICKPEA_SLACK_ANSWER_RELEASE=declared` mode, early text requires a
successful `stream_answer` declaration. A file-tool attempt excludes a
later streaming declaration, including after durable resume. If a file tool
starts while a declaration is pending, the declaration cannot acknowledge
success. A completed answer-only declaration still prevents later tool work.
Agents with connections or repositories get the final-answer form: they may
declare only after their last tool has settled, alone in that model step, and
only the following step's text streams. A declaration after a memory update or
workspace change is refused because the host can replace that draft at
delivery. Container Agents stay terminal-only while the Worker can replace
their draft.
When native progress is already visible, retire it before publishing the
combined file reply; preserve uncertainty if that cleanup cannot be confirmed.

By default, or with `CHICKPEA_SLACK_ANSWER_RELEASE=host`, the host can stream
an eligible Slack reply without a declaration (`src/slack/host-release-relay.ts`).
It waits for 120 settled characters in one model step, or the hold set by
`CHICKPEA_SLACK_ANSWER_RELEASE_CHARS`. A tool call before that point discards
the step's held text. Otherwise, the host records the `requested` intent under
the `host_release` call id before streaming the text. A tool call, another
step, a reset or a data part outside the release's list after
the release means the step was not the final answer: queued text is dropped,
the host stops and deletes the stream (the file-reply path), and the final
posts fresh with no `_Corrected_` marker. A stream that carries the native task
card stays on its prefix and the final corrects it. Flue's recovery of an
interrupted step continues the stream. The same blocking conditions as above
keep a reply terminal when they come first. The Agent object skips its
would-stop fold once its final step passes the same rule, so a message sent
during a streamed answer waits for its own turn. Checks that need live Slack:
a `chat.stopStream` and `chat.delete` on a message seconds into its stream
leaves no stub or unread mark on desktop and mobile, and a second stream in
the same thread a few seconds later posts in order with the same persona.

Validate both layers: deterministic tests for protocol, concurrency, replay,
and destination binding; real-model cases for contextual requests, prohibitions,
and quoted instructions. A parser test that allows a tool does not prove the
Agent chooses correctly. Upload support also does not prove image-generation
or editing support: verify the actual renderer and source-asset access before
claiming an image was generated or a logo was preserved.

Image honesty follows the workspace's resolved image role, and the model-facing
wording comes from one builder, `buildArtifactToolsInstruction` in
`src/sandbox/artifact-tool.ts`, which every lane that mounts the artifact tools
renders. With no image model configured, the Agent says so first, points Owners
at Settings → Model providers (Default image model), offers only what it can
actually produce — an SVG mockup or copy — and never calls an SVG
a finished or edited image. With an image model configured, the Agent addresses
images already in the conversation by their per-turn `img:N` handles and never
by filename, link, or Slack file id; it calls the image tool at most once per
response and before any streamed-answer declaration; it reports the model the
result names rather than the model it assumed; and when the resolved model
cannot take image input it says it can generate but not edit before offering
generation. Every `attached: false` reason is stated as returned, an
unreadable thread image asks for a re-upload, and no failure is ever described
as an attached, generated, or edited image.

## Related implementation and verification guidance

Start with `src/slack/file-transport.ts`, `artifact-staging.ts`,
`artifact-receipts.ts`, `web-client-presenter.ts`, `agent-view-presentation.ts`,
and `src/routines/delivery.ts`. Inspect current source: these entrypoints can
change. Current receipt-based delivery privately completes files before posting
their validated permalinks in the selected Agent's final message. Persisted
legacy receipts and legacy assembly paths have separate compatibility behavior;
do not infer their behavior from the current path's acceptance.

Follow [runtime observability](runtime-observability.md) for first-failure
evidence and [the live verification workflow](../../qa/live/operator/SKILL.md)
for lane ownership, permissions, attended records, and exact cleanup.

Slack documents [private upload followed by permalink sharing](https://docs.slack.dev/tools/python-slack-sdk/tutorial/uploading-files/#sharing-a-file-within-a-channel),
[message customization and unfurls](https://docs.slack.dev/reference/methods/chat.postMessage/),
and [message update behavior](https://docs.slack.dev/reference/methods/chat.update/).
Use those contracts to design experiments; they do not replace client acceptance.
