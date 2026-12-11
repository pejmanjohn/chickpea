# Agent recipes

An Agent recipe is a link that sets up one Agent in the visitor's own
workspace. The page behind the link shows what the Agent does, asks a few
questions, and creates the Agent with the answers filled in. One link works
for one person or for everyone who finds it. Each person gets their own Agent.

The program's risk class is T4. It adds a public page that signed-out people
read, and it sends new people through sign-up. Parts of the code are T3 work,
which covers an auth boundary, stored data, and a registry migration on Chickpea
Cloud. This note is the design review that T4 requires before code. No code
lands until an adversarial review of this note is answered.

The first version runs on Chickpea Cloud only. Cloud stores recipes and serves
the page. Core owns the recipe document, its checks, and the creation of the
Agent. A companion note in the Cloud repository covers the hosted parts.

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
note. The operator writes the description for anyone who might read it. The
page fits itself to a visitor only after they sign in, and only from their own
workspace.

A link has no use limit and no expiry. It works until the operator turns it
off. The same URL works again when the operator publishes it again.

## Who authors a recipe

The operator authors a recipe from an AI client through a second MCP server
named "Chickpea Recipes". Chickpea Cloud serves it beside the ordinary
management MCP. Only operators can use it.

| Tool | Purpose | Confirmation |
| --- | --- | --- |
| `create_recipe` | Save a draft from a document | none |
| `update_recipe` | Replace or patch the document | only when the recipe is live and the change is structural |
| `get_recipe` | Read the document, state, counts, and problems | none |
| `list_recipes` | List each recipe's title, state, and counts | none |
| `publish_recipe` | Move a draft or a turned-off recipe to live | always |
| `turn_off_recipe` | Move a live recipe to off, at the same URL | none |

A structural change touches the Agent's setup, the schedules, the questions,
or the connections. A confirmation is a second call of the same tool with a
token that the first call returned beside a summary. There is no delete tool.
A draft saves with a list of problems. Publish refuses while any problem is an
error. Every write names the version it read, because the web page edits the
same record.

The operator can also refine a recipe in the browser. An operator who opens
the recipe's own link while signed in sees the visitor's page with a review bar
above it. The bar edits text in place, such as the title, a question's label,
or a sample's wording. It also copies the link, publishes, and turns the link
off. Structure changes only through the MCP. Admin gets no recipes tab and no
navigation entry.

### Why the tools are not on the public management MCP

The public management MCP only adds. Every tool that ships becomes part of the
floor that `tests/management-mcp-surface-superset.test.ts` holds against
`tests/fixtures/mcp-v5/directory-1.0.json`. A recipe tool that shipped there
could never lose a field or narrow an input. The recipe document is new, and
nobody has used it yet, so it will change.

Every client of the public MCP sees every tool. A tool's visibility there is
`'model'` or `'app'` (`McpToolVisibility` in
`src/management/mcp-v5/conventions.ts`). No setting shows a tool to one
account and hides it from the rest. Recipe tools on the public MCP would
appear in every customer's client, and almost every customer would be refused.

A separate server on Cloud avoids both problems. Its tools can change while
the document settles. Nothing is added to Core's public surface. If recipes
later open to more authors, a new design note decides which tools move to the
public MCP.

The operator still uses the public MCP while authoring. `propose_agent`
drafts an Agent and `export_agents` copies an existing one. The AI client then
turns that into a recipe document and calls `create_recipe`.

## The recipe document

Core owns the schema, the validator, and a pure compile function. They live in
a new module, `src/management/agent-recipe.ts`. Nothing in that module is
mounted on the MCP surface. Cloud imports it.

The document is new. It embeds the existing workspace recipe without changing
it. `workspaceRecipeSchema` in `src/management/recipes.ts` is a strict object
that `export_agents` writes and that older importers read. Page text does not
belong in it.

```ts
type AgentRecipe = {
  schemaVersion: 1;
  setup: WorkspaceRecipe;      // exactly one Agent
  handle: string;
  avatarSeed: string;
  schedules: Schedule[];       // at most 5
  cover: Cover;
  connections: Connection[];   // at most 5
  questions: Question[];       // at most 12
  samples: Sample[];           // at most 4
};
type Schedule = { id: string; name: string; task: string; cron: string;
  post: 'always' | 'when_changed'; on: boolean };
type Cover = { title: string; description: string; does: string[];
  alreadySetUp: { label: string; detail?: string }[] };
type Connection = { service: string; required: boolean; why: string;
  can: string; cannot: string };
type Question = { id: string; label: string; hint?: string; required: boolean;
  kind: 'text' | 'number' | 'choice' | 'toggle' | 'time' | 'channel';
  default?: string | number | boolean; target: Target };
type Target =
  | { to: 'name' }
  | { to: 'channel' }
  | { to: 'schedule.time'; scheduleId: string }
  | { to: 'schedule.on'; scheduleId: string }
  | { to: 'skill.on'; skill: string }
  | { to: 'placeholder'; name: string };
type Sample = { id: string; scheduleId?: string; blocks: SampleBlock[] };
```

A sample block is one of a fixed set of kinds, such as text, fields, a table,
a chart, or an approval. A block holds data, never HTML, and the page draws it.
The operator's AI client writes samples as synthetic content. A sample is
never captured from a run. The page labels every sample as a sample.

The document holds no time zone and no Channel. Both come from the visitor.
It holds no byline either. The server writes the byline from the operator's
Chickpea display name.

### Placeholders

A placeholder such as `{{target_cost}}` may appear in the instructions, in
skill text, in a schedule's task, and in sample text. The server substitutes
the answers in one pass. No model takes part, and no answer is spliced in as
free text by a model.

- Each placeholder has exactly one question, or it is the built-in
  `{{workspace_name}}`. The validator refuses a placeholder without a question
  and a placeholder question that nothing uses.
- An answer is one line of at most 200 characters. It contains no `{{` and no
  control character, so an answer cannot create another placeholder.
- A question with another target changes a typed field. Examples are the
  Agent's name, a schedule's time, or whether a skill is on.

Compile is a pure function. It takes a document, the answers, the workspace
name, and a time zone. It returns the Agent to create and the schedules to
save. The page shows the compiled instructions before Create, with each answer
highlighted, so the member reads exactly what they will own.

### Catalog-only connections

A workspace recipe can name any MCP URL and any API host
(`recipeMcpRequirementSchema` and `recipeApiRequirementSchema` in
`src/management/recipes.ts`), and a skill can carry an `importSource`. That is
right for an export that a workspace makes of its own Agents. It is wrong for
a page that strangers open.

In an Agent recipe, the embedded Agent must have empty `mcpRequirements`,
`apiRequirements`, and `repositoryRequirements`, and no skill may have an
`importSource`. The recipe names its services in `connections`. Each
`service` must resolve to exactly one catalog entry through
`resolveConnectorCatalogPreset` in `src/config/presets.ts`. A recipe therefore
cannot point an Agent at a host that Chickpea's catalog does not list, and
skill text is fixed when the recipe is saved.

### Credential checks

The validator runs `hasCredentialLikeContent` and
`hasDisallowedControlCharacter` over the document's canonical JSON, as
`assertRecipeSafe` does for a workspace recipe. It runs the same two checks
over every answer. The embedded workspace recipe also passes `assertRecipeSafe`
unchanged, which refuses account names, Slack IDs, installation IDs, and
secret-like keys.

### Size caps

| Part | Cap |
| --- | --- |
| Whole document, as canonical JSON | 256 KB |
| Title | 80 characters |
| Description | 300 characters |
| Byline | 60 characters |
| Schedules, connections, questions, samples | 5, 5, 12, 4 |
| One answer | 200 characters, one line |
| Instructions, skills, names | the limits `workspaceRecipeSchema` already sets |

The validator runs at every door. Cloud runs it when the operator saves and
when the page is served. Core runs it again when it creates the Agent, so a
bug in the host cannot pass a document that Core would refuse.

## What a signed-out visitor sees

A recipe has three states.

| State | Who can open the link | What they get |
| --- | --- | --- |
| Draft | its operator | the page with the review bar; everyone else gets not found |
| Live | anyone | the page |
| Off | anyone | a plain page that says the link was turned off |

A signed-out visitor to a live recipe sees the cover. It has the title, the
description, the byline, the Agent's name and handle, and what the Agent does.
It lists what is already set up and which accounts the visitor will need. It
shows the samples in a Slack-like preview that names a neutral workspace. It
has one action, which is to continue with Slack.

A signed-out visitor never sees the following.

- The instructions, skill text, or schedule tasks. This reduces what an
  anonymous scraper collects. It is not secrecy, because a signed-in member
  reads all of it before Create.
- The counts, the review bar, or the fact that a draft exists.
- Anything about the operator beyond the byline.
- Anything about another visitor, another workspace, or any Agent created from
  the recipe.

The page asks for no credential. Accounts are connected later, on Chickpea's
existing setup pages, after the Agent exists. The page is not indexed and is
never cached, and its URL is a long random token, never a readable slug.

The page is the first signed-out Chickpea page that an outsider writes for.
Operator-only authoring is what makes that safe in the first version. A
Chickpea-branded page that asks a stranger to connect an account is the shape
of a phishing page, so authorship does not open to others without a new
design note.

## Sign-in return and the sign-up check

"Continue with Slack" sends the visitor through the host's ordinary sign-in.
The recipe page becomes one more place a sign-in may return to. The return
path is checked against a fixed shape, as the host's other return paths are.

A visitor whose workspace already uses Chickpea signs in and returns to the
recipe. A visitor from a new workspace installs Chickpea in Slack and then
returns to the recipe instead of landing in Admin. A first install can take
longer than a sign-in, so the host must remember the recipe for as long as it
lets a setup continue.

The sign-up check does not change. Chickpea Cloud decides which new workspaces
may join, and a recipe link has no say in it. The link carries no admission,
and it passes nothing to the check. A workspace that the check refuses sees
the host's existing page, which says Chickpea is not available for the
workspace yet. The page gains one sentence when the visitor came from a
recipe.

> This recipe link will still work then.

The page states no rule and no reason, as today.

## Create before Connect

A setup link connects a service to an Agent. `connectServiceInput` in
`src/management/mcp-v5/schemas.ts` requires an `agentId`. A connection
therefore cannot come before the Agent exists. The order on the page is
sign in, answer, Create, then Connect.

1. The signed-in page shows which workspace the Agent goes to and offers to
   switch. It then shows the questions. The host reads the workspace name and
   the Channels the member can choose from Core.
2. The review step shows the compiled instructions, the schedules, and each
   account with what the Agent can and cannot do with it.
3. Create sends the answers to the host. The host loads the stored document
   and calls a new Core route for the member's installation. Core validates
   the document again, compiles it, and creates the Agent.
4. Connect shows one row per service. Each row opens a real setup link for the
   new Agent, the same kind `connect_service` returns.

Core's route creates the Agent with the member's own permissions, as
`create_agent` does. The Agent starts in no Channel, so the rule in
[unplaced Agent DM access](unplaced-agent-dm-access.md) decides who may DM it.
The route always creates a new Agent. It never updates or replaces one, and it
picks a free handle when the recipe's handle is taken. It takes an idempotency
key, so a second press of Create returns the first Agent.

The route must be safe when a member calls it directly with a document of
their own. It gives a member nothing that `create_agent` does not, because the
validator accepts less than `create_agent` does. The route trusts no claim
that the document came from the host.

A self-hosted Core serves no recipe page in the first version. The path
answers that recipes are not supported there yet.

## Schedules start when the Agent joins its Channel

A schedule needs a destination. `saveScheduleInput` requires a `channelId` or
`dm`, and the Channel must be one the Agent answers in. A new Agent is in no
Channel, so Create cannot save the recipe's schedules as live schedules.

Create stores the compiled schedules with the Agent as schedules that wait for
a Channel. Each one holds its name, task, timing, time zone, and whether it is
on. The Channel the member chose in the questions is stored with them. When
the member adds the Agent to that Channel, Core saves the waiting schedules
through the same code path as `save_schedule`. They run as the member, like
any schedule the member creates.

- Until then, nothing runs and nothing posts. The Agent page shows the
  schedules with the note that they start when the Agent joins the Channel.
- Only the creator's own action saves them, because a schedule runs with its
  creator's accounts and authority. If someone else adds the Agent to the
  Channel, the schedules keep waiting until the creator confirms.
- The member can edit or remove a waiting schedule first. Deleting the Agent
  deletes them.

The waiting schedules are new stored data in Core. The change that adds them
is T3 and follows the additive migration rule.

## The Agent page landing

After Connect, the member lands on the Agent's page in Admin. The page shows a
short card with what is left to do.

- The accounts that are connected and the ones still optional.
- A way to talk to the Agent now. In the first version that is a DM in Slack.
  The [web chat](agent-web-chat.md) replaces the DM prompt when it ships.
- "Add to #channel", which names the Channel the member chose and starts the
  schedules.

The chat is a real private chat with the Agent. The page never calls it a test
or a trial run.

A member who arrives from a recipe in a new workspace has not met onboarding's
"First teammate" step (`src/admin/onboarding-steps.ts`). The recipe's Agent is
their first teammate. Creating it completes that step, and Admin opens on the
Agent page instead of the onboarding scene. Steps that the workspace still
owes before that one stay.

The card shows only what helps the member finish. It shows no recipe ID, no
version, and no link back to the recipe.

## Counts and privacy

A recipe has two counts.

- Opened. A person who is not the operator loaded the live page.
- Created. Core reported a new Agent, not a replay of an earlier Create.

The host keeps each count as one integer per recipe per day. Nothing else is
written beside them. No row records which workspace, installation, member,
browser, or address opened a recipe or created an Agent. The operator sees
totals in the review bar and in `list_recipes`. Nobody sees who.

Answers are not stored by the host. They travel in the Create request and end
up only in the member's own Agent.

## Created Agents are unlinked copies

An Agent that a recipe created holds no reference to the recipe. Core stores
no recipe ID on it, and the host stores no list of Agents per recipe.

- An edit to a recipe changes only later uses.
- Turning a recipe off stops new uses. It touches no Agent.
- The operator gains no access to a created Agent, its workspace, its
  connections, or its memory.
- The member can change everything about their Agent, including every line of
  the instructions.

Create names the version of the recipe that the visitor read. If a structural
change landed in between, Create is refused and the page reloads with the new
version. The member never creates something other than what they reviewed.

## How the recipes MCP signs in

The recipes MCP reuses Core's hosted MCP sign-in. The host adds no OAuth of
its own.

- One Better Auth serves the hosted origin, and it has one MCP resource,
  `<origin>/mcp` (`mcpResourceForOrigin` in `src/auth/mcp-oauth.ts`, set in
  `src/auth/better-auth.ts`).
- Client registration, consent, and tokens already run through
  `serveHostedSharedAuth` in `src/auth/hosted-routing.ts`.
- A request to the recipes endpoint without a usable token gets
  `mcpAuthorizationChallenge` (`src/auth/mcp-oauth-routes.ts`). The challenge
  names the existing protected-resource metadata for `/mcp`.
- A request with a token passes `verifyMcpAccessToken`, which checks the
  signature, issuer, audience, and age. The host then checks the workspace
  scope, finds the token subject's one Slack account, and asks whether that
  account is an operator.
- Anyone who is not an operator gets not found, as an unknown path does.

One Core change makes this possible. `presentedLogin` reads a bearer token
only at the exact path `/mcp` and reads the browser session everywhere else.
Core will export `resolveHostedMcpLogin(request, environment)`, a working
name. It resolves the login from the bearer token at a path the host names,
and it checks the workspace scope that Core's own `/mcp` handler checks. The
host also needs the login's installation, found and fenced as
`routeHostedRequest` finds it, so the export may end up as a routing function
instead. This is an auth boundary change, so it is T3.

### What one audience costs

A token issued for the ordinary Chickpea MCP has the same audience. A client
that an operator already connected to ordinary Chickpea could call recipe
tools if it learned the URL. The operator list protects recipes. The token
does not.

The worst such a client can do is publish a page behind an unguessable URL or
turn a link off. Both reverse. Every write is recorded in the host's operator
audit, and a publish alerts the operators. A customer's token never matches an
operator, including a token issued while an operator helps inside a customer's
workspace, because that token's subject is the customer's Owner.

### The open client question

The recipes endpoint is `<origin>/mcp/recipes`. The protected-resource
metadata says the resource is `<origin>/mcp`, which is a path parent of the
endpoint and not equal to it. Whether MCP clients accept that is not verified.

- The MCP TypeScript SDK appears to accept a resource that is a same-origin
  path prefix of the server URL. Clients built on it should connect.
- Other clients are unknown. A client that requires an exact match will
  refuse.

Probe this before building anything on it. Serve a stub at a path under
`/mcp` on a local lane, and connect each AI client the operator uses. The
probe is one named assumption and takes minutes.

If a client refuses, the fallback is a second resource and audience for the
recipes endpoint. That is new auth machinery with its own review. Do not build
it first. A cheaper fallback to weigh in the review is to author only from the
clients that pass.

## Out of scope for the first version

- Authors other than operators, and any recipe tool on the public MCP.
- A recipes tab, a recipe list, or a recipe editor in Admin.
- Self-hosted Core.
- More than one Agent per recipe.
- Custom MCP or API connections, repositories, and imported skills.
- A live preview that reads the visitor's real data before Create.
- File uploads, account pickers, and Task steps in the questions.
- Personal links, use limits, expiry, and any link that admits a workspace.
- Updating created Agents when a recipe changes.
- Deleting a recipe. Turning it off is the end state.

## Delivery plan

Cloud consumes Core at a pinned commit, so each Core change merges first.

| # | Repo | Piece | Class |
| --- | --- | --- | --- |
| 0 | Core | This note and its adversarial review | T0 docs, the gate for T4 |
| 0c | Cloud | The companion note for the hosted parts | T0 docs |
| 1 | Core | `agent-recipe.ts` with the schema, validator, compile, and tests | T1 |
| 2 | Core | The client probe, then `resolveHostedMcpLogin` | T3, auth boundary |
| 3 | Core | The recipe routes the host calls (context, create, connect) and schedules that wait for a Channel | T3, storage |
| 4 | Core | The Agent page card, schedules starting on join, and the onboarding step | T2 |
| 5 | Cloud | Pin Core, the registry migration, the recipes MCP, and audit | T3 |
| 6 | Cloud | The recipe page, sign-in return, the not-available sentence, the review bar, and counts | T4, with T3 code |
| 7 | Cloud | Create and Connect | T2 |

The order is 0, then 1 and the probe in 2 together, then 5, 3, 4, 6, and 7.
After 5 the operator can author drafts before any public page exists. Piece 6
is the first one a stranger can reach, so it carries the T4 review and a
staging proof with a workspace the sign-up check admits and one it refuses.

## Open questions for the review

1. Do the operator's AI clients accept resource metadata whose resource is a
   path parent of the server URL? The probe answers this.
2. Is one audience for both MCP servers acceptable, given the costs above?
3. Is the signed-out page safe enough as a first public surface? The review
   should attack it as a phishing page, as a scraping target, and as a place
   where operator text reaches a stranger's browser.
4. Should waiting schedules be new stored data in Core? The alternative is to
   save them at Create as schedules that post in the member's DM, which needs
   no new storage but posts somewhere the recipe did not promise.
5. What should happen to waiting schedules when someone other than the creator
   adds the Agent to the Channel, or when the creator picks another Channel?
6. Can an answer do harm inside instructions? It is the member's own Agent,
   but the page tells them the recipe wrote the instructions.
7. How should the host count an open without keeping anything about the
   visitor? A count per page load is simple and overcounts. A count per
   browser per day needs a cookie on a signed-out page.
8. Does the create route need to refuse a document that the host did not
   store, or is "no more than `create_agent`" enough?
9. Should a member with no right to install Chickpea in a new workspace learn
   that on the cover, before they try?
