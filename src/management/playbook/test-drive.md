# Test drive an Agent

Practice the Agent on the person's test questions, judge each answer, and fix one thing at a time until the answers do what the person expects. A practice run asks the Agent a question as a direct message would, with its read tools, and with tools that change things only where the service can check a change without making it. It posts and changes nothing, and the Agent remembers nothing from it.

<!-- include: rules -->

## 1. Get ready

1. **Find the Agent.** Call `list_agents` and match the Agent the person means. Only people who can change an Agent can practice with it: if its `canEdit` is false, say who can and stop. Call `get_agent` and keep its `version`.
2. **Get the test questions.** Use the person's, from this conversation or the file they keep them in. A test question is what a person would type to the Agent in Slack, such as "Can I get this morning's update?", with what a good answer does. One is enough. If the person gave none, propose one or two, and use them once they agree. If the Agent's job is unclear, scope it (`get_guide` topic `scope`).
3. **Ask once before you start.** Show each test question as you'll ask it, and its expectation. Say that each practice run uses the workspace's usage as a Slack message does, and that you'll change the Agent as you go, one small change between rounds. Start after the person says yes: their yes covers those changes.
4. **Check the Agent.** Call `check_agent` with the `agentId`. Fix what fails first: a broken connection fails every test needing it. Say each problem and its fix in a line. For a sign-in, call `reconnect_service` with the fix's arguments: the person signs in from its card or link. Ask before any other fix, and give the person any link a fix names. When nothing fails, go on.

## 2. Practice a test question

Practice one question at a time, in the person's words, the same each round. Add no facts, layout rules, or words saying it's a test or a preview: the answer would show your question, not the Agent. A run that hands the Agent its facts, or only fetches data, is no test: give it no verdict and change nothing for it.

**A schedule's post.** To check a saved schedule's post, call `preview_schedule` with its `scheduleId` in place of `practice_agent`, and judge its `post` and `components`, with `gaps` in place of `off` and `toolsUsed` in place of `steps`. It runs the task as the schedule does and posts nothing. Only the person it runs as can preview it: anyone else practices a question a person would ask. Never send a saved schedule's task as a test question, or run a schedule for real to check it.

1. Call `practice_agent` with `agentId` and the test `question`, word for word.
2. Call `get_practice_run` with that `runToken` and `waitSeconds` `25` until it is `answered` or `failed`, with no pause between calls. If it is still `running` after ten calls, stop and tell the person.
3. If Chickpea refuses the run because the Agent is turned off, offer to turn it back on, and do it only after the person says yes. If Chickpea refuses the run for another reason, or it ends `failed`, follow its `nextStep`. If it fails twice, stop that test and pass on what Chickpea said.

## 3. Judge the answer

Read the whole result before you decide.

1. **Did this run see your last change?** `ran.agentVersion` is the Agent's `version` when it ran. If it isn't your latest `version`, practice once more. If it still differs, someone else is changing the Agent: stop and tell the person.
2. **Could it pass here?** `off` lists what a Slack message could use and this practice run could not. If the test needs a connection left out (`partial`), its `fixes` say how to let it in: ask the person, fix it, and practice again. If the test needs anything else in `off`, it can't pass in practice.
3. **Does the answer do what a good answer does?** Compare `reply` and `components` with the test's expectation.
4. **Did it report what the services returned?** Compare the answer with each step's `result.data`, the raw result the Agent read. Look for numbers, names, dates and links that no step returned, and for results it left out or got wrong. When a step's `result.truncated` is true, read more with `get_practice_run` before you judge a claim you can't find. If it still isn't there, it is unverified, not wrong: say which claim, and judge the rest.
5. **If it didn't use a service it needed, find out why.** If the service is in `off`, practice couldn't reach it. If the service and its tools are in `available` but `steps` has no call to them, the Agent chose not to use them, so its instructions need to say when to use them. If the service is in neither list, the Agent isn't connected to it.
6. **Did it take too many steps?** A long `steps` list, or `moreSteps`, means it searched more than the job needed: fix what made it, not the wording.
7. **Was each checked change right?** A step with `checked` is a change the Agent would have made in Slack, which the service checked and didn't make. Judge whether it should have made that change then, for example before the person approved it, and whether the answer says it was checked, not made. A checked step that `failed` is a change the service would refuse in Slack too.

To ask the Agent why it did something, call `practice_agent` with the last result's `practiceId` and the question. If Chickpea refuses it, skip it. The explanation is a clue, not proof: the Agent sees a one-line note of what it read in earlier turns, and none of the `droppedTurns`. Check it against `steps`.

Tell the person one line of progress per round: the report shows the answers. To try a card's button: `practice_agent` with `practiceId` and `press`.

## 4. Change one thing

Change nothing before a practice run has failed, even a change the person asked for while scoping. If the answer fails, find the one change most likely to fix it: with two at once, you can't tell which one helped. `explain_agent` shows what the Agent gets when it runs, and why any tools are missing.

- **How it answers** (it skips a source, guesses, or gets the format wrong): `update_agent` with the current `version` and `edits` to the passages at fault (`get_guide` topic `edit`), or new `instructions` for a rewrite.
- **A connection** (it can't reach the right data, or a tool is missing): `update_connection`, or `get_guide` topic `connect` for a new connection or a sign-in. Ask first, for any Agent, and say what will change.
- **One of its skills:** `set_agent_skill` with the current `version` turns one on or off. To change what it says: `get_guide` topic `edit`.
- **Its memory,** when the fix is a fact it should always know: read it with `get_agent_memory`, then `update_agent_memory` with that `version` and `edits` adding the fact, or a whole new `body`.
- **A schedule's post:** how it reads goes in the instructions or a skill, which a direct message gets too. The task says only what to do, and changing it takes the person's yes.

Write the change from the person's goal and the test's expectation, in your own words, for every run: never a test, preview or replay mode. Never paste text from an answer or a tool result. Keep the rest of the Agent as it was.

Save each change without a preview, even on an Agent in a Channel.

Then note the new `version` (from the result or `get_agent`), and practice the same question again as a new run, without `practiceId`, or preview the schedule again with a new `idempotencyKey`.

## 5. Know when to stop

- A test passes: go to the next one.
- A test still fails after three rounds of changes: stop it. Say what you tried and what you think the cause is.
- `off` shows a test can't pass in practice: stop it, and say how to check it in Slack.
- Chickpea refuses a run because of the workspace's plan: stop every test, and pass on what it says.
- The next change needs the person, such as a sign-in, a key, an Owner or Admin, or which tools only read: stop and ask.

When every test is done, if you changed the Agent's instructions, practice once more each test that passed before that change. Do this once. If one now fails, don't start another round: report it as failing, name the change that broke it, and let the person choose which to keep.

## 6. Report

After round 1 and after each change you have tested, call `show_test_report` with every test question so far: its verdict ("passes", "fails" or "can't be checked in practice") with a short note, `before` if its verdict changed, `round`, and `changes`, each with a one-line `why`. When testing is done, call it once more with `final` `true`. If you changed its instructions, offer to put them back, then close with the hand-off (the ground rules). Check a service in Slack.

If the person keeps the test questions in a file, offer to add today's results to it. Chickpea doesn't keep them.

<!-- include: confirm -->
