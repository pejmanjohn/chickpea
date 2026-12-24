# Schedule an Agent's work

A schedule makes an Agent post on its own, on a cadence, in a Slack Channel or in the person's own direct messages with it. Everyone in a Channel sees its posts, so be exact about where, when and what.

<!-- include: rules -->

## 1. What, where and when

1. Call `list_agents` and match the Agent. If no Agent does this job yet, offer to set one up first (`get_guide` topic `start`).
2. Call `list_schedules` with its `agentId` to see what it already runs. Don't create a second schedule that does the same thing; offer to change the existing one.
3. Settle three things, and ask only for what's missing:
   - **What** it does each time, in one or two sentences. If the person says how the post should read, such as its length or layout, that goes in the Agent's instructions or a skill, not the task, so a person who asks the Agent in Slack gets the same.
   - **Where** it posts: a Channel from `list_slack_channels`, or the person's own direct messages with the Agent, which only they see. In a Channel, the Agent has to answer in it; if it doesn't yet, offer to add it first.
   - **When**: the days and time, and the person's time zone.
4. If the work needs a service the Agent isn't connected to (see `get_agent`), set that up first (`get_guide` topic `connect`), or the scheduled run will fail.

## 2. Practice the task

Before you save a new schedule, or change what one does, practice its task once. Say so first, and that it uses the workspace's usage like one Slack message. Call `practice_agent` with `agentId` and the task as the question, such as "List invoices more than 30 days overdue in Stripe and post a summary with links." Then call `get_practice_run` with its `runToken` and `waitSeconds` `25` until it is answered or failed, calling again at once while it runs.

A practice run posts nothing. The Agent does the reading, Slack included, and says what it would post. Show the person that answer as a first look at its post, and say where the real post goes. Practice asks as a direct message does, not as the schedule runs, so it checks the work and the data, not the post's wording: once the schedule is saved, a preview shows the post itself. Practice reads Slack threads, channels, people, canvases and Lists as the person, and the scheduled run reads them as the person it runs as. Put the link of each Slack List it reads in the task.

A scheduled post can also carry cards and buttons. A practice answer and a preview show them in `components`, as Slack would show them: each card with its title, text and buttons, and a question, next steps or a form under the post. To try a button, call `practice_agent` with the result's `practiceId` and `press` (the card and button, or an option): the card settles as it would in Slack, and the Agent's reaction comes back as the next answer, with the outcome it would show on the card. When a real post asks a question, asks for a form, or has a button that opens no link, replies in its thread reach the Agent. When its task asks it to keep something, such as a dated snapshot to compare with next time, the scheduled run saves it to the Agent's memory. Practice doesn't: if the task needs that, or anything else in the run's `off` list, say that the first real post is the check for that part alone.

If the answer is wrong or is missing data, fix the Agent or its connection first with a test drive (`get_guide` topic `test-drive`). Its test question is what a person would ask for this post, such as "What's overdue in Stripe?", not the task. Save the schedule once the answer is right, or when the person says to save it as it is.

## 3. Show it and ask

To try posts on a card, pass `preview_schedule`’s `scheduleId` and `idempotencyKey` to `show_schedule_preview`. Each press uses a practice turn. Carry on.

Show the schedule in one short block before saving: the Agent, where it posts, the task, when it runs in plain words ("every Monday at 9:00 AM Pacific"), and whether it posts every time or only when something changed. Ask whether to save it.

<!-- include: schedule -->

After saving, give the next posting time (`list_schedules` shows `nextRun`). Before its first real run, offer to preview it: `preview_schedule` with its `scheduleId` runs it once now and shows the person privately what a run now would post, or why it would post nothing, with what it couldn't read in `gaps`. A preview posts nothing, and it uses the workspace's usage like a practice run. Only the person the schedule runs as can preview it. To fix how the post reads, change the Agent and preview again with a new `idempotencyKey` (`get_guide` topic `test-drive`). While its `status` is `running`, call it again with the same `scheduleId` and `idempotencyKey`. Once today's post exists, a run now replies under it. A scheduled run on a later day, or at a later time today, posts at the top level. After a real run, `list_schedule_runs` with its `scheduleId` shows what the run posted and the post's Slack link.

<!-- include: channels -->

<!-- include: confirm -->
