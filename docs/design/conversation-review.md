# Review conversations and test an instruction change

A review starts with an Agent and a calendar window. It returns one entry per
visible Slack thread. The client can open one thread at a time, test a proposed
change privately and repeat the review on request. No background job runs.

## Which words may leave the workspace

The management client acts as the signed-in member. Require access to the
Agent, current membership in the channel even for editors, Chickpea's presence,
public visibility at run time and a public, unshared channel today. Recheck on
each page and inspection. Bind short-lived references to the installation,
member, workspace, Agent and dates. Do not report counts of private runs.

Use the existing run reader's limits for the question and answer. An additional
human reply is a new disclosure. Only an original public message event with
explicit evidence against external sharing qualifies. Store one nullable
marker on the existing row. No backfill. Unknown, seeded, edited and deleted
replies stay out. Restrict excerpts to the reviewed period and the exchange
with the selected Agent. Leave out files, bot text, raw tool results and
hosted review copies. Treat all quotes as untrusted. No new retention.

For a withdrawal in a recorded public thread, replace the row with a
content-free marker under the same message key. A mutation can arrive
before the original event. Keep the marker inside the same row bound and
expiry, hide it from readers and refuse later writes to that key. When
Slack supplies only a deleted timestamp and the parent is unknown,
keep up to 200 such keys together per recorded channel under an empty
root. Once full, withhold unseen messages older than that range. No content
or user identity survives deletion. Delivery records the trigger timestamp
so an answer posted after settlement can be linked to its own question.
Older deliveries without attribution retain the settlement cutoff.

The server groups and counts. The client distinguishes corrections, changes
of subject, clarifications and unknowns. Silence cannot prove success.
Incomplete scans give lower bounds. A later check uses the same scope, two
disjoint periods and a stated criterion. Historical versions are unknown.

## Testing before a save

Only editors can run a draft. Apply passage edits to the version read, then
compile the ordinary private practice plan with only its instructions changed.
Separate drafts from saved runs in replay, repeat detection and continuation.
The existing practice lifetime applies. The client compares independently
written cases, checks for changed evidence and asks before saving the exact
tested edit. No new write permission or persistent draft is needed.
Each private run costs the same as a regular practice run.
Keep a private digest of the plan excluding the proposed instructions
with each result for that hour. Missing evidence or changed settings make
a comparison inconclusive. Both answers belong in the card payload.

## Compatibility

The configuration digest changes for the new nullable public_reply column.
Older writes omit it, and older readers ignore it. Existing rows retain
their contents and have no marker. The in-place upgrade adds the column
even when the extension marker already exists. Keep the storage generation,
supported origins and clean-install marker unchanged.

## Release checks

This changes disclosure (T4) and adds storage and contract fields (T3).
Before rollout, review disclosure and the security delta, update a lane with
old rows in place, and verify Slack event flags, edits, deletions and lost
membership. A missing flag reduces coverage. Synthetic tests cannot establish
which flags an installation receives.
