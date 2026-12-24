# Event triggers

A tool such as GitHub, Stripe or Sentry sends a signed webhook. Chickpea
starts one Agent, which posts in a Slack channel its owner chose, or stays
quiet. Teammates reply in the thread as they do under a scheduled post.

Risk class: T4, because Chickpea starts keeping text that strangers wrote.
The code is T3 work: storage, a public endpoint and secrets. This note is the
design that T4 requires before code. Its sibling is
[Callable Agent runs](callable-agent-runs.md).

## The rules

1. An event never decides anything. The task, the channel, the connections
   and the member the run acts as come from the saved trigger.
2. An event run sees the Agent's instructions and skills, the saved task, the
   event, and what its tools return. It may use the connections saved on the
   trigger, web search, web reading, and display components. It gets no Slack
   history, Slack tools, memory, files, images, repositories, coding
   workspace, browser or website logins.
3. Events never use a schedule's start budget, and a running event never holds
   up a due schedule. They do share the workspace's model plan or credits.
4. A sender learns nothing about a trigger until its signature is right.
5. Events work on whatever the workspace uses to pay for models, exactly as
   its schedules do.

## An event run is a routine occurrence

A trigger is one `routines` row with `trigger_kind = 'event'` and no next run.
Its run is one `routine_runs` row with `trigger_source = 'event'`, dispatched
as the same `schedule` signal. That brings, with no new code: the runs-as
check before every run, pausing when access breaks, the saved connection list
(`src/routines/agent-authority.ts`), `no_op` silence, post recovery, and a
thread that the Agent owns.

It also brings subscriptions. `scheduledEngineAccess`
(`src/routines/engine-turn.ts`) admits a stored `schedule` signal tied to one
running occurrence, and an event run is one. Neither the engine nor
`src/config/engine-authority.ts` changes. On a deployment serving many
installations, a subscription answers Slack messages only, so events there
use a key or credits, as schedules do.

## No schedule surface sees a trigger

A trigger shares the routines table, and about twenty places take a routine's
ID: Admin, Slack commands, the management service and MCP. Checking each one
missed some in two reviews. So the store's `getRoutine` answers that a
trigger's ID names no schedule, and its lists leave triggers out. Only code
that runs, posts or settles a run asks for `getRoutineOrTrigger`. A caller on
an older build cannot ask, so it is told the same.

## What narrows an event run

Taking the Slack tools away is not enough. Images, files, repositories and the
coding workspace each mount on their own, and the host itself puts 20 Slack
messages and the Agent's memory into a scheduled run's prompt. So one fact,
frozen when the run is dispatched, decides all of it:

```ts
interface RoutineExecutionInitialData {
  runtimePlan: RuntimePlanV2;
  requestedModel: string;
  events?: number;            // present exactly when trigger_source is 'event'
  connectorUsageCorrelation?: { operationId: string; runId?: string };
}
```

- **Compile.** The plan is built from the Agent without its repositories and
  website logins, with no image role, browser or coding workspace.
- **Prompt.** An event run reads no Slack history and no memory. It keeps the
  delivery check that Slack access has not changed.
- **Render.** Artifact tools are off. The Slack principal still exists, because
  the engine checks who a run acts as, but it mounts no tool family.
- **Dispatch.** The store refuses an envelope whose `events` is not the number
  of events bound to its run, or that has one on any other run.

The creation data is a strict object. A release that does not know `events`
refuses the run instead of giving it a schedule's tools, so a mixed deployment
fails closed. The data is stored with the run, so a reattached or repaired run
cannot gain a tool.

## Requests write to an inbox. The heartbeat starts runs.

The store allows one active run per routine, eight starts in 15 minutes and
four runs at once for the whole deployment. A request therefore cannot start
a run. It inserts one row and answers. The heartbeat, each minute, turns
waiting rows into runs after it has claimed the due schedules.

```sql
CREATE TABLE IF NOT EXISTS routine_event_sources (
  routine_id TEXT PRIMARY KEY, scheme TEXT NOT NULL,
  filter_json TEXT NOT NULL, correlation_path TEXT);

CREATE TABLE IF NOT EXISTS routine_events (
  id TEXT PRIMARY KEY, routine_id TEXT NOT NULL, dedupe_key TEXT NOT NULL,
  event_type TEXT NOT NULL, received_at INTEGER NOT NULL,
  status TEXT NOT NULL,          -- pending, started, dropped
  occurrence_id TEXT, body TEXT, correlation_hash TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS routine_events_dedupe
  ON routine_events (routine_id, dedupe_key);
CREATE INDEX IF NOT EXISTS routine_events_pending
  ON routine_events (routine_id, received_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS routine_events_occurrence
  ON routine_events (occurrence_id) WHERE occurrence_id IS NOT NULL;
```

One run takes the oldest waiting event of its trigger. When that event has a
correlation key, the run also takes the waiting events with the same key, at
most ten and 64 KiB together. Five webhooks about one pull request cost one
run. An event that arrives while the run works waits for the next one.

That next run replies in the thread of the first post about the same thing. The
store picks the thread when it starts the run and keeps it on the run, so a
retry and a read back look in the same place. A run that posted nothing hands
its thread on. If somebody deleted the thread, the result is posted at the top
level and starts the subject's new thread. A subject is remembered for seven days after its last event, as long as
the keys that keep repeats out. The run is told that it replies, and not what
the earlier post said.

Both writes are one transaction in the state store:

- **Accept.** Check that the trigger is active, look for the duplicate, count
  what waits, insert.
- **Promote.** Check that the trigger and its runs-as reference are active,
  choose the events, insert the run at the trigger's current version, and bind
  exactly those events to it.

Pausing, disabling or deleting a trigger, or archiving its Agent, drops its
waiting events. An edit does not: they run under the definition the owner last
saved. A waiting event is dropped after 24 hours. Run now and the schedule
tools refuse a trigger.

| Limit | Value |
| --- | --- |
| Event runs at once, whole deployment | 2, beside the schedules' 4 |
| Event starts in 15 minutes, whole deployment | 4, beside the schedules' 8 |
| Event starts per trigger per day | 50, then its events wait, with one notice a day |
| Events waiting per trigger | 50, then `429` |

The two budgets are counted separately, in the claim, in the insert, over 15
minutes and over a day. Counting events against the schedules' limits would
let a busy repository skip someone's daily report.

Admission awaits one run before it starts the next. On Node, one heartbeat
also finishes before another begins. Events therefore have their own admission
loop, which no schedule waits for.

The run's deadline starts when the event becomes a run, not when it arrives.

## The payload

The request body is at most 256 KiB. The filter and the correlation path read
all of it. What is stored is trimmed: long strings and long lists are cut and
text that looks like a credential is redacted, until it fits 16 KiB. A refusal
would lose the event, because GitHub does not send it again.

`prepareRoutinePrompt` places the stored events in a block above the current
request, under a host sentence that calls them untrusted data. `<`, `>` and
`&` are written as JSON escapes, so no payload can close the block or imitate
a host marker. The saved task stays the current request. The rendered prompt
is frozen in the dispatch envelope, so a run that reattaches reads the same
bytes. `routine-execution.ts` already treats no URL in it as typed by a
person and refuses its words in a URL the model writes.

| Copy | What happens to it |
| --- | --- |
| Waiting or dropped events | Deleted when dropped, or after 24 hours |
| A run's events, and the prompt in its envelope | Deleted 24 hours after the run has ended and its post is settled |
| A preview's event, prompt and answer | Deleted an hour after it ends |
| The work ledger | Never written. It records that the input was an event. |
| Copies kept to improve Chickpea | None. An event run is not copied. |
| Rows that prevent duplicates | Kept seven days, without a body |
| A portable export | Leaves out the inbox and the prompt in a run's envelope. A full one, for a restore, keeps both. |
| The run's own object | Keeps its prompt, as it does for every schedule |
| The post, its thread and the saved result | Kept, as for every schedule. They can repeat what the event said. |

## The endpoint

`POST /webhooks/:triggerId` on a standalone deployment. On one serving many
installations, `POST /webhooks/i/:installationId/:triggerId`, with the
environment scoped by the host. The address is the trigger's own ID, a hash
of who made it and of their request's random key. It is hard to guess, but the
signature is what grants access.

1. Check the method, the ID's shape, and that some sender's signature header is
   there. A request without one is read only as far as an offer of a secret goes, a
   kilobyte, and costs the store nothing unless it is one (below).
2. Read at most 256 KiB, else `413`.
3. Read the source, its secret, and whether the installation is closed for the
   repair of its Slack app. A closed one answers as an unknown address does. The
   gate that closes every other path leaves this one to check for itself.
4. Check the timestamp, within five minutes, where the scheme signs one, and
   the HMAC over the raw bytes. An unknown source and either failure get one
   identical `401`.
5. The sender's own test of the address, such as GitHub's `ping`, answers
   `200` and starts nothing.
6. A paused trigger answers `200` and stores nothing, so the sender does not
   switch the endpoint off.
7. An event the filter leaves out answers `200` and stores nothing.
8. A duplicate answers `200`. A full inbox answers `429`, and a store that does
   not answer `503`, both with `Retry-After: 30`. Zendesk tries again only when
   that is under a minute.
   Otherwise the event is stored and the answer is `200`.

The answer is `200` and not `202`, because Linear counts any other status as a
failure and may switch the webhook off. Sentry waits one second for it.

One request can carry several events. Klaviyo puts up to a thousand in a list,
and Attio keeps the right to. Each is an event of its own: it has its own type and
key, meets the filter by itself, and is stored without the rest. If the inbox fills
on the way, those already stored stay and the answer is `429`. The sender then sends
all of them again, and those are known. More than a thousand in one request, or a
batch over 256 KiB, is refused, so a topic as busy as opened emails does not suit a
trigger.

Each scheme is one row of a table: the headers, what is signed, the encoding,
and where the event's ID and type are. An event is a duplicate by its ID only
when the scheme signs that ID. Otherwise its key is the hash of the signed
body, because anyone who holds one signed request could change the header. Such
a request can be replayed after the seven days that its key is kept. Zendesk is
the exception. An admin writes its body and its signed time counts seconds, so
two updates can sign the same thing. Its unsigned delivery ID is the key, and
changing it replays a request only for the five minutes its signed time lasts.

Linear tries again after a minute, an hour and six hours, and does not say
whether it signs a new time, so its window is eight hours. Its key is a hash of
the body without that time, and is kept for longer, so a repeat is known either
way and no replay gets in. Customer.io and Klaviyo try again for days and do not say
either. They sign each event's ID, so their window is a day by the same reasoning.

Attio signs neither an ID nor a time, and says only which record an event is about.
Something is created once, so its body is the key, as for GitHub. The same field can
change twice, and then both bodies are the same bytes. Only Attio's delivery ID tells
them apart, and it is not signed: whoever held one such request could start the
trigger with it for as long as its secret lasts. So only creations are taken, and the
dialog offers no other event of Attio's.

Jira and PagerDuty sign no time for the request, but their bodies say when the event
happened. One that says it is more than six days old is refused, so a copy is turned
away before its key is forgotten. One that does not say is taken.

Klaviyo signs the body and then the time, with nothing between them. The time is
taken only in the one spelling that Klaviyo sends, so the same signed bytes cannot be
cut in another place.

The body is read by its own bytes, never by a header, because an unsigned header
could make one signed request read as two events. GitHub's and Sentry's event
types do come from unsigned headers. Whoever holds a signed request could
relabel it past a type filter, so a filter that must hold belongs on a field.

| Scheme | Secret comes from |
| --- | --- |
| Standard Webhooks, GitHub, Jira, PostHog, Klaviyo | Chickpea, shown once |
| Datadog, Amplitude, Salesforce, HubSpot | Chickpea, shown once, as a password |
| Stripe, Sentry, Linear, Zendesk, PagerDuty, Granola, Attio, Customer.io | The provider, pasted in Admin |
| Notion | The provider, which posts it to the address, and the owner takes it back there |

A custom sender uses Standard Webhooks, which signs an ID and a time. A bare
HMAC over the body has neither, so two equal events would look like one.
PostHog and Granola use it too, and have rows of their own because each names its
events in its own way.

Notion makes a token, posts it to the address once, and signs with it after somebody has
pasted it back in Notion. Nothing vouches for that first post: whoever knows the address
can send one, and any editor of the Agent can work the address out. So what comes is an
offer and not a secret:

- it is kept apart from the secret, under a key of its own, `event_source.<id>.offer`,
  encrypted like it. Nothing is ever checked against it;
- the first one stays until the trigger's owner says that Notion refused it, and then the
  next is kept. If a later one took its place, the owner could take Notion's token there,
  open the page again, and say yes to a stranger's that had come meanwhile. A stranger who
  is first, again and again, can keep somebody from finishing the setup, and no more;
- it is kept only for a trigger of a sender that works this way, and only until that
  trigger has a secret. Pausing the trigger does not open it again, or any editor could
  change who may send to it. To verify a new subscription, make a new trigger;
- it becomes the secret when the trigger's owner says that Notion took it. The page sends
  back the very token that it showed, and only the one that is kept now is taken: a page
  left open could still show one that was refused since. Notion refuses a stranger's token, so only an
  owner who says yes all the same gives a stranger the trigger;
- it is letters, digits, `-` and `_`, so that text from a stranger, shown to the owner,
  is no link and no message;
- it is known by its body alone, which holds the token and nothing else. Nobody says
  whether Notion signs this post, and what it is signed with proves nothing yet;
- whoever sends one gets the same `200` at once, before anything is looked up, whatever is
  at the address and whatever becomes of it.

This was tried with a real workspace on 2026-12-24. The token is `secret_` and 43 letters
and digits, and Notion takes the first one after it was sent again. The first event came
within seconds, and an Agent read the page a minute after somebody had begun to write it.

Notion signs each event's ID and time, and also which try it is, so the ID is the key. It
tries for a day. An event more than six days old is refused, as Jira's is.

Admin suggests no task about comments, because a comment's event holds no text and the
Notion connection cannot read comments. Nor does it suggest one for pages that are done:
an event says that some property changed and not which by name, and a run is not told what
the last one posted, so a page that is done would be announced at every later change.

Datadog, Amplitude and Salesforce cannot sign, and HubSpot's workflows sign only for an
app that somebody has built. They can send a header, so they send a password there: in
`X-Chickpea-Secret`, and from HubSpot in `Authorization`, the one header that its own
page shows. The maintainer accepted this for these four on 2026-12-24. It is weaker than
a signature in two ways, and nothing here mends either:

- whoever sees one request, or the settings page of the app, can send events of their
  own until the password is replaced. Anybody who administers the app can see it;
- it vouches for whoever sent it and not for what they sent, so there is nothing to
  check a time against, and an ID in the body only keeps honest repeats apart.

So Chickpea makes the password, 32 random bytes, and takes no pasted one. It is
compared by hash, so the time taken says nothing of it. It works only for a trigger of
one of these four, and only in that one's header: a sender that signs is never let in by
its secret. Cloudflare's own logs hide `Authorization`, and any header with "secret" in
its name, which is why ours has it. That is a rule of theirs and covers no proxy that an
owner puts in front, so nothing of ours logs the headers of a request either. The person
who sets the trigger up is told what it means for them. A trigger can still do no more
than its owner allowed, 50 times a day.

Datadog and Salesforce send a body that their owner writes. Admin gives Datadog's to
paste, made only of names that Datadog also uses in its own suggestion or that hold no
quotes, since a body that is not JSON is no event. For Salesforce it gives a sample
that starts the trigger it is for, with a place for the ID of the flow's run. Without
it a record that changes back and forth would look like a repeat. HubSpot takes a body
only as rows of a key and a value, and has no ID for a workflow's run. So Admin asks for
the event's name, the record's ID and when it last changed, and the body tells a repeat.
HubSpot does not say that it sends the same bytes when it tries again. If it did not, an
event whose first answer was lost could be handled twice.
HubSpot can also send every property of a record. That is not what Admin suggests: it
can be hundreds of fields, and most would be cut before the Agent reads them.

Secrets are kept by `ConnectionSecretSettingsStore`. It encrypts only the keys
that `src/config/connection-secret-keys.ts` names and stores any other key as
plain text, so `event_source.<id>.secret` and `.offer` are named there. A test reads every
table and finds no secret. The state store deletes both in the transaction that
deletes the trigger, or the Agent that owns it, and the offer in the one that saves
the secret.

In front of this, a standalone owner's firewall and the Cloud host each limit
requests, body size and upload time for `/webhooks/*`. Core does not.

### Who may do what in Admin

A trigger's runs use the connections of the member it runs as, who is the
person that made it. Whoever holds its secret decides what those runs read. So:

| Who | May |
| --- | --- |
| Anyone who may edit the Agent | Pause and delete the trigger, even without seeing what it says |
| The same, if they can read its Channel | Read it, and resume it |
| The member it runs as, while they are in its Channel | Edit it, and replace its secret |

An editor who cannot read the Channel still gets the trigger's ID, to stop it,
and so could work out its address. The address is no secret: without the signing
secret it answers as an address that does not exist.

Stopping a trigger takes the right to edit its Agent, so a trigger runs only
while its member has that right. If they lose it, the next event stops the
trigger, before any connection is used. Admin shows that it needs attention.
Nothing is posted in the Channel, because a post needs the member's access too.

Slack is asked about the Channel on every request. When it does not answer, the
trigger is shown without its contents. Making or editing one needs the member to
be in the Channel, a public one too, because its runs need that.

Both ends are set up once the sender signs a request with the secret that the
trigger has now: its own test, an event, or one that the filter leaves out. The
store keeps which secret that was, written once for each, so a new secret makes the
trigger wait for its sender again. Whoever set it up sees it happen. GitHub sends its
test at once. A sender that sends none is seen with its first event.

A trigger and its source are saved in one transaction, then it is bound to its
Agent, and its secret is saved last. A trigger that is not bound as it is saved
starts nothing, and its events wait.
One without a secret takes nothing, and its tab says that it needs one. That is
how the triggers of a sender that makes its own secret begin, because it
shows the secret only once it has the address.

A repeated request:

- finds the first trigger, since its ID comes from the request's idempotency key
  and content;
- binds only the version that it saved itself, so it never gives a later edit
  the connections that edit took away;
- never shows or replaces a secret. Each secret names the one it replaces, and
  the state store checks that in the transaction that saves it. The same check
  keeps no secret for a trigger that was deleted meanwhile.

A trigger's ID starts with `trigger_`, and the store gives no schedule such an
ID. The places that count an Agent's schedules hold only the ID, so that is how
they leave triggers out.

A filter has event types, exact or ending in `.*`, and at most five field
conditions that must all hold: `is`, `is_not`, `contains` or `exists` on a
dotted path. A value is compared as text, because whoever writes the condition
cannot see whether the sender's `7` is a number. There are no expressions to
evaluate.

### On a host that serves many installations

Core gives out no address there until the host says that it serves them
(`configureHostedEventIngress`). The host says so from the module that has the
route, which its entry imports statically, so a build that lacks one lacks both. Until then Admin makes no trigger,
and nobody is given an address that answers not found.

The host does what Core cannot do for one installation alone:

- make Core's first checks before it looks for the installation
  (`openEventRequest` in `src/events/answers.ts`). Otherwise a request that is
  too large would be told so only where the installation exists. They also say what to
  answer where nothing takes the request, because an offer of a secret is never refused;
- find the installation that the address names, and hand Core its environment
  and the body as it came. An ID that the host does not know never reaches a
  store, because naming one makes it;
- answer for one that is unknown, suspended or ended with that answer of Core's,
  and with `503` and `Retry-After: 30` when it cannot tell. Status, headers and
  body then say nothing about which installations exist. The time an answer
  takes still can, and the ID is already public in every Agent's avatar address;
- write the address that Admin gives out, with a mark that only the host can
  make, from both of the address's IDs. It then knows its own addresses from
  made-up ones before it looks anything up. It takes the mark off before it
  hands Core the request;
- limit requests for `/webhooks/i/*`, by address, and those without a right mark
  by installation too. An address is its two IDs as Core decodes them, whatever
  its mark or its spelling, or one address would have many limits. Requests for made-up addresses must not use up what a
  real trigger's events need, because GitHub does not send again after a `429`.
  An address whose mark is no longer right still works, within that second
  limit: a sender keeps the address it was given for years. Senders
  such as GitHub post for many customers from the same machines, so a limit on
  where a request comes from would refuse one customer for another's events. A
  request over the limit gets `429` and `Retry-After: 30`, as a full inbox does.

Every installation has its own store, so each limit in this note that counts a
whole deployment counts one installation there.

### What the form asks

A trigger is made in a dialog, one question to a page: which app, what happens
there, what the Agent should do and where it posts, and then connecting the app.
The apps are shown by their own marks. Choosing one, or what happens, leads to the
next page. What happens is said in plain words, with what the Agent then does. The
task that comes with it is written already, so a common trigger is made by choosing.
This replaced a form with every field on one page, and a single sentence with its
choices inside it, which had to be read whole before it could be begun.

Each choice stands for event names, conditions and the field that tells two events
are about one thing, and it is only a way to write a filter: nothing but the filter
is saved, and one that no words fit is shown by its event names. So a trigger made
before this, or in another way, is edited without changing what it takes. A test runs
every choice's example through the code that reads a signed request. "Something
else" takes events by name, or every event when none is named.

Limits, connections, a shared thread and a person's own event are folded away until
they are wanted, and stay open once one is set. The name is made from what was chosen
and can be changed later. Limits written for one choice come back when it is chosen
again, and those another choice can hold go along to it. The task goes with its
choice until somebody makes it their own. A trigger that is edited opens on its task.
Event names count only once the person goes on from them, and going back drops them:
a trigger never comes to take every event because a field was left empty on the way.

Events are told to be about one thing by the app's own id of it and not by its number.
An organization's webhook sends the events of all its repositories, and each has an
issue 1. A trigger saved with a number keeps it.

Then the app is connected, by numbered steps in that app's own words, beginning with
a link to the page where it keeps its webhooks. GitHub keeps them with each
repository, so its link is made from the repository's name, and the step says where
that page is as well. None of these apps has a documented link that fills in the
address. The steps say what to tick there, because GitHub sends only pushes unless it
is told, and Stripe's thin events leave out what a filter and the Agent read. The page
waits for the sender's first signed request and says when it came. That proves the
connection and no more: it does not promise a post, and it says so when the trigger is
paused or needs attention. After a while it stops looking and offers to look again.

Attio, Granola and Notion send only IDs, so the Agent has to read the rest through a
connection. The page that asks for the task asks for that connection too, beside it
and not among the options. If there is one, it is ticked already, in sight. If there
are two, the person says which. If there is none, the page says to add one first. The
suggested task cannot be saved without it, and a task in the person's own words can. It
goes when another app is chosen, so no trigger keeps it unseen. Nothing can be shown
for a made-up ID, so these apps offer no example, only a try with the person's own
event. PostHog's owner names events with spaces and signs that a type filter cannot
hold, and chooses in PostHog which are sent, so its events are not typed here. They
can be sent by anyone who can load a page that PostHog watches, as anyone may open an
issue in a public repository. Amplitude's are the same.

### Trying a trigger

The form can hold an event against its filter before anything is saved. The
event is a made-up one in the shape its sender documents, or one the person
pastes. The route reads it with the code that reads a signed request and applies
the filter with the code that decides a real one, so the two cannot disagree.
It says which part of the filter did not hold. It keeps nothing, starts nothing
and works for anyone who may edit the Agent, because it is told only what that
person typed.

The last real event is not offered. One that the filter leaves out is never
stored, so it could not explain why nothing happened, and a stored one is cut to
size after the filter has read all of it.

### Seeing what it would post

The form can also run the Agent on the event and show the post, with nothing
posted. This is a practice run, as the preview of a schedule is, and not a real
run with its delivery cut off. A practice run's plan is what keeps every write
out: an MCP tool runs only if it is known to read, an API connection takes only
`GET` and `HEAD`, and a managed connector's write runs only as a check that
changes nothing. A real run refuses such a plan, and would need a saved trigger, a
row in the inbox and one of the events' few starts.

A preview is worth something only while it matches the real run. So these are one
piece of code for both, and a test holds one event through each:

- how a request is read, and how its event is cut and redacted;
- the prompt and the plan's instructions;
- what the plan may contain, and what the post can carry;
- what decides whether the result is posted.

Two things differ. The Agent's base prompt is a practice run's, as it is for a
schedule's preview. And a preview shows one post at the top level, though a real
run of a grouped trigger may reply in a thread.

**Who.** It takes the form as it stands, saved or not, and runs as the person
asking. The server checks all that saving it would check, and the Agent, the
Channel, the member and the connections as a real run does. A saved trigger is
previewed only by the member it runs as: with anyone else's connections the answer
would be another one.

**What it costs.** It is billed as any practice run is, and not as a scheduled
one: model use, and the task fee once the Agent uses its tools. The form says so
where a plan is sold. A workspace that is out of usage is told so.

**Limits.** One event preview at a time for each member, checked where the run is
admitted: asking for another gives up the last. The store stops one when it would
stop a real run, after 15 minutes, whether or not anyone still has the page open. It
uses neither the events' budget nor the schedules', so no preview holds up a run.

**What is kept.** The cut and redacted event is in the run's prompt, like a real
one. The run, its prompt and its answer are erased an hour after it ends. What the
store lists of it is a fixed name that says nothing of the event.

Practice runs need a state store that erases each run, which only a deployment
serving many installations has. A standalone one offers no preview and says nothing
of it.

## Slices

| Slice | Contents | Class |
| --- | --- | --- |
| E1 | A routine can have an event trigger: definition, pause and resume, separate budgets, and the narrowed run. Nothing outside the store creates one. | T3 |
| E2 | Inbox, promotion, the prompt block, the events' admission loop, deletion. | T3 |
| E3 | Endpoint, schemes, filter and secrets, then the Admin API that creates a trigger. | T3 |
| E4 | The Agent's **Triggers** tab. | T2 |
| E5 | Events with one correlation key post in one Slack thread. | T2 |
| E6 | Hold a sample event against a trigger's filter before saving it. | T2 |
| E7 | MCP Events (SEP-3415), feeding the same inbox. | T3 |
| E8 | The hosted path, with the Cloud change. | T3 |
| E9 | See what the Agent would post for a sample, without posting it. | T3 |
| E10 | Set a trigger up by asking in Slack. | T3 |
| E11 | Seven more senders: Jira, PagerDuty, PostHog, Granola, Attio, Customer.io and Klaviyo. | T3 |
| E12 | Senders that can only repeat a password: Datadog, Amplitude and Salesforce. | T3 |
| E13 | HubSpot, by a password from a workflow. | T3 |
| E14 | Notion, whose secret comes to the address and is taken back by its owner. | T3 |

E9 follows E8, because it is a practice run. Those need a deployment that serves
many installations, whose state store erases each one, and until E8 no such
deployment has triggers.

E10 follows E8 too, because most people who would ask are on a hosted
installation. Whoever asks still finishes in Admin, since a signing secret never
goes through Slack or a model.

Until E3, no customer can create a trigger, so E1 and E2 change nothing that
anyone sees. The strict creation data covers a deployment that skips a release.

## What goes wrong, and what stops it

| Failure | What stops it |
| --- | --- |
| A restore to an earlier point brings back events that have run since, and forgets the keys of later ones | Nothing. Events of the last 24 hours can post a second time. |
| Signed text that a stranger wrote, such as an issue title, instructs the Agent | The payload is never the task. Rule 2 keeps the owner's Slack, memory, code and logins out of the run, so there is little to leak. Delivery goes to the saved channel only. What remains is what the trigger's own connections can read and write, and the owner picks them. |
| A burst starves schedules, drains a shared subscription or floods a channel | Separate budgets, schedules first, one run per correlation key, and a daily limit after which events wait. |
| A stranger offers a secret of their own in place of Notion's | It opens nothing until the owner says that Notion took it, and Notion takes only its own. |
| The public endpoint is used to probe, replay or load a tenant's store | Size and shape are checked before any read, both failures look the same, IDs are random, and a replay meets the unique index. |
