# Agent recipes

An Agent recipe is a link that sets up one Agent in the visitor's own
workspace. The page behind the link shows what the Agent does, asks a few
questions, and creates the Agent with the answers filled in. One link works
for one person or for everyone who finds it. Each person gets their own Agent.

The program's risk class is T4. It adds a public page that signed-out people
read, and it sends new people through sign-up. Parts of the code are T3 work,
which covers stored data, an authorization boundary, and a host handoff. This
note is the design review that T4 requires before code.

Two adversarial reviews by different model families read the first draft
against the code. This revision answers them. The table in
[Review findings and resolutions](#review-findings-and-resolutions) lists
every finding and where it is resolved. Six things changed the most.

- The authoring MCP no longer shares a sign-in with the management MCP, and it
  can no longer publish.
- Publishing happens only in the browser, on the exact document the operator
  reviewed.
- Create executes only what the visitor reviewed.
- The page states what an account allows only from what Chickpea enforces.
- Schedules wait on the Agent as stored setup, and only the creator starts
  them.
- The step that connects accounts moved from the recipe page to the Agent's
  page.

The first version runs on Chickpea Cloud only. Cloud stores recipes and serves
the page. Core owns the recipe document, its checks, the creation of the
Agent, and the setup that waits on the Agent. A companion note in the Cloud
repository covers the hosted parts. This note states the behavior that both
sides must keep.

## What a recipe is and who it is for

A recipe holds one Agent's setup and the page that presents it. The setup is
the Agent's instructions, skills, schedules, and the services it needs. The
page is a title, a short description, sample Slack posts, and questions.

Three kinds of people meet a recipe.

- The operator writes it. In the first version, operators are the people who
  run Chickpea Cloud.
- A visitor opens the link. A visitor may be signed out, may have a Chickpea
  workspace already, or may be new to Chickpea.
- A member who presses Create owns the new Agent. From then on it is an
  ordinary Agent in their workspace.

A recipe is a general tool. It names no recipient and carries no personal
note. The document has no field for either. The operator writes the
description for anyone who might read it. The page fits itself to a visitor
only after they sign in, and only from their own workspace.

A link has no use limit and no expiry. It works until the operator turns it
off. The same URL works again when the operator publishes it again.

## Who authors a recipe

The operator authors a recipe from an AI client through a second MCP server
named "Chickpea Recipes". The host serves it apart from the management MCP.

| Tool | Purpose |
| --- | --- |
| `create_recipe` | Save a draft from a document |
| `update_recipe` | Replace or patch the working copy |
| `get_recipe` | Read the working copy, state, counts, problems, and review link |
| `list_recipes` | List each recipe's title, state, and counts |
| `turn_off_recipe` | Move a live recipe to off, at the same URL |

There is no publish tool and no delete tool. Every write names the version it
read. A draft saves with a list of problems.

### A working copy and a published copy

A recipe has a working copy. Once published, it also has a published copy.

- The MCP and the browser's text edits change only the working copy.
- Visitors get only the published copy.
- Publish replaces the published copy with the working copy. It is the one
  action that changes what a visitor gets, and it exists only in the browser.

This removes the first draft's confirmation tokens and its split between
structural and text changes. An AI client cannot change a live recipe by any
sequence of calls. It can prepare a change and give the operator the link.

### Publishing is confirmed in the browser

The operator opens the recipe's own link while signed in and sees the
visitor's page with a review bar above it. Publish in the bar opens a
confirmation page. That page shows three things.

- The signed-out cover, exactly as a stranger will get it.
- Everything that will run, which is the instructions, every skill, every
  schedule's task and timing, and the accounts.
- When the recipe is already live, what differs from the published copy.

The confirmation is bound to five values. They are the operator's account,
the recipe, the version the page read, the action, and the digest of the
working copy that the page showed. The host recomputes the digest when the
operator confirms. It publishes in one conditional write, and it records the
audit entry in the same transaction. If any value differs, nothing changes
and the page reloads. Publish refuses while any problem is an error. Every
publish alerts the operators, the first one and each later one.

Only the operator's own sign-in can confirm. A session that began as support
access to a workspace is never an operator session for recipes, even when the
account it acts as is an operator's.

The bar also edits text in a form, shows the link in a field the operator can
copy, and turns the link off. Admin gets no recipes tab and no navigation
entry.

### How the recipes MCP authenticates

The first draft reused the management MCP's OAuth sign-in. Both reviewers
showed why that fails. A token issued for the management MCP would also work
at the recipes endpoint, so every client the operator had ever connected to
ordinary Chickpea would hold recipe authority without being asked. A token
issued during support access could not be told apart from the operator's own.

Three designs were weighed.

| Design | Result |
| --- | --- |
| A second OAuth resource and audience with its own consent | Sound, but it changes the public sign-in that every customer's client uses, to serve a handful of operators |
| A dedicated recipe credential that the host issues to one operator | Chosen |
| Sign-in through the operator's browser session for every call | Not possible for a remote AI client |

The recipes MCP accepts only a dedicated credential. The host creates it for
one operator account through an operator command, stores only its digest, and
can revoke it. It expires. It is valid at the recipes endpoint and nowhere
else. No OAuth token of any audience is accepted there, so a management MCP
token carries no recipe authority, and a support session cannot produce one.
A request without a valid credential gets not found, as an unknown path does.

This needs no change to Core's sign-in. The first draft's Core export for
bearer logins at a second path is withdrawn.

The credential can only draft. A client that leaks it can read and change
working copies and can turn a link off. It cannot publish, and it cannot
change what a visitor gets.

The operator's client must send the credential as a request header. That must
be probed for each client before the Cloud MCP is built.

| Client | What is known | Probe |
| --- | --- | --- |
| Claude Code | Its HTTP MCP servers take custom headers | Connect and call one tool |
| Codex | Its HTTP MCP servers take a bearer token from the environment | Connect and call one tool |
| ChatGPT | Its connectors may accept only OAuth or no sign-in | Try a fixed header. If it fails, ChatGPT is not an authoring client in the first version |

A client that cannot send a header does not justify the OAuth design by
itself. If authoring from that client matters later, a second audience gets
its own design note.

### Why the tools are not on the public management MCP

The public management MCP only adds. Every tool that ships becomes part of the
floor that `tests/management-mcp-surface-superset.test.ts` holds against
`tests/fixtures/mcp-v5/directory-1.0.json`. A recipe tool that shipped there
could never lose a field or narrow an input. The recipe document is new, and
nobody has used it yet, so it will change.

Every client of the public MCP sees every tool. A tool's visibility there is
`'model'` or `'app'` (`McpToolVisibility` in
`src/management/mcp-v5/conventions.ts`). No setting shows a tool to one
account and hides it from the rest.

A separate server on the host avoids both problems. Nothing is added to Core's
public surface. If recipes later open to more authors, a new design note
decides which tools move to the public MCP.

The operator still uses the public MCP while authoring. `propose_agent`
drafts an Agent and `export_agents` copies an existing one. The AI client then
turns that into a recipe document and calls `create_recipe`. A recipe written
from an export or from notes may hold details of a real workspace. The publish
confirmation is where the operator checks that it does not.

## The recipe document

Core owns the schema, the validator, a pure compile function, and the digest
functions. They live in a new module, `src/management/agent-recipe.ts`.
Nothing in that module is mounted on the MCP surface. The host imports it.

The first draft embedded the workspace recipe that `export_agents` writes.
That schema allows a model name, a disabled Agent, a wider edit policy, MCP
and API hosts, repositories, and imported skills
(`workspaceRecipeSchema` in `src/management/recipes.ts`). A recipe must refuse
each of those. The document now has its own Agent object that cannot say them.

```ts
type AgentRecipe = {
  schemaVersion: 1;
  agent: AgentSetup;
  handle: string;
  avatar: AvatarName;          // one of DEFAULT_AGENT_AVATAR_NAMES
  schedules: Schedule[];       // at most 5
  cover: Cover;
  connections: Connection[];   // at most 5
  questions: Question[];       // at most 12
  samples: Sample[];           // at most 4
};
type AgentSetup = { name: string; description?: string; instructions: string;
  skills: { name: string; description?: string; body: string }[] };
type Schedule = { id: string; name: string; task: string; cron: string;
  post: 'always' | 'when_changed'; services: string[] };
type Cover = { title: string; description: string; does: string[] };
type Connection = { service: string; required: boolean };
type Question = { id: string; label: string; hint?: string } & (
  | { kind: 'text'; default?: string; target: Placeholder }
  | { kind: 'number'; min: number; max: number; step?: number;
      unit?: 'currency' | 'percent'; default: number; target: Placeholder }
  | { kind: 'choice'; options: { id: string; label: string; value: string }[];
      default: string; target: Placeholder }
  | { kind: 'time'; default: { time: string; weekday?: number };
      target: { to: 'schedule.time'; scheduleId: string } }
  | { kind: 'toggle'; default: boolean;
      target: { to: 'schedule.on'; scheduleId: string }
            | { to: 'skill.on'; skill: string } });
type Placeholder = { to: 'placeholder'; name: string };
type Sample = { id: string; scheduleId?: string; blocks: SampleBlock[] };
type SampleBlock =
  | { kind: 'text'; text: string }
  | { kind: 'fields'; fields: { label: string; value: string;
      change?: string; tone?: Tone }[] }
  | { kind: 'table'; columns: string[]; rows: string[][] }
  | { kind: 'chart'; title: string; labels: string[];
      series: { name: string; draw: 'bar' | 'line'; values: number[] }[] }
  | { kind: 'approval'; title: string;
      rows: { label: string; value: string }[]; actions: string[] };
type Tone = 'neutral' | 'good' | 'bad';
```

Every object is strict. The rules below are part of the schema.

- The created Agent is always enabled, uses the workspace's default model, and
  has the edit policy `creator_and_admins`. The document cannot say otherwise.
- IDs are unique within their list. Every `scheduleId`, `skill`, and
  `services` entry must name something the document holds.
- `Connection.service` is a canonical catalog preset ID. An alias or a display
  name is refused, so the stored value has one meaning.
- A `time` question may target only a schedule whose cron names one minute and
  one hour, on every day or on one weekday. The answer replaces those fields.
  A weekday is asked only when the cron has one.
- A `number` answer is a finite number within `min` and `max`. A `choice`
  answer is an option's ID, and the option's `value` is what gets substituted.
- A schedule that a `schedule.on` answer turns off is left out of the compiled
  result. A skill that a `skill.on` answer turns off is left out of the Agent.
- A chart holds at most 2 series of at most 14 finite numbers. A table holds
  at most 6 columns and 8 rows. A sample holds at most 6 blocks.

The Agent's name, its avatar, the Channel, and the time zone are asked on
every recipe page. They are not questions in the document. The Channel is
asked only when the recipe has a schedule, and then it is required.

A sample block holds data, never HTML, a link, an image address, or drawing
instructions. The page draws each kind itself. An approval's actions are
drawn as labels that do nothing. The operator's AI client writes samples as
synthetic content. A sample is never captured from a run. The page labels
every sample as a sample.

The document holds no time zone, no Channel, and no byline. The first two
come from the visitor. The host writes the byline from the operator's
Chickpea display name when the recipe is published.

### Placeholders

A placeholder such as `{{target_cost}}` may appear in the instructions, in
skill text, in a schedule's task, and in sample text. Compile substitutes the
answers in one pass over the original text. Text that an answer supplied is
never scanned again. No model takes part.

- Each placeholder has exactly one question, or it is a built-in. The
  built-ins are `{{workspace_name}}`, `{{channel_name}}`, `{{agent_name}}`,
  and `{{<scheduleId>_time}}`. The validator refuses a placeholder without a
  question and a placeholder question that nothing uses.
- A text answer is one line of at most 200 characters. It contains no `{{`, no
  control character, and no invisible formatting character.
- The workspace name and the Channel name pass the same rule before they are
  substituted. They come from Slack, and the visitor does not control what
  they held yesterday.
- An answer is never read from the page's address. A link cannot carry an
  answer, so nobody can send a link that fills in instructions.

A text answer becomes part of the instructions of the member's own Agent. One
review asked to forbid that. This note keeps it, because the member reads the
compiled instructions before Create and can change every line afterwards. The
answer reaches nobody else's Agent.

Compile is a pure function. It takes a document, the answers, the name, the
avatar, the workspace name, the Channel, and a time zone. It returns the Agent
to create and the setup that waits on it. The compiled result passes the same
limits that `create_agent` and `save_schedule` apply. The page shows the
compiled instructions before Create, with each answer highlighted, so the
member reads exactly what they will own.

### Catalog-only connections, and what the page says about them

A recipe names its services in `connections`. Each must resolve to one entry
of `CONNECTION_CATALOG_PRESETS` in `src/config/presets.ts`. A recipe cannot
point an Agent at a host that Chickpea's catalog does not list. It cannot
carry an imported skill, a repository, or a custom MCP or API connection,
because the document has no field for them.

The first draft let the operator write what the Agent can and cannot do with
each account. Both reviewers showed that nothing enforces such text. A
connection's access comes from the catalog preset and the setup the member
completes, not from the recipe. Those fields are gone.

The page states what an account allows only from facts that Core enforces for
that preset. Core exports one function that returns them. Examples are the
access the preset requests and whether its tool calls wait for review
(`toolAccessMode`). A preset with no enforced fact gets its catalog name and
description and nothing more. A recipe cannot set a connection's policy in the
first version, and it cannot promise a spending cap.

`cover.description` and `cover.does` stay as the author's words about what the
Agent is for. The page shows them under the byline. No check can prove prose,
so two controls apply. Only operators author recipes. The publish confirmation
tells the operator that this text must not promise a limit or an approval.

A catalog can change after a recipe is published. A published copy that names
a preset the catalog no longer holds stops being served, and the page says the
link is not available now. The operator sees it as a problem.

### Checks on content

The validator walks every decoded string in the document and in the answers.
It does not match a pattern against serialized JSON, because escapes hide
characters there.

- `hasCredentialLikeContent` and `hasDisallowedControlCharacter`, as
  `assertRecipeSafe` in `src/management/recipes.ts` applies them.
- New checks by value for Slack IDs, installation IDs, and the common prefixes
  of ad, commerce, and payment keys. The first draft claimed
  `assertRecipeSafe` did this. It matches field names only.
- Invisible formatting characters are refused in every field.

These checks catch mistakes. They do not prove that a recipe holds nothing
from a real workspace. The operator's review at publish is the control for
that.

### Size caps

| Part | Cap |
| --- | --- |
| Whole document, as canonical JSON | 256 KB |
| Title | 80 characters |
| Description | 300 characters |
| One "does" line, and how many | 160 characters, 5 |
| Byline | 60 characters |
| Schedules, connections, questions, samples | 5, 5, 12, 4 |
| One text answer | 200 characters, one line |
| All answers together, encoded | 16 KB |
| Instructions, skill text, names, schedule tasks | the limits `create_agent` and `save_schedule` already set |

The validator runs at every door. The host runs it when the operator saves,
when the operator publishes, and when the page is served. Core runs it again
when it creates the Agent.

## What a signed-out visitor sees

A recipe has three states.

| State | Who can open the link | What they get |
| --- | --- | --- |
| Draft | its operator | the page with the review bar; everyone else gets not found |
| Live | anyone | the page |
| Off | anyone | a plain page that says the link was turned off |

A signed-out visitor to a live recipe sees the cover. It has the title, the
description, the byline, the Agent's name and handle, and what the Agent does.
It lists what is already set up, which the page derives from the document as
counts and names. It lists the accounts the visitor will need. It shows the
samples in a Slack-like preview that names a neutral workspace. It has one
action, which is to continue with Slack.

A signed-out visitor never sees the following.

- The instructions, skill text, or schedule tasks. This reduces what an
  anonymous scraper collects. It is not secrecy, because a signed-in member
  reads all of it before Create.
- The counts, the review bar, or the fact that a draft exists.
- Anything about the operator beyond the byline.
- Anything about another visitor, another workspace, or any Agent created from
  the recipe.

### The page runs nothing and loads nothing from elsewhere

The recipe page is the first signed-out Chickpea page whose content an author
controls. Its rules are stricter than those of the host's other pages, and
they hold for every recipe response, including errors and redirects.

- No script runs on a recipe page. Its content policy allows none.
- No session replay and no analytics load on a recipe page.
- Images and fonts come only from the host's own fixed assets.
- Forms post only to the host. No recipe field can name a destination.
- Every author-written string is a text leaf, escaped for the place it is
  written, whether element text or an attribute value. Nothing is turned into
  a link. A name with an `@` is not turned into a mention.
- The page asks for no credential. Accounts are connected later, on the
  Agent's own page, after the Agent exists.
- The page is not indexed and is never cached. Its address is a long random
  token, never a readable slug. Its browser title is fixed text.

The page has no script, so three things work as plain pages. The preview
shows the recipe's samples as written and does not redraw as the visitor
types. The operator edits text in a form, not in place. The link is shown in
a field to copy.

A page that anyone can open will be copied. Turning a link off stops new
uses. It does not recall what was already read. Operator-only authoring and
the browser confirmation are what make the page safe in the first version. A
Chickpea-branded page that asks a stranger to connect an account is the shape
of a phishing page, so authorship does not open to others without a new
design note.

## Sign-in return and the sign-up check

"Continue with Slack" starts the host's ordinary sign-in. The host records
the recipe on the sign-in attempt that this press creates. When that attempt
finishes, the host returns the browser to the recipe.

- The return belongs to one verified attempt. It is not a cookie that a later
  or unrelated sign-in in the same browser could pick up.
- A member whose workspace already uses Chickpea returns to the recipe.
- A visitor from a new workspace installs Chickpea in Slack. The install
  continues the same attempt, and it returns to the recipe instead of landing
  in Admin.
- The return is cleared when the attempt ends, however it ends.
- The recipe never appears in a sign-in address.

The sign-up check does not change. Chickpea Cloud decides which new workspaces
may join, and a recipe link has no say in it. The check's inputs do not
include the recipe. Tests hold this as an equality. For the same workspace and
the same invite, the decision with a recipe equals the decision without one.

A workspace that the check refuses sees the host's existing page, in its
existing variants. The page gains one sentence when the attempt came from a
recipe.

> Keep the recipe link. It works once your workspace can join, while the link
> is still on.

The refusal page shows nothing the recipe's author wrote. It states no rule
and no reason, as today.

A person whose workspace uses Chickpea, but who has no Chickpea membership
yet, sees the host's existing page for that case. A recipe does not create a
membership.

## Review, then Create

1. The signed-in page shows which workspace the Agent goes to and offers to
   switch. It then asks the name, the avatar, the recipe's questions, and,
   when the recipe has schedules, the Channel and the time zone. The time zone
   starts from the member's Slack profile and can be changed.
2. The review step shows the compiled instructions, the schedules, and each
   account with the enforced facts about it.
3. Create makes the Agent and opens its page in Admin.

A setup link connects a service to an Agent, and `connectServiceInput` in
`src/management/mcp-v5/schemas.ts` requires an `agentId`. A connection cannot
come before the Agent exists. Accounts are therefore connected after Create,
on the Agent's page.

### What the visitor reviewed is what Create executes

The review step issues a review receipt. The host signs it, and it expires
after a short time. It is bound to the following.

- The signed-in member and their workspace.
- The recipe and the number of the published copy that was compiled.
- A digest of the normalized answers, the name, the avatar, the Channel, and
  the time zone.
- A digest of the compiled result.
- A request ID that the host issued.

Create accepts only a valid receipt. The host checks that the recipe is still
live, that the published copy has the same number, that the member and the
workspace are the ones in the receipt, and that the submitted answers match
their digest. Any mismatch returns the member to the review step with the
current recipe. Publishing a new copy therefore sends every open review back
one step, and no rule about which edits matter is needed.

The host's check is the point where a Create is admitted. Turning a link off
stops every Create that has not passed that check. One that passed it
finishes.

### The host calls Core through a typed handoff

The first draft said the host would call Core as the member, without the
browser's cookies. That call would have been refused, because Core's session
authenticator requires the cookie it was routed with
(`routedSession` in `src/auth/better-auth-principal.ts`).

Core adds a host handoff of the same kind that an Agent's own Slack app
already uses (`withAgentSlackAppHandoff` in `src/slack/agent-apps/host.ts`).
The host has already verified the session and found the installation. It then
attaches the member's Slack user ID to the request's environment under a
symbol that only Core's module holds. No header, body, or deployment variable
can forge it.

Core serves two recipe routes that accept only the handoff. They are outside
the paths a browser can reach, so a member cannot call them. Core exports the
request and response schemas, and the host builds and reads the calls with
them.

```ts
type AgentRecipeContext = {
  workspaceName: string;
  channels: { id: string; name: string }[];   // ones this member may choose
  timeZone?: string;
  ready: boolean;                             // a new Agent could answer now
  services: { service: string; available: boolean }[];
};
type AgentRecipeCreate = {
  document: AgentRecipe;
  answers: Record<string, string | number | boolean>;
  name: string; avatar: AvatarName;
  channelId?: string; timeZone: string;
  compiledDigest: string; requestId: string;
};
type AgentRecipeCreated = { agentId: string; created: boolean };
```

On each call Core does the following.

- It resolves the member from the handoff and checks that the membership is
  active. It then acts with that member's permissions, as `create_agent` does.
- It validates the document and the answers again and compiles them. It
  refuses when its compiled digest differs from `compiledDigest`.
- It checks that the member may choose the Channel, at that moment.
- It creates the Agent and its waiting setup in one write.
- It keys the write by the workspace, the member, and `requestId`. A repeat
  with the same payload returns the first Agent with `created: false`. A
  repeat with another payload is refused.

The route always creates a new Agent. It never updates or replaces one, and it
picks a free handle when the recipe's handle is taken. The Agent is created
with `unplacedDmAccess: 'creator_only'`, so only its creator can talk to it
until it joins a Channel. That is the rule in
[unplaced Agent DM access](unplaced-agent-dm-access.md), and it is what the
page tells the member.

A self-hosted Core serves no recipe page in the first version. The routes
answer not found without a host handoff.

### New workspaces

A visitor from a new workspace reaches the recipe before Admin's onboarding.
The first draft said that Create completes an onboarding step. It does not,
and it must not write onboarding state. Two facts in the code decide the
design.

- Admin stops opening on onboarding as soon as the workspace has one active,
  enabled Agent (`installationSetUp` in `src/admin/routes.ts`). A recipe's
  Agent has that effect. The steps for choosing a provider and a model would
  then never be shown.
- An Agent with no usable model cannot answer.

So Core reports `ready` in the recipe context. It is true when a new Agent in
this workspace would resolve a usable model, by the same resolution a turn
uses. When it is false, the page does not offer Create. It says that Chickpea
needs to finish setting up first and links to Admin, where onboarding runs as
it does today. The member opens the recipe link again afterwards. When it is
true, Create proceeds and writes nothing to the onboarding journey.

## Setup that waits on the Agent

Create stores a small record with the Agent, called its pending setup. It
holds what the recipe promised and Create could not do yet.

```ts
type AgentPendingSetup = {
  version: 1;
  channelId?: string;
  services: { service: string; required: boolean }[];
  schedules: { key: string; name: string; task: string; cron: string;
    timezone: string; post: 'always' | 'when_changed'; services: string[] }[];
};
```

It holds no recipe ID and no link to the recipe. It is a copy, like the rest
of the Agent. Only schedules that the member left on are stored. The cron
already carries the time the member chose.

### Storage

- One nullable column on the Agent's row, `config_agents.pending_setup_json`,
  added if missing, as `unplaced_dm_access` was.
- `src/config/storage-contract.json` raises `config_agents` from 3 to 4 and
  adds `config_agents.pending_setup_json` at version 1.
- The field travels as an optional field of `CustomAgentConfig` and
  `ConfigAgentPatch`, through the state RPC methods that create and update an
  Agent today. No method is added, removed, or retyped. `verify:rpc-contract`
  reports an added optional field and passes.
- A state store on an older build would drop a field it does not know. The
  column therefore reaches production in an earlier Cloud release than the
  first release in which a recipe can be published. The delivery plan orders
  this.
- The Agent and its pending setup are one row, so Create cannot leave one
  without the other.
- Deleting the Agent deletes the record. Archiving the Agent clears it, and a
  restore from the archive does not bring it back. `export_agents` never
  includes it. An installation restore returns the row as it was stored.

### Why schedules wait

A schedule needs a destination. A new schedule requires a `channelId` or
`dm`, the Channel must be one the Agent answers in, and every connection the
task uses must be named and usable (`saveSchedule` in
`src/management/mcp-v5/writes.ts`). A new Agent is in no Channel and has no
connection. The maintainer's intent is also that a member can talk to the
Agent in private before it posts anywhere.

Saving the schedules at Create as posts to the member's DM was considered and
rejected. A schedule cannot move from a DM to a Channel afterwards
(`movesSchedule` in the same file), and a DM is not where the recipe said it
would post.

### Starting schedules

Nothing runs and nothing posts while a schedule waits. Starting is an explicit
action by the Agent's creator on the Agent's page. Joining a Channel never
starts a schedule by itself, whoever adds the Agent and by whatever path.

When the creator starts the schedules, Core checks all of the following at
that moment.

- The caller is the Agent's creator, their membership is active, and they may
  still edit the Agent.
- The Agent is active and enabled, and it answers in the stored Channel.
- The caller may post schedules to that Channel.
- For each waiting schedule, every service it names resolves to exactly one
  usable connection on the Agent. Those become its `requiredConnections`.

Each schedule that passes is saved through the same code path as
`save_schedule`, with an idempotency key made from the Agent and the
schedule's `key`. It runs as the creator, like any schedule the member
creates. A saved schedule is removed from the record in the same step.

- A schedule whose account is not connected stays waiting, and the page says
  which account it needs.
- A failure part way leaves the rest waiting. Pressing again is safe, because
  the keys repeat.
- The creator can choose another Channel before starting, or remove a waiting
  schedule. A waiting schedule's text is not edited in the first version. Once
  started it is an ordinary schedule and can be edited.
- A waiting schedule never falls back to a DM.
- When no schedule waits and every listed account is connected or dismissed,
  the record is cleared.

Admin gains three routes for the Agent's page. One reads the record with the
state of each item. One starts the schedules. One changes the Channel,
removes a waiting schedule, or dismisses the card. Each is an Admin API route
under the existing session and its checks.

## The Agent page landing

After Create, the member lands on the Agent's page in Admin. While the Agent
has pending setup, the page shows a short card with what is left to do.

- The accounts to connect, required ones first. Each opens the Agent's
  existing connection flow in Admin for that service.
- A way to talk to the Agent now. That is the Agent's
  [web chat](agent-web-chat.md) where it is available, and otherwise a DM in
  Slack. The action is hidden when the Agent cannot answer.
- "Add to #channel", which names the Channel the member chose. For the
  creator, one press adds the Agent to the Channel and then starts the
  schedules, under the checks above. If the Agent got into the Channel another
  way, the card offers "Start schedules" to the creator.

The chat is a real private chat with the Agent. The page never calls it a test
or a trial run.

Because the account step lives on the Agent's page, it survives a closed tab,
an edit to the recipe, and a link that was turned off. The recipe's address
never holds an Agent ID.

The card shows only what helps the member finish. It shows no recipe ID, no
version, and no link back to the recipe.

## Counts and privacy

A recipe has two counts.

- Opened. A load of the live page by someone who is not the operator, leaving
  out link previews and prefetches. It counts loads, not people.
- Created. Core reported a new Agent, not a repeat of an earlier Create.

Both are estimates and are labelled so. A lost response can miss one.

The operator sees counts in the review bar, in `get_recipe`, and in
`list_recipes`, under three rules that keep a count from revealing one
person's visit.

- A count covers complete days only. Today's activity appears tomorrow.
- A total under 5 is shown as "fewer than 5".
- A larger total is rounded down to a multiple of 5.

An operator who sends a link to one person therefore cannot watch it being
opened. One limit remains. A total that crosses a multiple of 5 shows that at
least one event happened on some earlier day.

This is what exists about a visit, stated in full.

- The host keeps each count as one integer per recipe per day. Nothing else is
  written beside them. No stored row records which workspace, installation,
  member, browser, or address opened a recipe or created an Agent.
- A recipe page sets no cookie and loads no analytics or replay.
- While a sign-in started from a recipe is in progress, the sign-in attempt
  holds which recipe to return to. The attempt is short-lived, and the value
  is cleared when it ends.
- Sign-up records, which hold the workspace and the installer's contact, never
  hold a recipe.
- Application logs for recipe routes never put a recipe together with a
  workspace, a member, or an Agent.
- The platform's request logs hold the address of every request, as they do
  for every page. Operators of Chickpea Cloud can read platform logs. The
  promise is about what the recipe feature stores and shows. It is not a claim
  that a platform operator could never learn of a visit.
- After Create, the member is in Admin, which behaves as Admin does for
  everyone.

Answers are not stored by the host. They travel in the review and Create
requests and end up only in the member's own Agent.

## Created Agents are unlinked copies

An Agent that a recipe created holds no reference to the recipe. Core stores
no recipe ID on it, and the host stores no list of Agents per recipe.

- An edit to a recipe changes only later uses.
- Turning a recipe off stops new uses. It touches no Agent.
- The operator gains no access to a created Agent, its workspace, its
  connections, or its memory.
- The member can change everything about their Agent, including every line of
  the instructions.

## Out of scope for the first version

- Authors other than operators, and any recipe tool on the public MCP.
- A recipes tab, a recipe list, or a recipe editor in Admin.
- Self-hosted Core.
- More than one Agent per recipe.
- Custom MCP or API connections, repositories, and imported skills.
- A recipe that sets a connection's policy, a spending cap, or an approval
  rule.
- A preview that redraws as the visitor types, or that reads the visitor's
  real data before Create.
- Creating a Channel from the page.
- File uploads, account pickers, and Task steps in the questions.
- Personal links, use limits, expiry, and any link that admits a workspace.
- Updating created Agents when a recipe changes.
- Deleting a recipe. Turning it off is the end state.

## Acceptance criteria that hold the rulings

These are regression tests, not prose.

- A second authorized visitor can use the same link after the first.
- A refusal by the sign-up check is never turned into an admission, with or
  without a recipe.
- The document has no field for a recipient or a personal note.
- Admin has no recipes tab, and the public MCP's tool list is unchanged.
- The operator reviews and refines a recipe from its own link.
- No call sequence on the recipes MCP changes what a visitor gets.

The first recipe used for acceptance must name only services the catalog
holds today. The mockups' second service has no catalog entry, so that
example needs connector work of its own first. Its schedule text must
describe `when_changed` as it behaves, which is that a run posts only when
its result differs from the last run.

## Delivery plan

The host consumes Core at a pinned commit. Each Core change merges first, in
a train, and the host pins a train's tip.

| # | Repo | Piece | Class | Needs |
| --- | --- | --- | --- | --- |
| C0 | Core | This note and its adversarial review | T0 docs, the gate for T4 | nothing |
| H0 | Host | The companion note | T0 docs | C0 |
| C1 | Core | `agent-recipe.ts` with the schema, validator, compile, digests, enforced connection facts, and tests | T1 | C0 |
| C2 | Core | Pending setup. The column, the contract version, the Agent field, delete and archive handling, the Admin routes that read it and start schedules | T3, storage and authorization | C1 |
| C3 | Core | The host handoff and the two recipe routes | T3, auth boundary | C2 |
| C4 | Core | The Agent page card | T2 | C2 |
| H1 | Host | Pin Core at C1 or later. Recipe storage, the operator credential, and the recipes MCP for drafts | T3 | C1 merged, the client probe |
| H2 | Host | Pin Core at C2 or later. The recipe page for its operator only, with the review bar and text edits. Every other viewer gets not found | T3 | H1, C2 merged |
| H3 | Host | Pin Core at C4 or later. The visitor's flow, sign-in return, the refusal sentence, the review receipt, Create, counts, and Publish | T4, with T3 code | H2, and C3 and C4 merged |

The order is C0 and H0, then C1, then H1 and C2 side by side, then C3 and C4,
then H2, then H3.

- Publish does not exist before H3. Until then every recipe is a draft that
  only its operator can open. No stranger can reach a recipe page, and no link
  can be live without a working Create.
- H2 carries the pending setup column to production one release before H3
  makes Create reachable.
- C2 gets T3's live check as an in-place update of a lane that holds existing
  Agents. C3 gets a security-focused delta review. Each Core train runs its
  full regression.
- H3 is verified end to end on staging before any production deploy. The
  proof uses a workspace that already has Chickpea, a new workspace the
  sign-up check admits, a new workspace it refuses, and a person without a
  membership. It also needs a passed batch smoke on the Core commit the host
  pins, and the host's full promotion.
- A production deploy of any piece needs the maintainer's grant in the thread.

## Probes before code

| Assumption | Probe | Blocks |
| --- | --- | --- |
| Each authoring client can send a fixed request header to an MCP server | Connect Claude Code, Codex, and ChatGPT to a stub | H1 |
| A model resolves for a new Agent in a freshly installed hosted workspace | Read `ready` on a new workspace on a lane | C3 |
| Every catalog preset a recipe may name can be started from the Agent's page | Start each on a lane | C4 |
| The browser allows the cover's form to follow the sign-in redirect to Slack under the page's content policy | Press it in Chrome and Safari on staging | H3 |

## Review findings and resolutions

C is the first review and G is the second. Numbers are the reviews' own.

| Finding | Decision | Resolution |
| --- | --- | --- |
| C1, G1. A management MCP token carries recipe authority. Support sessions are not excluded | Accepted | [How the recipes MCP authenticates](#how-the-recipes-mcp-authenticates). A dedicated credential replaces the shared sign-in. The reviewers' second audience was weighed and not chosen |
| C2, G1. The confirmation is in-band and not bound to content. Live edits raise no alert | Accepted | [A working copy and a published copy](#a-working-copy-and-a-published-copy), [Publishing is confirmed in the browser](#publishing-is-confirmed-in-the-browser). Operator identity and the same-transaction audit are in the companion |
| C3. The review is not the authority for Create | Accepted | [What the visitor reviewed is what Create executes](#what-the-visitor-reviewed-is-what-create-executes) |
| C4, G13. Capability text is unenforced prose | Accepted | [Catalog-only connections](#catalog-only-connections-and-what-the-page-says-about-them). The fields are removed, which goes further than relabelling them |
| C5, G4. Waiting schedules have no activation contract, storage, or RPC plan | Accepted | [Setup that waits on the Agent](#setup-that-waits-on-the-agent) |
| C6, G8. Connect strands the visitor, and its address joins the recipe to an Agent | Accepted | The recipe's Connect step is removed. [The Agent page landing](#the-agent-page-landing) |
| C7, G10. Counts reveal one visit by differencing. The cookie and the consent gate break them | Accepted | [Counts and privacy](#counts-and-privacy). No cookie, complete days, small numbers hidden, totals rounded |
| C8, G9. The return cookie is ambient and can redirect an unrelated install | Accepted | [Sign-in return and the sign-up check](#sign-in-return-and-the-sign-up-check). The no-membership path is stated |
| C9, G3. The host's page policy can allow script and session replay | Accepted | [The page runs nothing](#the-page-runs-nothing-and-loads-nothing-from-elsewhere) |
| C10, G13. Placeholder and content checks fail at their edges | Partly | [Placeholders](#placeholders), [Checks on content](#checks-on-content). Typed answers, decoded leaves, and caps are accepted. Forbidding free text answers is rejected, with the reason given there |
| C11, G6, G15. Onboarding does not work as described. DM privacy copy disagrees with the default | Accepted | [New workspaces](#new-workspaces). Recipe Agents are created `creator_only`. Creating a Channel is out of scope |
| C12, G7. The example names a service the catalog lacks. The schema is incomplete and lets unsafe fields through | Accepted | [The recipe document](#the-recipe-document), [Acceptance criteria](#acceptance-criteria-that-hold-the-rulings). The document gets its own Agent object in place of the embedded workspace recipe |
| C13, G5. The order cannot build, publish can outrun Create, and classes are understated | Accepted | [Delivery plan](#delivery-plan). The pieces are split differently from G5's proposal, with the same guarantee |
| G2. The host's calls to Core would be refused | Accepted | [The host calls Core through a typed handoff](#the-host-calls-core-through-a-typed-handoff) |
| G11. The host's form reader is too small for the answers | Accepted | The answer cap above. Per-route ceilings are in the companion |
| G12. Database size check, token checks, and HTTP methods on the recipes endpoint | Partly | The size check and the methods are fixed in the companion. The token checks no longer apply, because the endpoint accepts no OAuth token |
| G14. A page without script contradicts the review bar, and the time zone was unverified | Accepted | [The page runs nothing](#the-page-runs-nothing-and-loads-nothing-from-elsewhere), [Review, then Create](#review-then-create) |
| C14. The refusal sentence is absolute. The rulings are not acceptance tests | Accepted | The new sentence, and [Acceptance criteria](#acceptance-criteria-that-hold-the-rulings) |
| G16. The public note names hosted internals | Accepted | This note no longer names the host's endpoint, operator list, audit, alerting, or cookies. They are in the companion |

Two defaults that the first draft took from the agents' own reading changed.
Accounts are still connected after Create, but on the Agent's page, not on a
recipe step. Schedules are no longer saved when the Agent joins its Channel.
They are saved when the creator starts them.

## Visible changes from the mockups

The mockups are a reference. Where the code makes a drawn element unsafe or
unbuildable, the design wins. Each change below is one a person would see.

1. The AI client cannot publish. The chat ends with a link to review, and the
   operator presses Publish in the browser on a confirmation page.
2. Counts are not exact or live. They cover complete days, show "fewer than
   5" for small totals, and are rounded down to a multiple of 5. There is no
   "this week" figure.
3. The accounts on the cover and the review step no longer carry "Can" and
   "Cannot" text. They carry lines that Chickpea derives from what it
   enforces.
4. Lines that promise a budget cap or an approval rule are gone from the
   cover, the "already set up" list, and the review footer. The "already set
   up" list is derived from the document.
5. The steps end at Create. The "Connect" step is the card on the Agent's
   page.
6. The preview does not redraw as the visitor types, and choosing a row does
   not select its sample. The samples are shown as written. The compiled
   instructions on the review step do show the answers.
7. "Create #channel" is not offered.
8. The questions gain a time zone field, set from the member's Slack profile.
9. The review bar's "Edit text" opens a form, and "Copy link" is a field to
   copy from.
10. On a live recipe the bar shows when the working copy has changes that are
    not published, with a way to review and publish them.
11. The page for a workspace that cannot join yet is the host's existing page
    with one added sentence and a way to try another workspace. It has no
    recipe frame, sample preview, or byline.
12. The second service in the example is not in the catalog. The first real
    recipe uses services the catalog holds.
13. A schedule that posts only on change says so in those words, not "only
    when off".
14. On the Agent's page, "Add to #channel" starts the schedules only when the
    creator presses it. The chat opens empty, with no first message from the
    Agent.
15. A new workspace that cannot run an Agent yet is sent to finish setup
    before Create.

## Calls for the maintainer

Each has a default that this note already follows.

1. If ChatGPT cannot send a fixed header, authoring works from Claude Code and
   Codex only. The default is to accept that for the first version.
2. A new workspace that is not ready is sent to setup before Create. The
   alternative is to create the Agent and show a "choose a model" step on its
   card. The default is to send them to setup.
3. Counts are delayed and rounded. Exact live counts would tell an operator
   when one known person opened a link. The default is delayed and rounded.
4. The refusal page shows nothing from the recipe. The default is the plain
   page with the added sentence.
5. `cover.does` stays as author prose under the byline. The stricter choice is
   to derive that list as well. The default is to keep it.
