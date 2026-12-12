# Shared Slack gateway data handling and delivery recovery

Chickpea's optional shared Slack app removes the need to create and configure your own Slack app. That convenience puts a Chickpea-operated gateway between Slack and your deployment. This document states the privacy and delivery contract for that path.

The short version: **the shared gateway does not durably store Slack message or event bodies**. It verifies and routes them in memory. Your Cloudflare or Node deployment durably admits an event before the gateway acknowledges it, then removes the body as soon as processing completes or enters recovery. Slack remains the retry source during an outage.

Node receives shared-app deliveries over an outbound socket and stores its inbox
in the installation's SQLite state. Keep one process per state directory and
preserve that directory across restarts. The public HTTPS address is still used
for setup, sign-in, connector callbacks, and Admin links.

Node records which installation accepted each delivery. When that installation
is replaced or its binding is removed, pending deliveries enter recovery and
their bodies are scrubbed. Reauthorizing Slack replaces the active socket
immediately; ordinary socket renewal keeps the same installation authority.

## What is stored

Outbound file bytes do not pass through the gateway. Your deployment asks the
gateway for Slack's pre-signed upload ticket (a file ID and upload URL for an
exact byte length, up to Slack's 1 GB limit), sends the bytes to Slack itself, and asks the
gateway to complete the file. The gateway sees the filename, length, and ticket
in transient memory and retains none of them. A gateway version without upload
tickets falls back to carrying the file as base64 inside the signed JSON
request, whose 1 MiB limit keeps such files below 700 KiB.

| Location | Data | Retention |
|---|---|---|
| Shared gateway request handling | The Slack request body in transient process memory while the signature is checked, the event is routed, and the deployment receipt is awaited. | Not written to Durable Object storage, KV, R2, logs, or analytics. A live delivery receipt times out after 2 seconds. |
| Shared gateway installation state | Workspace, app, bot, installer, deployment, and binding identifiers; encrypted Slack installation tokens; granted scopes; health and delivery metadata, including encrypted per-binding HTTP signing keys and route revisions. | Until the workspace disconnects or Slack revokes the installation, subject to operational backup retention. This state contains credentials and identifiers, not message bodies. |
| Shared gateway retry-notice suppression | Workspace and channel identifiers for 5 minutes, plus Slack `event_id` for 25 hours. | Content-free records expire logically at those times and are removed by scheduled cleanup. They prevent duplicate offline notices. |
| Your deployment's inbox | The event envelope required to process a delivery, in your Cloudflare Durable Object state or Node SQLite state. | Usually until processing completes. It is scrubbed immediately on completion, after the retry limit, or when recovery is required. Active deliveries expire after 7 days and are scrubbed by the next cleanup while the deployment is running. A stopped Node process cannot erase data on disk. |
| Your deployment's deduplication record | Delivery ID, binding and workspace IDs, event kind, status, attempt count, timestamps, and a bounded reason code. No event or message body. | 48 hours after the row becomes terminal. Up to 1,000,000 protected rows are retained; if that bound is full, Chickpea rejects new admission instead of deleting an unexpired deduplication record. |
| Your deployment's thread record | For each Slack thread an Agent is part of: the Slack-visible messages posted there (people, including guests; other apps and alert bots; Agents), each with its author's Slack user or app id, an app's posting name, the names, types, and sizes of shared files, and the Slack file ids of shared files. Never file contents. For each web chat with an Agent in Admin: the person's messages and the Agent's replies, with the person's Slack user id. Slack sees none of them. Nothing is kept for threads or channels no Agent is part of. | At most 200 messages per thread, the oldest dropped first; the thread's first message is kept. A thread with no new messages for 30 days is no longer read. It is deleted by the next cleanup, which runs when the thread record is next read or written, so on a deployment that does neither the copy stays on disk until then. In a Slack thread, Slack edits replace a stored message and Slack deletions remove it. |
| Your deployment's web chat conversations | For each person's chat with an Agent in Admin: the conversation the panel shows. That is the person's messages and the Agent's replies, with their cards, a form that is open, and the working status, the files and images the person or Agent attached (their contents, names, types, and sizes; at most 8 MB a file, 64 MB a conversation, and 1 GB or 10,000 files for all of a deployment's web chats together, each file counted with a fixed allowance for the records that hold it), the Agent's name and picture, and the person's Slack user id. It is never sent to Slack or to the gateway. A file downloads only to the person whose chat it is, from Admin. | Until the person presses **New chat**, their membership is removed, or the Agent is deleted. Each of those deletes the conversation, its files included, in the same write. An upload or Agent file that was never shared becomes eligible for deletion when it is a day old, and cleanup deletes it after that, oldest first. Cleanup is part of the deployment's maintenance, which runs about every minute while the deployment is running. One run deletes up to 1,000 such files, in batches of 25, so a backlog is deleted over the runs that follow and not at one moment. A maintenance run that fails or runs out of time deletes fewer, and a stopped Node process cannot erase data on disk. Archiving an Agent does not. A marker with the ended conversation's id and time, and no text, is kept so that work still running cannot write it back. The ended conversation's own row is kept too, with no message: it holds the person's membership id, their Slack user id, and the Agent's id. The first answer to a button press, Stop, or New chat is recorded with no text, read for at most a day, and removed by the next such action after that. |
| Operational logs | Bounded reason codes and retry numbers, such as `session_missing` or `receipt_timeout`. | Controlled by the operator's log-retention policy. Message text, event envelopes, message-derived Slack fields, tool inputs and outputs, raw errors, and exception text are not part of the gateway delivery logs. |

Chickpea's normal transcript, memory, and run retention inside your deployment are separate product features. They follow the settings of the infrastructure you operate; the gateway does not receive a copy of that stored state.

### Web chat in Admin

A web chat is a DM with an Agent, drawn in Admin. Its messages travel between the browser and your deployment, and from there to the model provider you chose, as a DM's do. On Cloudflare they can also go to Cloudflare Workers AI, as [Message classification on Cloudflare](#message-classification-on-cloudflare) describes. They do not go to Slack or to the gateway. A turn in a web chat still makes the Slack reads a DM turn makes, such as who the person is and which Channels the Agent is in, and on the shared app those reads go through the gateway like any other. They carry Slack ids. They never carry the web chat's messages or its id.

You can attach one file per message. Chickpea reads it as it would a DM attachment. The model provider may receive file content, and the Agent’s working records can include the analysis. Slack and the shared gateway receive no file bytes. For Office documents, export a PDF first. Web chat cannot use Slack’s document conversion.

A web chat turn posts none of the chat's messages to Slack. Two things it causes can still be sent there. One is what the person asks for that lives in Slack, such as a schedule that posts in their Slack DM. The other is a usage or credit notice that Chickpea sends to the workspace's Owners in Slack when the turn's usage calls for one. Neither quotes the chat.

A form the person has open in a web chat is kept as the form alone, with nothing they have typed into it. What they submit becomes their answer in the chat, as it does in a DM. A key typed into the Add key form is the exception: it goes to the connection it is for, is checked with one request to that service, and is stored as the connection's key, exactly as a key given in Slack's form is. It is not kept in the chat, in the form, in a log, or in the record of the button press.

Deleting the conversation deletes what the panel shows. The Agent's working records of the chat are kept as they are for a Slack DM, including:

- the thread record above, the Agent's transcript, run history, and usage
- the text of each run, in the work ledger, for 30 days by default
- the cards the Agent or Chickpea posted in the chat, with the question, form, or buttons each one shows
- a change the Agent proposed, with its text, and the Agent's change history
- the request the person typed, kept word for word with a schedule made or approved from the chat. It decides what the schedule's runs may do. It is quoted nowhere: the schedule's detail in Slack says only that it was asked for in a web chat, and Admin's schedule history shows none of its words
- screenshots and recordings from a browser step
- an image the Agent generated, in a private cache for up to 24 hours, so it can be sent again without being generated again

Slack DM approvals also stay private. Schedule history and Slack detail hide the typed request and its hash for older saves whose origin is uncertain.

What the Agent saved to memory stays, as it does after a DM. On Chickpea Cloud, a workspace with "Help improve Chickpea" on has its web chats captured as its DMs are.

### Message classification on Cloudflare

On a Cloudflare deployment whose Worker has the Workers AI binding, which the shipped configuration includes, Chickpea asks a Cloudflare Workers AI model (`@cf/cloudflare/clef`) what kind of message it received before the Agent answers: whether it calls for a reply or for longer work, and whether it asks to change how Agents are set up. This applies to Slack DMs, @-mentions, thread replies, and web chats alike.

- **When.** For a message Chickpea has admitted for an Agent, unless it is a fixed command, matches a fixed shortcut, or is a retry of a turn already judged. Each judgment makes two Workers AI requests, and when the Agent's own model is usable it also asks that model to classify the message alongside them. A Slack turn can make that pair early, on its first message, before Chickpea checks at run time that the Agent may still post there, so a message can be classified even when no reply follows. It can make a second pair that replaces the first when follow-ups change the request before the Agent starts. A web chat message is sent only after the chat rule has passed for its person.
- **What.** The whole current request: the text of the message and of any follow-ups from the same person that Chickpea folded into it, the Agent's instructions, the kind of event, and whether work is already running in the thread. No earlier history of the thread and no file. Chickpea adds no Slack or Chickpea id of its own, but an id typed in the request or written in the Agent's instructions travels as part of that text.
- **Reactions.** A reaction to a message in an Agent's Slack thread is not sent to Workers AI. When no shortcut applies, the Agent's own model judges it, given the message reacted to, the recent messages of the thread with their Slack author ids, and a short description that includes the reacted-to message's timestamp.
- **Where.** Through the binding, in your own Cloudflare account, whichever model provider the Agent uses. An Agent pinned to Anthropic or OpenAI still has its messages classified this way.

A Node deployment, and a Worker without the binding, make no such request: the Agent's own model provider judges the message.

## How delivery recovery works

1. Slack sends an Events API request to the shared gateway.
2. The gateway verifies the Slack signature and forwards the event using the bound deployment's selected transport. Cloudflare installations on supported `workers.dev` endpoints use authenticated HTTP; Node installations use an outbound socket.
3. The deployment writes the delivery to its own durable inbox before returning `accepted` or `duplicate`. Processing happens after admission, so model latency does not hold up the receipt.
4. Only then does the gateway acknowledge the request to Slack. Concurrent retries for the same delivery share the same pending receipt.
5. If the selected transport is unavailable, the receipt times out, or admission is rejected, the gateway returns a failure. It does not acknowledge and discard the event.
6. Slack performs its normal retries. By default, Slack does not deliver events that are more than two hours late. When the shared Slack app's **Delayed Events** setting is enabled, events remain eligible regardless of age and Slack follows the ordinary retries with hourly retries for 24 hours. Slack describes the Events API as best effort. This gives Chickpea a 24-hour recovery window, not an exactly-once guarantee.
7. The deployment deduplicates by Slack's event identity. A retry can therefore recover a missed event without creating another inbox delivery. Processing and external side effects have their own recovery boundaries; this does not promise exactly-once Slack replies after every possible crash.

Slack owns the event while it is waiting to retry. Slack's storage and deletion practices are governed by the workspace's Slack plan, settings, and Slack's own policies; Chickpea does not copy that waiting event into a gateway queue.

Delayed Events applies to Events API deliveries, including message events. Slack interactivity requests have different retry behavior and are not covered by this 24-hour recovery window.

Slack documents both the ordinary and delayed retry behavior in [The Events API](https://docs.slack.dev/apis/events-api/).

## Connection handoff and visible health

The deployment renews its outbound gateway connection before the old connection is retired. The gateway makes the authenticated successor delivery-capable, demotes the predecessor, and then closes it. If the candidate fails before it is ready, the predecessor remains active; if the predecessor has already disappeared, one ordinary reconnect resumes.

HTTP setup proves endpoint and key possession before marking the connection ready. Socket installations retain their live session/version checks. Registration is recoverable after a lost response; it does not change Slack OAuth grants. See [HTTP delivery](runbooks/gateway-http-delivery.md) for migration and verification boundaries. On a late Slack retry, Chickpea may post one content-neutral offline notice, suppressed once per channel for 5 minutes and once per event for 25 hours.

## Choosing the privacy boundary

- **Shared Slack app on Cloudflare or Node:** Chickpea operates the credential and routing gateway under the contract above. This is the easiest setup and preserves recovery without a durable gateway message queue.
- **Your own Slack app:** Slack sends requests directly to your deployment. The shared gateway and its installation state are absent from the path. This is the strongest infrastructure-isolation option and requires you to configure and operate the Slack app.

In either lane, model traffic and durable Agent state remain in the deployment and provider accounts you selected.

## Release and acceptance checklist

Code deployment alone does not enable Slack's delayed retry policy. Before treating the shared lane as outage-tolerant:

1. In the shared Slack app settings, open **Event Subscriptions** and enable **Delayed Events**.
2. Run compatible gateway and Chickpea revisions. Node requires a release with durable inbox support.
3. Confirm Admin reports the shared Slack connection as **Connected** with healthy inbound delivery.
4. Send a disposable DM while the deployment receiver is intentionally unavailable for longer than Slack's ordinary retry sequence.
5. Restore the receiver, capture the actual `x-slack-retry-num` values on the delayed attempt, and verify exactly one Agent run and one reply for the original Slack `event_id`.
6. Verify the gateway logs contain only bounded reason codes and retry numbers, and that gateway storage contains no request body or message text.
7. Verify the deployment inbox has scrubbed the terminal payload and retained only the content-free deduplication row.

Until Delayed Events is enabled and this canary passes against the routed production app, the 24-hour recovery path is not proven live.
