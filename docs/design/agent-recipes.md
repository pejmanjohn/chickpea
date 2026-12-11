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
every finding and where it is resolved. A delta re-review then read that
revision against the code, and this revision closes its items too. They are
the R rows of the same table. Six things changed the most.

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

A version and a digest do not prove that anyone looked at the page. An AI
client that holds the working copy can compute both. So the confirmation page
carries a challenge, and only that page can obtain one.

- The host mints the challenge when it serves the confirmation page to the
  operator's signed-in browser, and at no other time. No MCP tool and no other
  route returns one.
- A challenge is a long random value. It is used once and it expires after 10
  minutes. The host stores only its digest.
- It is bound to the operator's account, the browser session that loaded the
  page, the action, the recipe, the version the page read, and a digest of
  exactly what the page showed. That digest covers the working copy and the
  public cover as a stranger will get it, including the byline.
- Minting a new challenge for a recipe cancels the earlier ones for it.

When the operator confirms, the host does all of the following in one
transaction. It consumes the challenge. It builds the cover and the byline
again from current data and compares their digest with the challenge's. It
publishes with a write that is conditional on the version and the working
copy's digest. It records the audit entry. If any step fails, nothing changes,
and the page reloads with the current copy and a new challenge. The byline
that goes live is the one the operator saw. If the operator's display name
changed in between, the confirmation fails and reloads.

Publish refuses while any problem is an error. Every publish alerts the
operators, the first one and each later one.

Only the operator's own sign-in can confirm. A session that began as support
access to a workspace is never an operator session for recipes, even when the
account it acts as is an operator's. When the host cannot tell which session a
request belongs to, or cannot tell whether that session began as support
access, it refuses.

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

A credential does not outlive its account's standing. The host checks all of
the following when it creates a credential and again on every call.

- The credential is not expired and not revoked.
- Its account is still an operator.
- The account's membership is active and not suspended.
- The account's workspace is active, and its sign-in binding is present and
  healthy, by the same conditions under which Chickpea would issue that
  account a token.

A call that fails any check gets not found. A check that cannot be completed
counts as failed. Nothing is cached between calls, so suspending the account
or its workspace stops the credential on the next call. The browser check for
an operator uses the same conditions.

The credential's value is shown once, to the operator who created it. It never
appears in a command's arguments, a stored command result, an audit entry, a
log line, telemetry, or the saved evidence of a probe. Records name a
credential by its ID.

This needs no change to Core's sign-in. The first draft's Core export for
bearer logins at a second path is withdrawn.

The credential can only draft, with one exception. A client that leaks it can
read and change working copies. It cannot publish, it cannot make a link live,
and it cannot change the content a visitor gets. The exception is
`turn_off_recipe`, which takes a live link offline. That is the safe
direction, and it stays so the operator can stop a link from the client they
are working in. Every turn-off alerts the operators, so one that nobody meant
is noticed. Only Publish in the browser turns the link on again.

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
Each digest is a SHA-256 over canonical JSON with every object's keys in code
unit order, so a digest does not depend on the locale of the host that
computes it.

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
  skills: { name: string; description: string; body: string }[] };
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
- A skill's `description` is required. It is not empty and holds at most
  1,024 characters, which is what `create_agent`'s write rules require
  (`skillsWriteProblem` in `src/config/agent-write-rules.ts`).
- `Connection.service` is a canonical catalog preset ID. An alias or a display
  name is refused, so the stored value has one meaning.
- A `time` question may target only a schedule whose cron names one minute and
  one hour, on every day or on one weekday. The answer replaces those fields.
  A weekday is asked only when the cron has one.
- The time is 24-hour `HH:MM`. The weekday is 0 to 6, and 0 is Sunday. The
  compiled cron keeps local time and is stored with the time zone. Nothing is
  converted to UTC.
- A `number` answer is a finite number within `min` and `max`. A `choice`
  answer is an option's ID, and the option's `value` is what gets substituted.
  Option IDs are unique within a question, and `default` names one of them.
- No two questions share a target. That means one question per placeholder
  name, one `time` question per schedule, one `schedule.on` per schedule, and
  one `skill.on` per skill. A `time` question and a `schedule.on` question may
  name the same schedule, because their targets differ.
- A placeholder name matches `[a-z][a-z0-9_]{0,39}`. It may not equal a
  built-in name, and it may not have the form of a schedule's time built-in.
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
every sample as a sample. Sample text takes no placeholders in the first
version. The validator refuses any `{{` in a sample block, so the page shows a
sample exactly as it was written, with or without answers.

The document holds no time zone, no Channel, and no byline. The first two
come from the visitor. The host writes the byline from the operator's
Chickpea display name when the recipe is published.

### Placeholders

A placeholder such as `{{target_cost}}` may appear in the instructions, in
skill text, and in a schedule's task. Compile substitutes the
answers in one pass over the original text. Text that an answer supplied is
never scanned again. No model takes part.

- Each placeholder has exactly one question, or it is a built-in. The
  built-ins are `{{workspace_name}}`, `{{channel_name}}`, `{{agent_name}}`,
  and `{{<scheduleId>_time}}`. The validator refuses a placeholder without a
  question and a placeholder question that nothing uses.
- A text answer is one line of at most 200 characters. It contains no `{{`, no
  control character, and no invisible formatting character other than the two
  that [Checks on content](#checks-on-content) allows. It also passes the
  mention rule below.
- The workspace name and the Channel name pass the same rules before they are
  substituted. They come from Slack, and the visitor does not control what
  they held yesterday. A workspace name that fails is replaced by the fixed
  text "your workspace". A Channel whose name fails cannot be chosen.
- An answer is never read from the page's address. A link cannot carry an
  answer, so nobody can send a link that fills in instructions.

A text answer becomes part of the instructions of the member's own Agent. One
review asked to forbid that. This note keeps it, because the member reads the
compiled instructions before Create and can change every line afterwards. The
answer reaches nobody else's Agent.

#### Missing values

Compile never leaves a placeholder in the text and never substitutes an empty
value.

- A text answer is trimmed. When it is missing or empty, the question's
  `default` is used. A text question without a `default` is required, and the
  review step refuses without it and names the question.
- A number, choice, time, or toggle question always has a default. A missing
  answer takes it. An answer that is present and invalid is refused. It is
  never replaced by the default.
- An answer that names no question is refused.
- A number is substituted as a plain decimal with no grouping and no exponent.
  `unit` changes only how the page shows the field.
- `{{<scheduleId>_time}}` may name only a schedule that a `time` question
  could target. It is written as the local time in 12-hour form, such as
  "9:00 AM". It is substituted even when the member turned that schedule off.
- `{{channel_name}}` is allowed only in a document with at least one schedule,
  because only then is a Channel asked.
- An optional document field that is absent is left out of the result. It is
  not written as an empty string.
- Compile fails if any `{{` remains in its output.

#### Substituted values and Slack

A substituted value sits in the Agent's instructions or in a schedule's task,
and the Agent may repeat it in a Slack post. Chickpea's reply path already
neutralizes broadcast mentions such as `<!channel>` and a plain `@here`
(`neutralizeSlackBroadcastMentions` in `src/slack/message-format.ts`). It
leaves user mentions, user group mentions written by ID, and Channel links
live. A substituted value must not be able to form one.

- A text answer, a `choice` option's `value`, the workspace name, the
  Channel name, and the Agent's name when `{{agent_name}}` substitutes it may
  contain no `<` and no `>`. Without them no Slack control
  sequence can be written, which covers `<@U…>`, `<#C…>`, `<!subteam^…>`,
  `<!channel>`, `<!here>`, and `<!everyone>`.
- None of them may hold an `@` at the start of a word. An address such as
  `ops@example.com` is allowed.
- A value is not only checked alone. After substitution, the compiler scans
  each compiled text that can reach Slack for a live mention or control
  sequence that the template and a value form together, for example a
  template that ends in `<@` before `{{name}}`. It refuses the document or
  the answers when one appears.
- These are refusals, not rewrites. The page asks the member to write the
  value without the character. A value is never changed silently, so the
  review shows exactly what was typed.
- Placeholders are allowed only in instructions, skill text, and schedule
  tasks. The Agent's name and handle, a schedule's name, every description,
  and sample text take none. No substituted value therefore becomes a string
  that Chickpea itself writes into Slack.
- If a later change makes Core write a pending schedule's text into Slack, it
  must pass through `escapeMrkdwn` in `src/slack/ui/text.ts`.

A test submits each sequence above as an answer and expects a refusal. A
second test compiles a recipe with allowed answers, runs the result through
the reply path, and expects no live mention.

Compile is a pure function. It takes a document, the answers, the name, the
avatar, the workspace name, the Channel, and a time zone. It returns the Agent
to create and the setup that waits on it. The compiled result passes the same
limits that `create_agent` applies and the stored schedule limits, measured
after substitution. Each compiled cron passes `canonicalCronExpression` and
the minimum interval between runs. The page shows the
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
- Invisible formatting characters are refused in every field and every
  answer. That covers every format character and every default-ignorable code
  point: the bidirectional controls, zero-width spaces, tag characters,
  variation selectors, and fillers. Two are allowed, because joined emoji need
  them: the zero-width joiner (U+200D) and variation selector 16 (U+FE0F). A
  value made only of those two is empty, and the sensitive-value checks read
  the text without them.
- Half of a surrogate pair is refused as a control character is.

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
| Instructions, skill text, names | the limits `create_agent` already sets |
| A schedule's name and task | the stored limits in `src/routines/validation.ts`, which are tighter than the MCP input schema: 80 characters for a name and 8,192 bytes for a task |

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

When the attempt came from a recipe, the page holds the recipe's address in a
form, so the visitor can try another workspace. The host's sign-in pages can
load session replay, and replay reads the page's content, not only its
address. So this variant is served under the recipe page's rules. It runs no
script and loads no replay, whatever the host's other sign-in pages do. A test
renders it with session replay configured and expects no script tag and no
content policy that would allow one. With no recipe on the attempt, the page
is what it is today. No other page outside the recipe's own address holds a
recipe's address.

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

### Time zones and daylight saving

- The time zone is chosen from a list: `UTC`, then
  `Intl.supportedValuesOf('timeZone')`. A value is valid when
  `Intl.DateTimeFormat` accepts it, which is the rule `isIanaTimeZone` in
  `src/routines/validation.ts` applies. `UTC` is always valid.
- The value is stored and compared by the runtime's resolved name
  (`resolvedOptions().timeZone`), and the review receipt covers that name. A
  legacy spelling and a canonical spelling of one zone, such as
  `Asia/Calcutta` and `Asia/Kolkata`, are therefore one value with one
  digest. Which of the two the runtime calls resolved depends on its time
  zone data, so the host and Core must run the same data, or a review made on
  one can fail its digest check on the other.
- The list starts on the zone from the member's Slack profile, by its
  resolved name. When that name is not in the list, it starts on `UTC`.
- A schedule runs at its local time in that zone, and a weekday is that
  weekday in the zone. Across a daylight saving change it behaves as every
  Chickpea schedule does, which `tests/routine-schedule.test.ts` pins. A time
  inside the hour that spring skips runs that day at the shifted time, so
  02:30 runs at 03:30. A time inside the hour that autumn repeats runs once,
  at its first occurrence. A run is never dropped and never doubled.
- Under the time field the page says that the schedule follows daylight
  saving changes in the chosen zone.

A test compiles a daily and a weekly schedule in a zone with daylight saving
and checks the next run on both sides of each change.

### What the visitor reviewed is what Create executes

The review step issues a review receipt. The host signs it, and it expires
after a short time. It is bound to the following.

- The signed-in member and their workspace.
- The browser session that reviewed. A receipt presented from another session
  sends the member back to review.
- The recipe and the number of the published copy that was compiled.
- A digest of the normalized answers, the name, the avatar, the Channel, and
  the time zone.
- A digest of the compiled result.
- A request ID that the host issued, and the time the receipt expires.

The receipt has one valid spelling. The host parses it against a strict list
of fields, writes it out again in canonical form, and refuses a receipt that
is not byte for byte that form. When the host's signing key rotates, the old
key verifies only receipts issued before the rotation, and only for one
receipt lifetime after it.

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
attaches the handoff to the request's environment under a symbol that only
Core's module holds. No header, body, or deployment variable can forge it.

```ts
type AgentRecipeHandoff = {
  slackUserId: string;      // the session's Slack user
  slackTeamId: string;      // the Slack workspace the session signed in to
  installationId: string;   // the installation the session and receipt belong to
};
```

The host takes all three values from the verified session and the review
receipt. It never takes them from the environment it is about to call. A
Slack user ID alone does not name a workspace: one person in an Enterprise
Grid has the same ID in every workspace of the Grid, and can be a member of
two installations. Core therefore refuses a handoff unless `installationId`
is the installation the environment is scoped to, and `slackTeamId` is that
installation's workspace. A session of one installation that reaches another
installation's environment is refused, even when its Slack user is a member
of both.

Core serves two recipe routes that accept only the handoff. They are outside
the paths a browser can reach, so a member cannot call them. Core exports the
request and response schemas, and the host builds and reads the calls with
them.

```ts
type AgentRecipeContextRequest = {
  services: string[];                         // the services the recipe names
};
type AgentRecipeContext = {
  workspaceName: string;
  channels: { id: string; name: string }[];   // ones this member may choose
  channelsTruncated: boolean;                 // the list may lack some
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
  expiresAt: number;                          // the receipt's expiry, in ms
};
type AgentRecipeCreated = { agentId: string; created: boolean;
  exists: boolean };                          // false once the Agent is deleted
type AgentRecipeRefused = { refused: 'not_ready' | 'request_conflict'
  | 'expired' | 'invalid' | 'channel_unavailable' | 'digest_mismatch' };
```

Both calls are a `POST` with a JSON body. Core counts the body's bytes as
they arrive and stops reading at a fixed cap, whether or not the request
declares a length.

| Status | Body | When |
| --- | --- | --- |
| 404 | none | The environment carries no handoff. Both routes |
| 403 | `{ error: 'forbidden' }` | Core will not act on the handoff. Both routes |
| 200 | `AgentRecipeContext` | The context call |
| 400 | `{ error: 'invalid_request' }` | The context call's body is not an `AgentRecipeContextRequest` |
| 200 | `AgentRecipeCreated` | Create made the Agent, or had already made it |
| 409 | `AgentRecipeRefused` | Create refused, and wrote nothing |
| 500 | `{ error: 'internal_error' }` | The call failed inside Core. Both routes |

The 403 is one answer for every cause, and it never says which. The causes
are a handoff for another installation or another workspace, a person who is
not an active member, a role that may not create Agents, and an installation
whose Slack connection is revoked or missing.

The context call reads Slack's Channel directory up to the bound that Core's
Slack transport already has. `channelsTruncated` is true when the list may
lack a Channel that the member could choose. That happens when the directory
is longer than the bound, when Slack does not say which private Channels the
member is in, and when Slack cannot be read. Create looks up the chosen
Channel on its own, so a Channel missing from a truncated list can still be
chosen by its ID.

On a create call Core does the following, in this order.

1. It checks the handoff against the environment and the installation's
   workspace, resolves the member from it, and checks that the membership is
   active. It then acts with that member's permissions, as `create_agent`
   does.
2. It parses the request. It refuses with `expired` when `expiresAt` has
   passed or lies more than 60 minutes ahead.
3. It looks up the replay record for the workspace, the member, and
   `requestId`. When one exists with the same payload digest, it returns the
   recorded Agent with `created: false` and checks nothing further. When one
   exists with another digest, it refuses with `request_conflict`.
4. It reads the chosen Channel from Slack and refuses with
   `channel_unavailable` unless the member may choose it at that moment. This
   check comes before the compile, because the compile substitutes the
   Channel's name and the digest check must never confirm a guess at the name
   of a Channel the member cannot see. It then validates the document and the
   answers again and compiles them. It refuses with `digest_mismatch` when
   its compiled digest differs from `compiledDigest`.
5. It refuses with `channel_unavailable` when Chickpea's own record of the
   Channel says it is archived.
6. It checks that a new Agent would resolve a usable model, at that moment.
   See [New workspaces](#new-workspaces). It refuses with `not_ready`.
7. It repeats every check of step 1 and refuses with the 403 unless they pass
   and resolve the same membership. Steps 4 to 6 wait on Slack and on the
   model provider. A member who is suspended or demoted in that time creates
   nothing, and neither does an installation whose Slack connection is
   revoked in that time.
8. It creates the Agent, its waiting setup, and the replay record in one
   transaction.

The membership is therefore checked at admission and again as the last check
before the write. No lock joins step 7 to step 8. A revocation that lands
between them, during one read of the store and no outside call, does not stop
that Create. The Agent it makes is private to its creator.

For the Channel in step 4, Core makes the same two Slack reads for every
Channel ID: the Channel itself, and the Channels the member is in. It makes
both whatever either one answers. A private Channel the member is not in, a
Channel ID that does not exist, an archived Channel, and a failed Slack read
all get the same `channel_unavailable`, after the same reads. Core writes no
log line for any of them. The only log a recipe route writes is the error
class of a failed call.

The route always creates a new Agent. It never updates or replaces one, and it
picks a free handle when the recipe's handle is taken. The Agent is created
with `unplacedDmAccess: 'creator_only'`, so only its creator can talk to it
until it joins a Channel. That is the rule in
[unplaced Agent DM access](unplaced-agent-dm-access.md), and it is what the
page tells the member.

A self-hosted Core serves no recipe page in the first version. The routes
answer not found without a host handoff.

### Create's replay record

A request ID alone cannot stop a second Agent. The pending setup clears during
normal use, and an Agent can be deleted, so neither can show that a request
already ran. Core keeps a record for that purpose in a new table of the config
store, `config_agent_recipe_creates`.

| Column | Holds |
| --- | --- |
| `workspace_id`, `membership_id`, `request_id` | The primary key. The workspace is the installation's workspace, the member is the one from the handoff |
| `payload_digest` | SHA-256 of the canonical JSON of the whole request except `requestId`. That covers the document, the answers, the name, the avatar, the Channel, the time zone, `compiledDigest`, and `expiresAt` |
| `agent_id` | The Agent this request created |
| `created_at`, `expires_at` | When the row was written, and the request's `expiresAt` |

A new store method, `createAgentFromRecipe`, runs one transaction.

1. It reads the row for the key again. If one is there, it returns it and
   writes nothing. The caller answers as in step 3 above.
2. It picks a free handle and inserts the Agent with its pending setup.
3. It inserts the replay row.
4. It deletes up to 100 rows whose `expires_at` is more than 24 hours past.

The Agent row and the replay row commit together or not at all. If two
requests with one key race, the primary key refuses the second insert, its
whole transaction rolls back with its Agent, and it answers from the first
row.

- Retention. A row is kept for at least 24 hours after `expires_at`. Core
  refuses a request whose `expiresAt` has passed, and the payload digest
  covers `expiresAt`, so no request can be admitted for a key after its row
  may be deleted. The 24 hours allow for clock difference.
- Deletion. Deleting or archiving the Agent leaves the row. A repeat after the
  Agent was deleted returns `created: false` and `exists: false`, and makes
  no second Agent. The host then opens Admin instead of the Agent's page.
- Privacy. The row holds no recipe ID. Its digest covers the member's answers
  with the document, so it does not identify a recipe, and it is gone a day
  after the receipt expires. `export_agents` and the archive never include
  it.
- Old stores. The route calls the new method without `withStoreFallback`. A
  state store on an older build has no such method, so the call rejects and
  nothing is created. Create never falls back to the insert that has no
  record.
- Storage contract. `src/config/storage-contract.json` gains
  `config_agent_recipe_creates` at version 1 under `tables`. `schemaVersion`
  does not rise, because raising it locks older builds out of the store. The
  table is created if missing each time the store opens, in
  `installChickpeaExtensions`, as the model role tables were. An upgraded
  store must equal a fresh one in the upgrade test. The config storage
  fixture is refreshed, and the configuration digest in `release.json`
  changes.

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

Readiness can change between the review and Create. A provider key can be
removed, or a default model can be cleared, and neither changes the compiled
digest. So the page's `ready` is advice, and Create decides.

- One function, `recipeAgentReady`, answers both the context call and the
  create call. It resolves the model for a user Agent with no model of its
  own through `resolveAgentModelPolicy` in `src/config/model-policy.ts`, and
  then checks that model with `resolveModelReadiness` in
  `src/config/model-readiness.ts`. That is the resolution a turn uses and the
  check `check_agent` makes.
- The create call runs it after every other check of the request. Only the
  second membership check follows it, and then the store transaction. When it
  fails, Core refuses with `not_ready` and writes nothing. The host shows the
  setup line again.
- The check reads provider state outside the config store, so it cannot be
  part of the insert's transaction. The gap is the membership check between
  them.
  That is accepted. An Agent that loses its model a moment after Create is in
  the state any Agent reaches when a provider is removed, and Admin already
  shows how to repair it.

A test removes the workspace's provider after the review step and expects
Create to refuse and to create no Agent.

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
  activation?: {                 // present while a start is unresolved
    id: string;                  // random, new for each start
    channelId: string;           // the destination, frozen
    actorMembershipId: string;   // the creator who pressed start, frozen
    schedules: { key: string; scheduleId: string;
      requiredConnectionAccountIds: string[] }[];   // frozen
  };
};
```

It holds no recipe ID and no link to the recipe. It is a copy, like the rest
of the Agent. Only schedules that the member left on are stored. The cron
already carries the time the member chose. `activation` is explained under
[A start is a fenced activation](#a-start-is-a-fenced-activation).

### Storage

- One nullable column on the Agent's row, `config_agents.pending_setup_json`,
  added if missing, as `unplaced_dm_access` was.
- `src/config/storage-contract.json` raises `config_agents` from 3 to 4 and
  adds `config_agents.pending_setup_json` at version 1.
- The column is not part of `CustomAgentConfig` or `ConfigAgentPatch`, and
  `updateAgent` does not name it. `updateAgent` reads the whole Agent, merges
  the patch, and writes every column it names. A column in that list is
  rewritten on every edit, and a value the build cannot parse is rewritten as
  empty. `first_ask` already stays out of the list for this reason.
- Only dedicated store methods touch the column. `getAgentPendingSetup` reads
  it. `createAgentFromRecipe` writes it with the Agent.
  `updateAgentPendingSetup` replaces it, conditional on the Agent's revision.
  The archive and the restore clear it.
- The state RPC gains two methods, not one for each store method. Both load
  their code on first use, so none of it is on the reply path.
  `configRecipe` carries the four config store methods above as request
  kinds. `routinesRecipe` carries the three steps of a start as request
  kinds. `verify:rpc-contract` passes each as an addition. No existing
  method is removed or retyped. Each method reads its request as untrusted.
  It checks the envelope, the IDs, and the lists before any step runs.
- Read old. A row written before the column existed reads as no pending
  setup. A record whose `version` the build does not know also reads as none,
  and the build leaves the stored value alone.
- Unrelated edits. Renaming the Agent, changing its instructions, or any
  other `updateAgent` call leaves the column as it was, from this build and
  from an older one, because neither names it.
- No caller of a new method uses `withStoreFallback`. A state store on an
  older build rejects the call, and nothing runs. The methods still reach
  production one host release before a recipe can be published. The delivery
  plan orders this.
- The Agent and its pending setup are one row, so Create cannot leave one
  without the other.
- Deleting the Agent deletes the record. Archiving the Agent clears it in the
  archive's own transaction, after any unresolved start is cancelled as
  described below. The archive snapshot does not hold it, so a restore does
  not bring it back. The restore clears the column too, and cancels a start
  it finds. This covers an archive made by a store on older code, which does
  not know the column. `export_agents` never includes it. An installation
  restore returns the row as it was stored.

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
- The caller may post schedules to that Channel. This is the check a
  schedule's own run makes, read from Slack at that moment. The conversation
  is a Channel of this workspace. It is not a DM or a group DM. It is not
  archived or frozen. A bot of the Agent is in it. The caller is in it,
  public or private, unless they are an Owner or Admin, of whom Admin's
  schedules policy asks no membership. Any other answer refuses the start.
  When Slack does not answer, nothing starts. Choosing a Channel makes the
  same check without the bot, because the Agent joins the Channel
  afterwards.
- For each waiting schedule, every service it names resolves to exactly one
  usable connection on the Agent. Those become its `requiredConnections`.

Each schedule that passes runs as the creator, like any schedule the member
creates.

- A schedule whose account is not connected stays waiting, and the page says
  which account it needs.
- The creator can choose another Channel before starting, or remove a waiting
  schedule. A waiting schedule's text is not edited in the first version. Once
  started it is an ordinary schedule and can be edited.
- A waiting schedule never falls back to a DM.
- When no schedule waits and every listed account is connected or dismissed,
  the record is cleared.

### A start is a fenced activation

Saving a schedule today takes two steps that do not commit together.
`executeSlackScheduleCommand` in `src/routines/slack-command.ts` writes the
routine, already active, and then binds its Agent reference in the config
store. Removing the waiting entry would be a third step. A crash between them
would leave a live schedule behind an entry that still says it is waiting. A
second press, a change of Channel, or a removal could then make a duplicate,
or leave a schedule posting where the creator no longer wants it. A start
therefore works as follows.

1. Record the intent. One conditional write on the Agent's revision sets
   `activation`. It holds a new random ID, the Channel, the creator's
   membership, and, for each schedule that passed the checks, the connection
   account IDs the checks resolved. These values are frozen. No later step
   resolves an account or reads the Channel again from anywhere else.
2. Stage each schedule. A routine is created in the state
   `pending_authority`, which a schedule to a DM already uses until it is
   bound. A routine in that state does not run. The staged routine holds the
   Channel and the creator and nothing else. It has no name, no task, no
   schedule, no revision, no work binding, and no Agent reference. The task
   stays in the Agent's record, which only its creator reads. Its ID is
   derived, `recipeRoutineId` over the Agent's ID, its credential
   incarnation, the activation's ID, and the schedule's `key`. One schedule
   in one activation can therefore become one routine at most, however many
   times the step runs, and two activations never share a routine ID. The
   step is one transaction, `saveRecipeRoutineInactive`. It first checks that
   the Agent's `activation` still has this ID and still lists this schedule,
   and writes nothing when it does not. A request that stalled and wakes
   after its activation was cancelled or replaced therefore cannot create a
   routine. The routine's pending row holds a digest of the routine, the
   Agent, the activation, the schedule, and the Channel.
3. Activate and remove in one transaction. A new routine store method,
   `activateRecipeRoutine`, does what `activateDirectRoutine` does for a DM,
   for a Channel. The routine store and the config store share one database.
   The method checks that the Agent's `activation` still has this ID and
   still lists this schedule with the derived routine. It checks that the
   routine is exactly as staged, at its first version, with no task and no
   reference, and that its pending row holds this start's digest. It then
   writes the task and the schedule into the routine, writes its first
   revision and its work binding, binds the Agent reference with the frozen
   member and the frozen accounts, and makes the routine active. It removes
   the schedule from `schedules` and from `activation`, and removes
   `activation` when it lists nothing more. A live schedule and its waiting
   entry cannot both exist after it commits, or both be missing.

**Nothing to read before activation.** A member of the Channel can read an
ordinary schedule there. A waiting schedule is its creator's alone, so no
routine read may return it before step 3 commits. A crash between steps 2 and
3 leaves a staged routine behind, and it must not be readable either.

- The staged routine holds no task, name, or schedule to return, and no
  revision.
- It has no work binding, so the content check finds nothing to decide from
  and answers the same for a member of the Channel as for anyone.
- The store's lists leave out a Channel routine that has a pending row. That
  covers Admin's schedules, the management reads, and Slack's schedule
  commands. The pending row decides, not the routine's state, so a disable
  does not bring it into a list.
- Releasing a staged routine removes its rows. It never ran and never held a
  task, so no tombstone is left to list.

**Stores on older code.** The project never downgrades, but a rolling deploy
can leave a store on older code serving these rows for a short time. That
store has no guard on its resume. It must not be able to turn a staged
routine into one that runs. Gating recipe writes until every store has the
guard was considered and rejected, because nothing tells one store what code
another runs. The design instead stages a routine that no code can run.

- A run reads its Agent reference first, on every build, and refuses a
  routine that has none. The creator's reference is written only in step 3,
  with the routine's task, in one transaction. No older control writes a
  reference.
- The older resume computes the next run from the routine's schedule. A
  staged routine has none, so that resume fails before it writes.
- An older store lists the staged routine, as a routine with no name. A
  person who may edit schedules in that Channel could disable it and then
  save a task of their own into it from Slack, which binds it to them. That
  is their own schedule, with their text and their authority, as if they had
  made one. It holds nothing of the creator's and never runs as the creator.
- Step 3 refuses a routine that is not exactly as staged. If an older store
  disabled it, changed it, or bound it, the start releases it. The schedule
  waits again with its task intact, and the creator's next start derives a
  new routine.
- An older archive does not clear the column and does not remove a staged
  routine. The staged routine still cannot run or be read. A restore by this
  code clears both. A restore by older code leaves the creator's own start
  in the record, and the next read here reconciles it with every check made
  again for the creator, so it finishes only where a new start would.
- An older delete removes the Agent's row, and the record with it. A staged
  routine it leaves behind holds nothing and can never run.

The activation's ID is the fence for every step. A request that stalled and
wakes after its activation was resolved or cancelled fails step 2 or step 3,
because the ID is gone, and writes nothing. Cleanup is fenced the same way.
The stores never take a routine's ID from a caller. They derive it from the
Agent, the activation, and the schedule, and a step that names any other
routine writes nothing. `updateAgentPendingSetup` refuses an `activation`
that names any routine but the derived ones. Cleanup removes a routine only
when it is the derived one, its pending row holds that activation's digest,
and no other Agent holds a reference to it. It can therefore never touch a
routine that a later activation created, or a routine of another Agent. A test stalls a
worker between steps, cancels the activation, starts another to a different
Channel, then resumes the stalled worker. The second activation must finish
with exactly one routine per schedule, and the stalled worker must leave
nothing behind.

**Reconcile.** Every read and every write of the pending setup first
reconciles an unresolved `activation`. So do archive and delete.

- For each schedule it still lists, reconcile runs steps 2 and 3 again with
  the frozen values. It acts for the frozen member, never for the caller, and
  it repeats the start's checks for that member. Both steps are safe to
  repeat. A routine that is already active with its entry gone is a finished
  step.
- When a check now fails, the schedule is released. Reconcile removes the
  staged routine by its derived ID, and removes the schedule from
  `activation` with a conditional write. It stays in `schedules`, and the
  page says what it needs.
- Cancelling an activation removes its staged routines by that
  activation's derived IDs before it removes `activation`. A crash during the cancel
  leaves `activation` in place, and the next reconcile finishes the cancel.
- Archive, restore, and delete cancel instead of finishing. They remove
  every staged routine of the Agent's unresolved start, by its derived IDs.
  Delete already removes the Agent's live routines through
  `deleteAgentRoutines`.

**Serialized changes.** Choosing another Channel, removing a waiting schedule,
dismissing the card, and a second start all reconcile first. Each then writes
with a condition on the Agent's revision, and each is refused while an
`activation` remains.

- Two starts at once. One wins the conditional write of step 1. The other
  reads the winner's `activation` and helps finish it.
- A start and a change of Channel at once. One write wins. If the start wins,
  the change applies only to schedules still waiting after reconcile, and the
  page says how many started in the first Channel. A started schedule keeps
  where it posts, as every schedule does.
- A removal applies only to a waiting schedule. Once step 3 has committed, the
  schedule is an ordinary one, and the member deletes it as such.

The new store methods follow the rule above for old stores. Staging is a new
method, not a flag on the existing save, because an older store would ignore
a flag and create the routine active.

Tests stop the start after each step and then press again, change the Channel,
and remove the schedule. Each expects one routine at most, none active behind
a waiting entry, and none posting to a Channel the record no longer names.
Tests also read every routine list, detail, revision, and content check
after a crash between steps 2 and 3, refuse each conversation a schedule may
not post to at a start and at reconcile, and send a malformed activation that
names another Agent's routine.

Admin gains four routes for the Agent's page. One reads the record with the
state of each item. One starts the schedules, and says why any schedule it
put back to waiting did not start. One cancels a start that stays
unresolved, as one does while Slack cannot confirm its Channel. One changes
the Channel, removes a waiting schedule, or dismisses the card. Each is an
Admin API route under the existing session and its checks, for the creator
only.

## The Agent page landing

After Create, the member lands on the Agent's page in Admin. While the Agent
has pending setup, the page shows a short card with what is left to do.

- The accounts to connect, required ones first. Each opens the Agent's
  existing connection flow in Admin for that service. Every way that flow can
  end returns to this page, as described below.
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

### Coming back from a connection

A connection started in Admin ends in one of three ways today.

| How it ends | Today | Change |
| --- | --- | --- |
| An OAuth redirect (`mcpOAuthAdminRedirect` and `apiOAuthAdminRedirect` in `src/admin/routes.ts`) | Returns to the Agent's page | None |
| A sign-in tab that Admin opened (`renderManagedSignInReturnPage`) | The tab closes itself, and the Admin tab behind it is the Agent's page | None |
| A setup link's success page (`renderManagedConnectionSuccessPage` in `src/management/connector-landing-page.ts`) | Says the tab can be closed, with no way back | Gains a link back to the Agent |

The success page gains one link, "Back to <Agent name>", when the setup began
in Admin.

- Core builds the address from the setup record's own Agent, which the page
  already has. Nothing in the request can set or change it. No `return` or
  `next` parameter is added.
- The Agent ID must match `AGENT_ID_PATTERN`. The address is
  `/admin/agents/<id>` with the ID encoded, and it must pass
  `safeSetupDestination` in `src/auth/setup-handoff.ts`, which accepts only a
  path under `/admin` with no query, fragment, or host. That function answers
  `/admin` when it rejects a path, so the check is that its answer equals the
  intended Agent address exactly. If either check fails, the page shows no
  link.
- A setup that began in Slack or in an AI client keeps the page it has today.
- A member whose session has ended signs in and lands on the same address,
  through Admin's existing sign-in destination.

The link is for every Agent, not only one a recipe made. A member who connects
an account from any Agent's page gets the way back.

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
no recipe ID on it, and the host stores no list of Agents per recipe. Create's
replay record names the Agent and no recipe, and it is deleted a day after
the review expires.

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
- No call sequence on the recipes MCP makes a link live or changes the content
  a visitor gets. A second test holds the one exception, which is that
  `turn_off_recipe` takes a live link offline and alerts the operators.
- A credential whose account or workspace is suspended is refused on its next
  call, for every tool.
- Repeating a Create never makes a second Agent, including after the first
  Agent was deleted.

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
| C2 | Core | Pending setup and Create's storage. The column and the replay table, the contract versions, the dedicated store methods, the inactive Channel schedule and its fenced activation, delete and archive handling, the Admin routes that read the record and start schedules | T3, storage and authorization | C1, the inactive schedule probe |
| C3 | Core | The host handoff and the two recipe routes, with the replay check and the readiness check at Create | T3, auth boundary | C2 |
| C4 | Core | The Agent page card, and the link back from a setup link's success page | T2 | C2 |
| H1 | Host | Pin Core at C1 or later. Recipe storage, the operator credential with its check on every call, the turn-off alert, and the recipes MCP for drafts | T3 | C1 merged, the client probe |
| H2 | Host | Pin Core at C2 or later. The recipe page for its operator only, with the review bar and text edits. Every other viewer gets not found | T3 | H1, C2 merged |
| H3 | Host | Pin one Core commit that holds both C3 and C4. The visitor's flow, sign-in return, the refusal sentence on a page without script, the session-bound review receipt, Create, counts, and Publish with its challenge | T4, with T3 code | H2, and C3 and C4 merged in one tree |

The order is C0 and H0, then C1, then H1 and C2 side by side, then C3 and C4,
then H2, then H3.

- Publish does not exist before H3. Until then every recipe is a draft that
  only its operator can open. No stranger can reach a recipe page, and no link
  can be live without a working Create.
- H2 carries C2's column, table, and store methods to production one release
  before H3 makes Create reachable.
- A production deploy of any piece needs the maintainer's grant in the thread.

### Release gates

Each gate below blocks the step it names. None is implied by another.

| Piece | Gate | Blocks |
| --- | --- | --- |
| C2 | The storage tests listed below, on the fixture of the previous contract | merge |
| C2 | T3's live check, an in-place update of a lane that holds existing Agents | merge |
| C2, C3 | A security-focused delta review, and the train's full regression | merge |
| H1, H2, H3 | A passed batch smoke on exactly the Core commit that release pins. The commit is a train's tip. A smoke on an earlier pin does not carry over | production |
| H1 | The host's full promotion, because H1 adds host storage. The standard promotion is not enough | production |
| H2 | The host's standard promotion. It adds no host storage and no secret | production |
| H3 | One pinned Core commit whose tree holds both C3 and C4. Both merges are ancestors of the pin, and the pin is the tip of a train that passed its full regression. Pinning one and patching in the other is not allowed | merge of H3 |
| H3 | The host's full promotion, because H3 adds host storage and a signing secret | production |
| H3 | The staging proof, end to end, before any production deploy | production |

C2's storage tests exercise four behaviors.

- Read old. A store written by the previous contract opens, and every Agent
  in it reads as having no pending setup. A record with an unknown `version`
  reads as none and is left as stored.
- Unrelated edits keep the record. An Agent with pending setup is renamed and
  has its instructions changed through `updateAgent`, and the record is byte
  for byte the same afterwards. The same edit is run with the column list of
  the build before C2, with the same result.
- Archive. Archiving clears the record and deletes the inactive routines of
  an unresolved start. Restoring brings back neither, and starts no schedule.
- Delete. Deleting the Agent removes the record and its routines, and leaves
  Create's replay row, so a repeated Create returns `exists: false`.

C2's live check covers what a lane can hold before any recipe exists. After
the update, existing Agents read as before, and an ordinary edit, an archive,
and a restore of an existing Agent behave as before. A lane has no host
handoff, so it cannot create an Agent with pending setup. The first live
record is made in H3's staging proof, which repeats the rename, the archive,
and the restore on an Agent with pending setup.

H3's staging proof uses a workspace that already has Chickpea, a new workspace
the sign-up check admits, a new workspace it refuses, and a person without a
membership. The companion note lists its cases.

## Probes before code

| Assumption | Probe | Blocks |
| --- | --- | --- |
| Each authoring client can send a fixed request header to an MCP server | Connect Claude Code, Codex, and ChatGPT to a stub | H1 |
| A model resolves for a new Agent in a freshly installed hosted workspace | Read `ready` on a new workspace on a lane | C3 |
| A routine in `pending_authority` with a Channel destination never runs, is returned by no list, and can be made active only by its activation | A test against the routine store before the activation is built | C2 |
| Every catalog preset a recipe may name can be started from the Agent's page | Start each on a lane | C4 |
| The browser allows the cover's form to follow the sign-in redirect to Slack under the page's content policy | Press it in Chrome and Safari on staging | H3 |

## Review findings and resolutions

C is the first review and G is the second. S is the security review of the
code for pending setup. R is the delta re-review of the
first revision. R1 to R7 are its remaining problems, and the two rows after
them are the work it still asked for on C10 and C6. Numbers are the reviews'
own.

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
| R1. A recipe credential outlives suspension, and its value can reach receipts and telemetry | Accepted | [How the recipes MCP authenticates](#how-the-recipes-mcp-authenticates). The account's standing is checked at creation and on every call, and the value is kept out of every record. The turn-off exception is stated and tested in [Acceptance criteria](#acceptance-criteria-that-hold-the-rulings) |
| R2. Publish has no proof that the operator saw the page | Accepted | [Publishing is confirmed in the browser](#publishing-is-confirmed-in-the-browser). A single-use challenge is minted only by the confirmation page and bound to the session, the action, the recipe, the version, and the exact public cover with its byline |
| R3. Create has no atomic replay record | Accepted | [Create's replay record](#creates-replay-record). One transaction writes the Agent and the record. Retention, deletion, and the storage contract are stated there. Session binding and the receipt's canonical form are in [What the visitor reviewed is what Create executes](#what-the-visitor-reviewed-is-what-create-executes) |
| R4. Recovery of a start can conflict with a change of Channel | Accepted | [A start is a fenced activation](#a-start-is-a-fenced-activation) |
| R5. The refusal form exposes the recipe's address to session replay | Accepted | [Sign-in return and the sign-up check](#sign-in-return-and-the-sign-up-check). The recipe variant is served without script |
| R6. Create does not recheck readiness | Accepted | [New workspaces](#new-workspaces), and step 6 of the create call |
| R7. Release gates are implicit | Accepted | [Release gates](#release-gates) |
| R, on C10. Missing optional values, duplicate targets, time zones and daylight saving, and mentions in substituted values | Accepted | [Missing values](#missing-values), [Substituted values and Slack](#substituted-values-and-slack), [Time zones and daylight saving](#time-zones-and-daylight-saving), and the target rules in [The recipe document](#the-recipe-document) |
| R, on C6. The connector success page ends without a way back to the Agent | Accepted | [Coming back from a connection](#coming-back-from-a-connection) |
| F1. A stalled start can recreate an old routine after its activation is cancelled | Accepted | [A start is a fenced activation](#a-start-is-a-fenced-activation). Routine IDs include the activation's ID, and save, bind and cleanup are fenced by it |
| F2. The refusal page's form policy blocks the retry's redirect to Slack | Accepted | The private companion gives the refusal variant the cover's form policy |
| F3. Mention checks miss `{{agent_name}}` and sequences formed across a placeholder boundary | Accepted | [Substituted values and Slack](#substituted-values-and-slack) |
| F4. The setup sanitizer answers `/admin` when it rejects a path | Accepted | [Coming back from a connection](#coming-back-from-a-connection) |
| S1. A staged routine discloses the creator's waiting task before activation | Accepted | [A start is a fenced activation](#a-start-is-a-fenced-activation). The staged routine holds no task, and step 3 writes it. The lists leave a staged routine out |
| S2. A store on older code can resume a staged Channel routine | Accepted | [A start is a fenced activation](#a-start-is-a-fenced-activation), "Stores on older code". The Agent reference is published only in step 3, and a staged routine has no schedule to resume |
| S3. A start substitutes Channel visibility for schedule authorization | Accepted | [Starting schedules](#starting-schedules). The start and reconcile make the check a schedule's run makes |
| S4. Internal RPC input can defeat the cleanup fence | Accepted | [A start is a fenced activation](#a-start-is-a-fenced-activation), [Storage](#storage). IDs are derived, cleanup checks the digest and the owning reference, and requests are validated |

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
    before Create. The same line appears if the workspace stops being able to
    run one between the review and Create.
16. The page that confirms a connection, for a setup started in Admin, gains
    a link back to the Agent. This shows for every Agent, not only one a
    recipe made.
17. The time zone is chosen from a list of zone names. A line under the time
    says that the schedule follows daylight saving changes.
18. A text answer with `<`, `>`, or a word that starts with `@` is refused
    with a line that asks the member to write it without that character.
19. The publish confirmation expires after 10 minutes. Confirming a stale one
    reloads the page with the current copy.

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
6. `turn_off_recipe` stays on the recipes MCP, and every turn-off alerts the
   operators. The stricter choice is to turn a link off only in the browser.
   The default is to keep the tool.
7. The link back to the Agent shows on the connection success page for every
   Agent. The default is to show it for all.
