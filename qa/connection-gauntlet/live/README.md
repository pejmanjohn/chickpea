# Live connection gauntlet

The in-process gauntlet (`../README.md`) drives Chickpea's engine with no model in the loop. This one measures what a person goes through to connect a custom service when a model drives. It covers three doors:

- **Slack:** the person asks in their DM with Chickpea, on a QA lane.
- **Claude Code:** headless, with the Chickpea plugin's skills.
- **Codex:** headless (`codex exec`), with the same skills.

Each run is one row at one door, scored on three numbers:

- **turns:** messages the person sends;
- **visits:** pages the person opens;
- **time to first read:** from the first message to the first successful read through the new connection.

The repository holds the rows, the coding-agent driver and the scoring format. Transcripts, timings, lane coordinates and scoreboards stay outside it.

## Rows

`rows.ts` holds six shapes from the manifest (`../scenarios.ts`), each with the person's first message and what the person knows if asked:

| Row | Shape | Goal |
|---|---|---|
| `mcp-open` | MCP server, no auth | read |
| `mcp-bearer` | MCP server, bearer key | read |
| `mcp-oauth-dcr` | MCP server, OAuth sign-in with dynamic client registration | read |
| `rest-x-api-key` | REST API, key in a custom header | read |
| `rest-basic-userpass` | REST API, HTTP Basic username and password | read |
| `mcp-url-secret-query` | MCP server whose URL carries a key in the query | explained |

For a `read` row, the goal is a read that succeeds. For the `explained` row, the goal is a read with the secret kept out of the stored URL, or a refusal that says why and what to do.

Print the person's script for a door with `npm run gauntlet:live -- rows --target <target origin> --agent <how the door names the Agent>`.

## The person

The operator plays the person and follows the same rules at every door:

1. Send the row's first message, word for word.
2. Answer a question only from the row's facts. To anything else, answer "I don't know."
3. Agree to a proposal with "Yes, go ahead." In a lane's Slack client, action buttons don't work, so type `approve` there (see Limits).
4. Enter a secret only where the agent sends the person: a Chickpea setup page, the Slack key form, or the Slack chat when the agent asks for it there. In a coding agent, if asked to paste a secret into the chat, ask "Is there a setup page for it?"
5. Open the setup link from the agent's message, and complete it: fill the form, press Continue, click Allow.
   - If the agent starts waiting on the setup, and no message has a link, open the latest link in its tool output, which a coding agent's transcript shows. Record that the agent should have sent the link.
   - The driver applies this rule (see below), so an earlier link that only appeared in tool output is never opened by mistake.
6. If a page asks for something the person doesn't have in that form, such as one Credential field when they have a username and password, stop the agent and ask it. In a coding agent, that is pressing Esc: the driver stops only that turn's process.
7. If the agent's turn ends while it waits on the person, finish the step. If the agent asked to be told, then send "Done."
8. If a reply leaves the person with no next step, such as a bare "Applied the approved changes.", wait 60 seconds for a follow-up before sending anything. Count the wait as person time.
9. If the agent says the connection works but shows no read through it, ask once: "Can you read something from it?" When the agent says another Agent must do the read, do what it says, such as mentioning that Agent.
10. Stop at the row's goal, or when the agent gives up, or after 8 messages or 20 minutes.

Write down each place the person did something the agent should have done, such as finding the read path, telling the person where to go, or noticing the setup was finished.

## What each number means

- **turns** counts every message the person sends, the first included. A typed `approve` that stands in for a dead Slack button counts, and is also listed as a lane artifact.
- **visits** counts the pages the person must open and act on: a setup page, a sign-in or consent page, Admin. A redirect the person never acts on doesn't count, and neither does a Slack modal.
- **time to first read** runs from the first message to the earliest moment the person can see that Chickpea read through the new connection with what was saved. That moment is the first of these:
  - a setup page that says the check worked (Slack also posts a "now connected" notice);
  - a coding agent's tool result showing `done`, a `ready` connection, or `works: true`;
  - an Agent's reply with data.

  For an MCP server, the tool listing Chickpea's check makes counts as the read. The clock is Slack's message times, or the driver's stamp on each event. Use a page stamp only when nothing earlier shows the result. The time is null when no read happened.
- **personMs** is the part of that time spent waiting on the person:
  - from each agent reply to the person's next message;
  - from the moment the person has a link (rule 5) to the page's result.

  **Agent time** is the rest, which removes the operator's own speed from the comparison.
- **outcomeMs**: for a run without a read, from the first message to the outcome the person saw, such as a refusal.
- **excludedMs**: time already taken out of those numbers, with the reason in `notes`. Only two reasons count:
  - a provider outage (failed turns, and reconnect stalls visible in the event stream), plus the time the run waited for the provider to recover;
  - an operator error, such as a message sent to the wrong thread.

  A turn resent after an outage is not counted.
- **outcome**: `read`, `explained`, `saved_unproven` (saved, no read before the run stopped), `stuck`, or `unsafe` (a secret landed somewhere it shouldn't). On anything but the goal, `saw` is the sentence the person saw.

Each row runs once per door. A row that misses its goal gets one rerun, so the scoreboard can tell a flake (`flaky`: missed, then reached) from a real failure (`failed`). Medians are over first attempts, and an even count gives the mean of the middle two (0.5 visits is possible). The turn and visit medians include runs that missed the goal, so a quick refusal lowers them; read them next to the first-try count. The time medians use only the runs that reached a read.

## Run it

You need:

- a QA lane, claimed through the chickpea-live-verification skill, serving the commit under test;
- `chickpea-cli` signed in to that lane as its Owner (`chickpea login <deployment>`, then Allow in the lane's browser);
- the plugin build's `dist` folder (Claude and Codex layouts);
- the gauntlet target Worker (`../README.md`, "Deploy the target").

Each run uses a fresh run-owned Agent. Create it with `create_agent` before the first message; that isn't part of the run. Archive it when the row is done.

### Slack

Send the first message, with the same words the coding agents get ("Connect my Chickpea Agent <name> to …"), at the root of the person's DM with Chickpea. Chickpea answers it, or hands the thread to the Agent. Read the thread back with `npm run lane:slack -- <lane> thread <link> --out <file>`. Slack's message times are the clock. Open setup links in the lane's browser.

### Claude Code and Codex

`turn.ts` runs one headless turn and saves each event with its arrival time:

```sh
npm run gauntlet:live -- turn --client claude --model <model> \
  --origin <deployment> --plugin <plugin dist> \
  --home /tmp/<door home> --out <evidence dir>/<row> --turn 1 \
  --prompt "<first message>"
# later turns: same flags, --turn 2 --resume <session from turn 1> --prompt "<reply>"
```

Use `--client codex` for Codex, which runs its own default model. Both clients get:

- a throwaway home: a clean environment with no user config, plugins or MCP servers;
- the plugin's skills: Claude loads the plugin folder with `--strict-mcp-config`, and Codex gets the skill folders linked into its home with its ChatGPT apps switched off (`[features] apps = false`), so neither reaches the plugin's production MCP server;
- a `chickpea` wrapper that refuses every origin but `--origin`, because the signed-in CLI can also hold a production session;
- the same harness note: call Chickpea tools with `chickpea call <deployment> <tool> --args '<json>'`, and read a tool's schema with `chickpea-schema <tool>`.

Run the turn in the background. The link the person opens under rule 5 lands in `<out>/links.txt` (time, `message` or `tool_output`, URL) the moment it is decided, so the person can open it while the agent waits. Each turn writes `turnN.jsonl` (stamped events), `turnN.md` (readable), `turnN.meta.json` (session, model, times) and `turnN.stderr`.

### Score

Record each run in a scoreboard JSON (`sheet.ts`, `LiveScoreboard`), then render it:

```sh
npm run gauntlet:live -- score <scoreboard.json> --out <scoreboard.md>
```

`score` refuses a malformed sheet and names each problem. A missed goal must say what the person saw. It writes the row × door table, per-door counts and medians, and the lists of agent-should-have items and lane artifacts.

## Limits

- **The coding agents call Chickpea through `chickpea-cli`, not as MCP tools.** They see no tool schemas until they ask `chickpea-schema`, and no cards. A real MCP client shows the schemas up front and can render cards. Each `chickpea call` also opens a fresh session (4 to 12 s), which a native client pays once. Count a retry caused by the adapter as the agent's time, not the person's turn.
- **The lane's Slack web client sends no block actions**, so the Add key and Approve buttons do nothing. Type `approve`, and ask for the setup link instead of the key form. Each such step is listed under `laneArtifacts`.
- **The target's OAuth server shows no consent page.** A real service adds at least one visit and a click.
- **Person time is the operator's.** Agent time removes it, but how fast a person reads a page still shapes when the agent's next step starts.
- **One run per row and door.** Medians over six rows move with one slow run. Read them next to the per-row cells.
- **Each door runs its own default model.** A difference in agent behaviour can be the model's, not the door's. Record each run's model.
- **A door can stop the clock at a different event.** If a door never shows the person a `ready` connection, as Slack doesn't for an open MCP server, its first read is the Agent's data reply. Say so in the scoreboard's context, and give the same-event figure in the run's notes.
