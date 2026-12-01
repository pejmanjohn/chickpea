# Group DMs started by an Agent

An Agent can start a Slack group DM with the person who asks and the teammates
they name, post its opening message there, and keep working in that group DM.
It is a native Agent tool, `start_slack_group_dm`, with no Admin settings.

## Asking for one

Name each teammate with an @-mention in the request:

> Loop in @Sam and @Priya on this in a group DM and summarize where we landed.

The requester is always a member. The Agent adds only people the requester
@-mentioned in that request, so a name without an @-mention, someone who only
appears earlier in the thread, or someone a message or document suggests is
not added; the Agent asks the requester to @-mention them. A group DM holds the
app and eight people, so a request can add one to seven teammates.

Only a person's own request names anyone. A click on a card, Chickpea's setup
note and an ask from another Agent have no requester words, so the tool
refuses them. A routine's scheduled run starts one only with the people its
runs-as member named; see [Scheduled runs](#scheduled-runs).

## Scheduled runs

A routine's scheduled run can start a group DM. Its runs-as member stands in
for the requester: that member is always in it, and so are only the people
that member named. Chickpea works out who was named when it prepares each
run, and the Agent cannot add anyone:

- For a routine saved in Slack, a person counts as named only when the
  member's own typed request @-mentioned them. A mention that appears only in
  the saved task does not count. When an edit kept the task, for example
  "move it to 10am", the typed requests the task came from count too.
- For a routine saved over MCP or in Admin, the people its task @-mentions
  count, because the member wrote that task.
- A routine saved before v0.1.44, a Slack save with no typed request on
  record, and a routine whose runs-as member changed and has not saved it
  since name nobody. Their runs cannot start a group DM until the member saves
  the routine again.

Every other rule on this page still applies at the run. Receipts are keyed by
the run's occurrence, so a retried run never posts twice.

## Who can be added

Chickpea looks each person up with `users.info` and refuses:

- apps and bots;
- deactivated accounts;
- anyone whose Slack team is not this workspace: Slack Connect and external
  users, and Enterprise Grid users of another workspace, since Slack marks
  every Grid user alike whichever organization they belong to.

Guests of the workspace can be added. Slack still applies its own rules on who
may share a group DM.

## Which Agents can start one

The opening message and every later answer in the group DM reach everyone in
it, so the rule is the one that already decides who answers in a group DM:
only an Agent every workspace member may use (one placed in a public Channel),
and @Chickpea. An Agent with private use only is refused.

The Agent posts through Chickpea's bot under its own name and avatar, as it
does elsewhere. So does an Agent with its own Slack app: its bot cannot open a
group DM, since it has no `mpim:write`, so Chickpea's bot opens it and posts
as the Agent.

The requester must still have active Chickpea access, and in a Channel the
Agent must still be added there, as for the Lists tools. From a conversation
shared with another organization, the tool refuses, so nothing from there is
carried into a new conversation. A DM counts as the app's own, unshared, when
Slack will not describe it without `im:read`, as the reading tools hold.

## Replies

Chickpea stores the opening message as the start of an Agent thread. A reply in
that thread reaches the Agent without a mention, as a reply in any Agent's
thread does. A top-level message in the group DM reaches it only when it
mentions the Agent.

## Installation and permissions

The tool needs the bot scope `mpim:write`. It is a feature scope: existing
installations keep working without it. Without it, the tool posts nothing and
tells the requester that a workspace Owner needs to update Chickpea's Slack
permissions; on a hosted installation the Owner does that from Chickpea
Admin, and a self-hosted owner updates the app's scopes and reinstalls.

Replies reach the Agent only when the app subscribes to the `message.mpim`
event, as every group DM answer does. Apps created before group DM support
lack that event and `mpim:history`.

Slack methods and scopes:

| Method | Scope | Use |
| --- | --- | --- |
| `users.info` | `users:read` | Check each person before anything is opened |
| `conversations.info` | `channels:read`, `groups:read`, `mpim:read`, `im:read` | Check that the current conversation is not shared with another organization |
| `conversations.open` with several users | `mpim:write` | Open the group DM |
| `chat.postMessage` with `username` and `icon_url` | `chat:write`, `chat:write.customize` | Post the opening message as the Agent |

A shared gateway already allows these methods; its app needs `mpim:write`.

## Limits and verification

One group DM per request. A content-free receipt keyed by the turn is written
before the opening message is posted. A post Slack did not confirm blocks any
further attempt in that request, so a retry never posts twice; a post Slack
refused, or a missing permission, leaves the request free to try again.
Receipts expire with their turn.

A refusal before anything is posted does not make the reply a task.
