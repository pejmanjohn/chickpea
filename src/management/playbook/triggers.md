# Start an Agent when an event happens

Use an incoming webhook when another app should start the work. For a clock or recurring time, use the schedule guide instead. A connection an Agent can read does not mean the app can send events.

<!-- include: rules -->

## 1. Choose the app and event

Find the Agent with `list_agents`. Call `list_event_triggers` for its senders, existing triggers and usable connections. Follow nextAfter with after. Check for duplicates. If these tools are missing, say this server needs an update and point to the Agent's Triggers tab if available. If available is false, explain the limit. Never approximate an event with a schedule.

Ask only for missing choices. Start with the app, then the event. Use only a sender the server lists. Standard Webhooks requires that signing protocol. An arbitrary HTTP POST won't work.

- Find the closest entry in examples. Keep its types, conditions and grouping together. For GitHub merges, a closed pull request alone may be unmerged. Keep the merged flag check. For failed workflows keep the failure check. Group by the app's unique ID, since issue numbers repeat across repositories.
- Keep event names exact, including case. Confirm any wildcard or empty types list explicitly. Empty types accepts every event type. All conditions must hold. A negative comparison also accepts a missing field. Add an exists check if that would be wrong. Use null for groupBy to handle each event separately.

## 2. Check the rule and agree on the work

Resolve the destination with `list_slack_channels`. Both the person and the Agent must be in that Channel. Confirm the time zone, the task, when to stay quiet and exactly which connections it may use. Choose [] unless the task needs a listed account. It runs as the person setting it up. It can use the event, its instructions and skills, chosen connections and the web. It cannot read Slack history, memory, files, repositories or website logins. Never copy event content into standing instructions.

Granola and Attio send IDs. A notification can use those alone. To summarize a note or read a record, find the matching service in connections and confirm the account. If none is available, offer to connect it first. Tell the Agent to read only the item named by the event and say if it cannot open it.

Call `check_event_trigger` on an invented positive example and a close miss. Use a JSON string for event. GitHub and Sentry need the eventName value from examples. Linear needs a numeric webhookTimestamp. Attio accepts only event types ending in .created in its events array. Klaviyo uses a data array. The check reads only the first accepted event, so test each example separately. Check starts, each condition and grouping. This checks matching only. Never send credentials, actual deliveries or customer data. For a model-written example post, offer Admin's preview and explain it may incur usage.

Show one short proposal with the app, rule, grouping, task, Channel, time zone and accounts. Explain that matching events can use the workspace's model budget and post to the Channel. Wait for explicit agreement before saving or resuming. A request to improve an Agent's answers alone never authorizes a trigger.

## 3. Save and connect

Call `save_event_trigger` once with a fresh idempotencyKey. Reuse it only for an identical retry. A new trigger cannot receive events yet. Link to adminUrl when present. Tell the person to open the Agent's **Triggers** tab, choose **Set up** beside the named trigger, and follow the app's instructions there. Keep the address and signing secret or webhook password on those pages. Never ask the person to paste them here.

After the sender sends a test, read `list_event_triggers` with triggerId. Report connected, paused and what still needs attention separately. Connected means Chickpea heard from the sender. An active trigger can still skip work. Read the detail for lastRun. Only outcome posted confirms an Agent answer. A posted notice is separate. For skipped, explain the reason, such as a required task plan or a usage limit. If the outcome is missing or uncertain, say delivery is unverified. Check the actual Slack post when verifying delivery.

## 4. Change or pause a trigger

For an edit, read the full definition first. Preserve every unchanged field, including conditions and connections. Only the person it runs as can edit it. Explain that waiting events will use the updated task and permissions. Send triggerId and version. A new sender, Channel or time zone needs a new trigger. On a stale version, read again and confirm the revised proposal.

If an interrupted edit has no definition, never guess which accounts it should use. Retry only the identical request with its original key, or have the owner choose the connections again in Admin.

Before pausing, explain that Chickpea discards waiting events and ignores deliveries while paused. Resuming cannot recover them. Wait for agreement, then use `control_event_trigger` with the current version. Deletion and secret replacement happen in Admin.
