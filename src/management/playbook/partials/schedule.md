### Save the schedule

Save it only after the person says yes. Call `save_schedule` with:

- `agentId`: the Agent that does the work.
- `channelId`: the Channel it posts in, from `list_slack_channels`. Or, in place of `channelId`, `dm: "me"` for the person's own direct messages with the Agent.
- `name`: a short title, such as "Monday invoice chase". `description`: one sentence on what it's for.
- `task`: what the Agent does each time, written as a request to it, such as "List invoices more than 30 days overdue in Stripe and post a summary with links."
- `when`: exactly one of `{ "cron": "0 9 * * 1" }` for a repeating time (minute, hour, day of month, month, day of week), `{ "once": "2026-11-20T09:00" }` for one local time, or `{ "inMinutes": 30 }` for a delay.
- `timezone`: an IANA name such as `America/Los_Angeles`. Ask for it if you don't know it, and never guess from the server.
- `post`: `always` to post every time, or `when_changed` to post only when the result changed.
- `requiredConnections`: the `connectionId` of each connection in `get_agent` that the task uses, or `[]` for none. Chickpea checks them against the person saving the schedule: they can't be another person's own connections.

**In direct messages.** With `dm: "me"`, the Agent starts a thread in the person's own direct messages with it as soon as the schedule is saved. Its first message says it will post the schedule there, and every run posts in that thread, which only the person sees. A schedule can't post in anyone else's direct messages.

To change a schedule, send its `scheduleId` and `version` from `list_schedules` with the full new settings. `{ "keep": true }` as `when` keeps its timing. Leaving out `description` keeps it, and `""` clears it. When the task changes, send `requiredConnections` again: start from the ones `list_schedules` returns for it, and add or drop only what the new task changes. An id there that `get_agent` doesn't list is a connection you can't use, usually another person's own. Only that person can save a new task that uses it. To change the task yourself, `take_over_schedule` with your own `requiredConnections` first, so the schedule runs as you. For a direct-message schedule (`where.kind` `dm`), leave `channelId` out. A schedule keeps where it posts: to move one, create a new schedule and delete the old one.

- **Pause or turn off:** `pause_schedule` with `scheduleId` and `version`. Add `turnOff` `true` to turn it off. `resume_schedule` with `scheduleId` and its `version` from `list_schedules` starts it again.
- **Run it now:** `run_schedule_now` with `scheduleId` posts right away and can't be taken back, so ask first. To see what it would post, preview it instead.
- **Delete:** `delete_schedule` with `scheduleId` and `version`. Chickpea asks first (below).
