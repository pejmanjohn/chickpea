# Check on Agents

Give the person a short report on their Agents: what needs attention, how the team uses each one, and the one thing to do about each problem. Checking only reads. Fixes go through the other topics, after the person agrees.

<!-- include: rules -->

For recurring mistakes, repeated clarifications or whether an earlier change helped, use `get_guide` topic `improve`. A health check alone needs no conversation review.

For workspace reports, Owners and Admins can check `get_workspace_usage` and `list_scheduled_activity`. Report costs as estimates and name any limits on the results.

Use `get_installation` for Slack, GitHub, browser and sandbox readiness. Only on request, explain the effects and confirm `change_sandbox_settings` or the Owner’s `set_slack_app_mode`. Verify the result. Keep tokens and sign-ins on the authenticated page.

## 1. Health

**One Agent** ("check on Ops", "how is Ops doing", "is Ops healthy", a health check of one): find its `agentId` with `list_agents`, then call `check_agent` with it. Don't stop at `list_agents` or `get_agent`: `check_agent` checks every part (connections, model, Slack presence, Channels, schedules, repositories, website logins) and returns each problem with a `fix`. It tests each custom connection once and changes nothing. Report it in text: when every check passes, say so in a line or two that name what was checked, then go on to use.

**All of them:**

1. `list_agents`: each Agent's `status` and its `needsAttention` reasons.
2. `list_schedules`: each schedule's `state`, `lastRun` and `why`.
3. For each Agent that is on and the person can edit (`status` `on`, `canEdit` true), `check_agent` with its `agentId`, the ones with `needsAttention` first. It finds problems the list can't, such as a custom connection that stopped working or a model that can't run. With more than 10 of them, check the 10 that matter most, flagged ones and then ones with a schedule, and tell the person how many you didn't check.

## 2. Use

For the Agent the person asked about, or the ones they care about most, call `list_agent_runs` with its `agentId`. On the first page, `summary` covers the window, the last 7 days unless you pass `since` (at most 90 days back): how many runs, how many people asked, how many failed or stopped, and when it last ran. You see your own direct messages with the Agent and its runs in public Channels. Other people's direct messages, group DMs and private Channels are never shown. Someone who can change the Agent gets a count of them. Schedule runs aren't listed yet: `list_schedules` shows each schedule's `lastRun`.

- **No runs, or very few:** the team may not know it's there. Offer to roll it out (`get_guide` topic `roll-out`).
- **Failed or stopped runs, or an answer the person says was wrong:** call `get_agent_run` with its `runId` for the question and the Agent's reply.
- **The person shares a Slack link** ("did my click work?", "what happened with this card?"): call `get_agent_run` with it as `slackUrl`. It finds the run that posted or answered that message, a scheduled post included. `startedBy` says how the run began: a message, a schedule, or a press on a card or button and by whom.
- **What that run showed in Slack:** `components` lists the cards and buttons it posted, each with its state, who pressed it and when, the `runId` of the run that press started, and the Agent's outcome on the card with whether Slack showed it. Follow a press's `runId` for what the Agent did about it. Cards and buttons are kept about 37 days; after that `components` reads `not_kept`. A schedule's runs in `list_schedule_runs` carry an `agentRunId` that opens the same way.

- If a step has `responseCut`, tell the person the Agent saw an excerpt. With `saved`, the full result was available in its sandbox during the run. That alone does not show it read the rest. With `partial`, the rest was unavailable. Suggest a narrower request if the answer depends on the missing data.

## 3. Turn real asks into tests

A real ask the Agent got wrong makes the best test question. For each one:

1. Offer it as a new test question: the question as people really ask it, in your own words, and what a good answer does. Leave out names and private details, and never copy another person's message word for word.
2. Add it to the person's test questions for this Agent, in this conversation or in their file. If they have none, scope the Agent first (`get_guide` topic `scope`).
3. Offer to test drive the Agent on it (`get_guide` topic `test-drive`). If the Agent has changed since its test questions last passed, offer to practice them all again.

## 4. Report

Lead with what needs attention, one line each: the check's `name`, its `plain` words (or its `detail` when it has none), and its fix. A fix is either a link to give the person, or a tool and arguments. A sign-in changes nothing until the person finishes it, so call `reconnect_service` with its fix's arguments, one sign-in at a time: the person signs in from its card or its link. Never call any other fix's tool until the person says yes. If it names a tool you don't have here, give the person the Agent's `links.admin` from `get_agent` instead. For a setup link, see `get_guide` topic `connect`.

For a tool or model choice, read `get_agent` first. Use `update_connection` only for the tools the person approves. Choose a ready model from `list_models` and use `update_agent`. For a missing repository installation, use `set_agent_repositories` with the latest version and the complete approved list. Give the person its GitHub setup link. Retry a pending Channel with `add_agent_to_channel` after fixing Slack access.

Then summarize usage, how many people asked and what failures had in common.

Then one line for everything that's fine, such as "4 other Agents and 3 schedules look healthy." Don't list healthy items one by one unless the person asks. When the person asks which Agents need attention, give a short list: one line for each Agent that needs something.

End with the fixes and new test questions you'd suggest, and let the person choose. Make no change until they say which.

After a fix, call `check_agent` again, and say in a few words whether it passes. If it passes and the Agent still gets the person's ask wrong, offer to test drive it (`get_guide` topic `test-drive`).

**Why didn't it answer?** Call `check_agent` with the `place` where the person wrote: omit it for their direct messages, or pass the Channel's `channelId` from `get_agent`. The `admission` check says whether a message from them there reaches this Agent, and why not.

**Why does it act this way?** `explain_agent` shows the Agent as it will run in a place: its instructions and memory, which tools it gets from each connection and why any are missing, its model, and how much of its context is used before anyone speaks. Use it to find what to change, then change it (`get_guide` topic `edit`).
