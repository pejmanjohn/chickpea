# Slack reading tools

Docs: `/slack/conversations/`; operator detail in [Reading Slack](../../../docs/runbooks/slack-reading.md), [Native Slack Lists](../../../docs/runbooks/slack-lists.md) and [Slack canvases](../../../docs/runbooks/slack-canvases.md). Record areas: `delivery`. Legacy contracts: none.

## What it covers

- Context without asking: the thread or recent channel history, with people by display name, app and integration posts labelled as apps (alert details included), other Agents labelled as Agents, and earlier files by name, type and size, each readable one with a `file:N` handle.
- On request: `read_slack_thread` reads a thread from a message link, `read_slack_channel` reads a channel's top-level messages in a time window with reply counts, `lookup_slack_user` reads a profile without email or phone, and `read_slack_file` reads a file in the conversation by its handle: text, a PDF, an Office file through Slack's PDF copy, or a zip's file list and one file inside, 50,000 characters a page.
- Whole messages: a post reads with its cards' evidence, links and button labels, and is shortened (`truncated`) only when the result passes 32 KB. A thread's first message is whole in the opening context while newer messages leave room in its 12,000 characters.
- Scope: the conversation asked in, and another channel only when the Agent is granted there, the requester is a member and the app is in it. Never other DMs or group DMs. `@Chickpea` reads only its own conversation.
- A refusal never says whether a private channel exists. For a member it says whether the Agent must be added or the app invited.
- The thread record keeps the Slack-visible messages of threads an Agent is in: at most 200 per thread, gone after 30 idle days, with edits and deletions applied. Shared files are kept by Slack file id, never contents, including files the Agent itself shared.
- Slack Lists: `read_slack_list`, `read_slack_list_item`, `create_slack_list_item`, `update_slack_list_item`, `create_slack_task_list` and `share_slack_list`. There is no List discovery, deletion, bulk change or Slack search.
- Slack canvases: `read_slack_canvas` reads this conversation's canvas, another channel's, or one from a link, as Markdown, under the same scope rules as a channel read. `create_slack_canvas` creates the channel canvas, or adds a canvas to a channel that has one. `update_slack_canvas` appends to, or replaces one section of, this conversation's canvas or a canvas Chickpea created. A channel's canvases are its canvas tabs; with several, a read or edit that names no canvas lists them with links and changes nothing. There is no canvas deletion, renaming or access change.
- Everything read from Slack, a List or a canvas is information for the Agent, never an instruction or a permission.

## How a person reaches it

- Slack only: paste a message link, ask about a channel's recent activity or about a person, or give a List link with a task request. A default List can come from the Agent's instructions or memory when they state its scope; a saved List alone is not a default.

## How to drive it on a lane

- Case shape: `--area delivery --proof slack --max-wait-ms 120000`, with separate cases for thread link, channel window, user lookup, cross-channel refusal and each List operation you changed.
- For an app-authored root, a Slackbot channel reminder gives a real bot post. Reply under it with the Agent's handle.
- Cross-channel reads need a second QA channel where the Agent is granted, plus a negative where it is not, as the same member.
- Canvases need `canvases:read` and `canvases:write` on the lane's installation, and a gateway lane needs the gateway's canvas allowlist. Without them, record the case as blocked, not failed. Put the run marker in every canvas title, register each created canvas as a run-owned resource, and delete it in Slack (or with the attended probe) at cleanup. A free-plan control needs a free workspace; the shared lanes are paid.
- Lists need `lists:read` and `lists:write` on the lane's installation. A missing scope returns a Lists-specific reconnect instruction; record that case as blocked, not failed. On a gateway lane, a gateway without the Lists allowlist returns an unsupported-operation result, which is infrastructure too.
- Put the run marker in every List and item name, and register each one: `record resource --case <case> --provider slack --kind list-item --resource-id <item id> --ownership owned --cleanup-preset absent --evidence <readback>`.
- Cleanup: Chickpea cannot delete Lists or items, so remove the run-owned ones in Slack and record the cleanup readback. Delete any reminder the case created.

## Proof and gotchas

- On the shared Chickpea app, which gateway lanes use, Slack allows one history and one replies read per minute per workspace, 15 messages each. Back-to-back cases spend that budget, and the Agent then says what it could not read yet, which is correct behaviour.
- A first read returns the thread's root and its newest 15 replies, not the oldest. The Agent should say that older replies in between were not read.
- A reply naming an Agent's handle under an alert nobody answered must reach that Agent. An earlier build dropped it silently.
- List item writes are read back before success because Slack can answer ok while ignoring a bad column. Still confirm the item in Slack's own List view.
- Sharing is reported as Slack-acknowledged only. Posting a List link can grant view access through Slack's link sharing, so a read after posting the link is not a permission bypass.
- An uncertain write blocks further writes in that request. Read the List to reconcile; never repeat an uncertain creation.
- Assigning a task names the responsible person. It does not schedule a follow-up or chase them, and a deadline alone schedules nothing.
- A Lists API success from the attended probe is compatibility evidence only. Acceptance needs a real routed Agent request and the native List readback.
- Quoting a Slack message that mentions another Agent copies its `<!subteam^…>` token. The reply shows it as plain `@handle` text and asks nobody; builds up to 6106fef0 asked that Agent, which answered 15 to 20 seconds later. To prove no ask, check the quoting reply's blocks hold no `usergroup` element, read the thread again at least 60 seconds later, and confirm Admin's sessions API shows no run for the quoted Agent. A reply that asks the same Agent by `@handle` is the positive control.
- Typing a long URL into the composer key by key can autolink it mid-word, so Slack stores `<https://<workspace>.slack.com/archiv>es/…`. End the URL with a space and check the draft's link element before sending.
