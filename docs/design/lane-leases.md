# Lane leases across machines

Verification should run on whichever machine an agent happens to be on. A
laptop, an always-on desktop, or both at once should work, with each lane used
by one machine at a time. Today the lane registry is bound to one host. Moving
it means a whole-registry handover with both machines awake. A dead or stuck
thread holds its lane until a person reclaims it, because claims last 8 hours
and expiry alone frees nothing.

This note moves lane ownership into one shared lease per lane, judged by one
server clock and renewed only by real lane work. A machine joins with one
command and a lane joins with one command. A dead, sleeping, cut-off or stalled
holder loses its lane automatically. Each machine's local registry stays as a
cache, so the existing same-machine fences, file formats and pinned checkouts
keep working. Risk class of the implementation: T3 (storage, deploy boundary).
This note is T0.

## What changes day to day

A verifier agent on any machine runs the commands it runs today, plus `hold`:

```sh
npm run verify:live:kickoff
npm run env -- wait-claim any --timeout-ms 1800000 --poll-ms 15000 --worktree "$PWD"
CHICKPEA_DEPLOY_TARGET=<lane> npm run verify:host -- --wait-ms 300000 npm run deploy
npm run env -- attest <lane> --worktree "$PWD"
npm run env -- hold <lane> --for 90m --reason "due-time case"   # only before a long quiet wait
npm run env -- release <lane> --worktree "$PWD"
```

`wait-claim any` returns a lane that this machine can actually use, with a
signed-in browser, working credentials, and Docker when the lane needs it. It
never suggests SSH to another machine.

The maintainer does nothing day to day. Nobody picks an active host, hands a
registry over, or reclaims a lane. The only maintainer commands are:

```sh
npm run env -- status                               # every lane, its holder, and where it is usable
<setup> qa-host <machine>                           # once per new machine
<setup> qa-lane add <name>                          # once per new lane
npm run env -- release <lane> --force --reason ...  # evict a live holder on purpose
```

```text
lane    holder                          idle   takeable   ready on
amber   desktop  wt-12ab (fix/routing)  4m     in 26m     desktop, laptop
cobalt  free                                              desktop  (laptop: verify-only, no Docker)
violet  laptop   chickpea-2 (main)      41m    now        laptop   (desktop: Slack signed out)
```

## Where things live

Each fact has one authority.

1. **The lease table owns who holds a lane.** It is a D1 database on the lanes'
   own Cloudflare account, with one row per lane. Every transition is one
   conditional `UPDATE ... RETURNING` evaluated on the database clock. Machines
   reach it through `wrangler d1 execute --remote --json`, the call the deploy
   preflight already makes (`scripts/lib/environment-preflight.mjs:1715`), with
   the Wrangler session each machine already needs to deploy.
2. **The live Worker owns what a lane serves.** A guarded deploy already stamps
   target, source revision, claim nonce, schema generation and baseline digest
   into the serving version's bindings (`CHICKPEA_ENV_CLAIM_NONCE`,
   `deploymentMetadataFromBindings` at `environment-preflight.mjs:2178`). The
   lease nonce, a UUID as `validateClaim` requires, becomes that claim nonce, so
   the Worker names the lease that deployed it.
3. **Each machine owns its local fences and evidence.** `~/.chickpea/environments`
   keeps its v2 format and its worktree, HEAD, intent, receipt and target-lock
   checks. It stops deciding who owns a lane and becomes a projection of the
   rows.

The store fails together with the lanes it guards. A machine that cannot reach
the Cloudflare API cannot deploy or attest a lane either, so the lease adds no
new outage. A coordinator on one home machine would stop every other machine
whenever that one is down or waiting at a FileVault sign-in.

### Coordination here, machine setup outside

Chickpea owns coordination. The lease client, claims, fencing, hydrate and
readiness-aware selection live in `scripts/lib`, next to the code that mutates
lanes, so every caller obeys them: agent threads, the batch smoke, and pinned
checkouts. The public repository carries no database id, machine name or
secret.

The operator's private machine setup, kept outside this repository and written
`<setup>` here, owns membership. It makes a machine eligible and never decides
who holds a lane:

- `qa-host <machine>`: toolchains, the launcher environment for the machine's
  real Chickpea checkout, Docker, lane secrets and credentials, seeded lane
  browsers, MCP wiring, and the owner-only `~/.chickpea/lane-coordinator.json`
  (schema version, database name and id, account id; no secret). It ends by listing the remaining human steps, usually one
  `wrangler login --device`.
- `qa-lane add <name>`: creates the lane's resources by the existing gated
  recipe, inserts its registration and baseline, and pushes its bindings,
  browser profile and MCP entry to every machine.
- Its whole-registry handover between hosts retires.

## The lease

Each row holds `epoch`, `nonce`, `holder` (machine fingerprint, hostname,
worktree, branch, HEAD), `renewed_at`, `progress_at`, `expires_at`, `phase`,
`intent`, `hold_reason`, the lane's registration and its shared record.

| Operation | Condition, evaluated in D1 | Effect |
| --- | --- | --- |
| acquire | `nonce IS NULL`, `phase = idle` and `now >= expires_at`, or `now > expires_at + grace` | `epoch + 1`, new nonce, `progress_at = now`, `expires_at = now + idle_ttl`, `phase = idle` |
| renew | the nonce matches | `expires_at = max(expires_at, min(now + idle_ttl, progress_at + progress_cap))` |
| restamp | match | `progress_at = now`, the holder's new branch and HEAD, then renew |
| hold | match | `progress_at = now`, `expires_at = max(expires_at, now + D)` with D at most 2 h, reason recorded |
| checkpoint | match, and `now < expires_at + grace` | `progress_at = now`, `phase = mutating`, `expires_at = max(expires_at, now + window)`, intent summary written. The window is the sum of the `meta` windows of the steps it covers, and the row returns it |
| commit | match | store the deploy receipt, or keep the stored one, clear the intent, `phase = idle`, then renew |
| abort | match | `phase = idle`, then renew. The intent stays. The holder sends it when a deploy stopped without a commit and every step has exited |
| release | match | `nonce = NULL`, and `expires_at = now` unless `phase = mutating`, in which case the open window keeps blocking the next acquire until it ends plus grace |
| force | `phase` is not `mutating`, or `now > expires_at + grace` | `epoch + 1`, `nonce = NULL`, `phase = idle`, `expires_at = now`. With `--now` the condition is dropped, and the command warns that a step may still be running. The log keeps the reason |

A nonce is made once per acquire and never reused, so it names one holding of
the lane. The local claim keeps only the nonce, and every operation after the
acquire matches by it.

`progress_at` and `expires_at` are `NOT NULL`, so no comparison sees a NULL.
Every operation also returns `live`, computed in the same statement as
`expires_at + grace > now`. Zero rows back means `HELD` for acquire and
`LEASE_LOST` for everything else, and so does `live = false` for anything that
touches the lane (a deploy step, a Slack or Admin action, an OAuth grant).
Policy numbers live in a `meta` table, so they change without a new checkout.
Starting values: idle TTL 30 min, grace 60 s, progress cap 4 h, hold cap 2 h,
and step windows of 10 min for D1 migrations, 5 min for the egress script and
15 min for activation.

**Renewal is work, not liveness.** Every lane command renews: claim, restamp,
the deploy wrapper's checkpoints, attest, seed, `lane:slack`, `lane:tail`,
`verify:live:*`, each smoke case, a `wait-claim` that reuses its own claim, and
`hold`. Read-only commands renew from a detached child at most every 2 minutes
per lane, so they never wait on Wrangler. Nothing renews on a
timer and no daemon exists, so a live process whose thread stopped working
cannot keep a lane. Only deploy steps, restamp and hold count as progress. Any
other renewal cannot push expiry more than 4 hours past the last progress, so
an agent looping on readbacks cannot keep a lane forever.

Past the progress cap, a renew still returns the holder's row with its old
`expires_at` and `live = false`. The lane is takeable, and the holder stops
touching it. A `wait-claim` that reuses its own claim gets the same answer.
A restamp or `hold` that lands before someone else acquires makes the lease
live again. A checkpoint requires a live lease.

**Expiry is lazy.** An expired lease that nobody took still belongs to its
holder, and its next command renews it under the same epoch. `wait-claim any`
takes a free lane before an expired one, so a quiet verifier loses its lane
only when every other usable lane is busy.

| Holder state | Outcome |
| --- | --- |
| Process exited, thread closed, machine off | Takeable 31 min after its last lane command |
| Laptop asleep | The same. On wake it renews if nobody took the lane, else `LEASE_LOST` |
| Thread alive but stopped (waiting on a person, working elsewhere) | The same |
| Thread looping on read-only lane commands | Takeable 4 h after its last progress |
| Working but quiet (long local suite, due-time wait) | Declares it with `hold --for` |
| Process hung inside a deploy step | The wrapper kills the step at its window; takeable after window plus grace |
| Thread alive and making progress (deploying, restamping, chaining holds) | Keeps the lane. That is work, not a stuck thread. `env status` shows the chain, and `release --force` ends it on purpose |
| Worktree deleted on the same machine | Provable locally, so that machine takes the lane at once when its identity and its machine name both match the holder's. A renamed machine waits for expiry. Replaces `reclaim --adopt-orphan` |
| Scripted runner (batch smoke) exited | Takeable on the idle TTL like any dead process. A same-machine takeover by the runner's recorded pid (`ESRCH`) is planned, not built: the row validates `holder.pid`, but nothing writes or reads it yet |

**Calling D1 safely.** `wrangler d1 execute` binds no parameters, so the client
writes every value as a hex literal, `CAST(X'..' AS TEXT)`, which cannot escape
the statement. Every write passes the registry's existing
`rejectSecretLikeFields` check, with one exception. That check refuses the
baseline's `credentialFingerprintsByTarget` map by its key names, so
`lanes import` admits that one map only as lane names over credential class
names over `sha256:` digests. A per-machine lock file serializes lease calls,
so concurrent Wrangler processes do not race on token refresh. If an acquire's
response is lost, the client re-reads the row and holds the lane only if the
row carries its own nonce.

## Fencing

Two machines never mutate one lane at once. There are four layers.

1. **Checkpoint before every mutation.** The deploy wrapper runs renew, build,
   checkpoint, D1 migrations, checkpoint, egress upload, checkpoint,
   `wrangler deploy`, readback, commit. A holder that wakes after its lease was
   taken gets zero rows at its next checkpoint and exits before the provider
   call. A machine with no network gets no checkpoint and mutates nothing.
2. **Server-granted windows.** A checkpoint extends `expires_at` to at least the
   end of the step's window, so nobody can acquire before window plus grace on
   the server clock. A release during a mutating step keeps that `expires_at`,
   and a force refuses while the window is open, so an open window always
   blocks the next acquire.
   The wrapper kills the step's child before the window ends, measured from
   when the checkpoint request was sent. It measures elapsed time on both the
   wall clock and the monotonic clock and uses the larger, because the
   monotonic clock may stand still while a Mac sleeps.
3. **Detection at the resource.** Cloudflare has no conditional deploy, so one
   residual remains. A deploy step is one child process making many API calls.
   If the machine sleeps inside a step for longer than its window, the child
   and the parent's overdue kill timer resume together, and the child can make
   one or more calls before the kill lands. Any Worker version it activates
   carries the superseded nonce in its stamp. Step 2 stamps the egress script's
   upload the same way, and hydrate checks it. A late D1 migration only advances
   the schema, which hydrate adopts and newer code reads. Every run brackets its
   cases with `attest`, which fails with `DEPLOY_RECEIPT_LIVE_MISMATCH` when the
   serving version is not the holder's receipt
   (`environment-preflight.mjs:1127`). A late write costs one redeploy and can
   never be graded as the new holder's candidate.
4. **Takeover trusts nothing local to the old holder.** It hydrates from the row
   and the live Worker.

Browser actions cannot be fenced by tooling. The skill rule is that a verifier
renews after any pause before touching the lane, and `LEASE_LOST`, or
`live = false`, means stop without cleanup.

**Clock skew.** Every lease comparison uses `unixepoch('subsec')` inside the
`UPDATE`. A client never compares a local timestamp with a lease timestamp. It
measures only durations, shortened by the request time and a 15 s margin. A
wrong local clock can shorten a holder's view of its lease, never extend it.

## Taking over a lane

Hydrate runs on every acquire. It is idempotent, so a crash reruns it.

1. Read the row: registration, baseline, last receipt, open intent,
   reservation.
2. Observe the live Worker with the existing observer: serving version, stamp,
   D1 and Durable Object generations.
3. Resolve:
   - If live equals the last receipt, use it.
   - If an open intent's nonce is in the live stamp, the deploy activated and
     its holder died, so synthesize the receipt from the stamp.
   - If live equals the intent's prior version, the deploy never activated.
   - If D1 is one recorded step ahead, adopt the live generation, since
     migrations only add.
   - If the stamp is otherwise complete and matches the registration, adopt it
     and flag an unrecorded deploy.
   - Anything else reports `identity_mismatch` for the maintainer, as today.
4. Write one local registry revision with the lane's state and the claim, then
   the worktree marker. It uses only v2 keys and existing audit event names,
   because older readers validate exact keys and an event allowlist.

An unclean takeover records the prior holder (machine, worktree) in the row.
The new holder treats non-standing fixtures as foreign. The old holder can later
`wait-claim` the lane to remove its run-owned resources by id.

## Lane state

| State today | Becomes |
| --- | --- |
| Claim, holder, heartbeat, install reservation | Shared and authoritative in the lease row. The advisory heartbeat file goes away |
| Lane registration | Shared row, minus the per-machine `evidenceRoot`. The setup tool keeps the source copy |
| `environment-baseline.json` | Shared. Each machine reports a digest change |
| Latest deploy receipt, setup-flow marker | Shared cache, checked against the live stamp on every hydrate, rebuilt from the stamp when missing |
| Serving version, source revision, schema generation | Re-derived from the live Worker and D1 |
| Deploy intent | Summary shared. Full intent, journal and `target.lock` stay local |
| Schema-advance intent | Local. It dies with the lease |
| Telemetry receipt | Re-derived per machine by `verify:telemetry` |
| Attestation, verifier lock, run journals, screenshots | Per machine. Evidence stays where it was observed |
| Smoke ledger | Shared table that only takes new lines: `verify:smoke` writes the local file, then sends the line. Every `env` command that reads the table appends the lines the local file lacks, in the same file and format, so `smokePassed` and Chickpea Cloud's pin check are unchanged. `lanes ledger-sync --import` sends the lines that only one machine has |
| `lane-capabilities.md` | Generated section per machine. A lane's notes live in its row, in `record.notes`. `env notes <lane> --file FILE` sets them under the lane's lease, or with `--force --reason`. `capabilities all --write` renders them into a second marked section of the same file. Text outside both sections stays per machine |
| Browser profiles, Wrangler session, Docker, secret files, CPU slots | Per machine |
| `lease_log`, `readiness` | Shared, append-only and advisory. They answer "who changed what, from where" and "which machines can use which lane" |

## Readiness and lane choice

The kickoff doctor grades every lane on this machine. It writes
`~/.chickpea/lane-readiness.json` and mirrors it to the `readiness` table for
`env status`. A lane is usable here when:

- its browser daemon answers;
- Slack's `auth.test`, called inside the lane's Slack tab with the client token,
  returns the lane's team, so the token never leaves the page;
- `/admin/api/account` returns the Owner;
- the readback and live-authority credentials answer;
- Wrangler is signed in;
- Docker can build the linux/amd64 image, for a sandbox-profile lane;
- the session can do what the lane needs from the login keychain. An SSH
  session on macOS cannot reach it, so it cannot start a stopped lane browser
  or use a Docker keychain credential helper, and the fix is "run from a
  thread on that machine". A daemon that already runs is still probed and
  usable.

Each lane gets `ready`, `verify-only` (it can grade what the lane serves but not
deploy, for example a sandbox lane without Docker) or `unusable`, with reasons,
valid for an hour. `wait-claim any` filters to lanes ready here and prefers free
over expired. With `--verify-only` it also accepts verify-only lanes, for a run
that grades what a lane already serves. Such a run checks out the serving
revision, because `attest` requires HEAD to match it. Just before acquiring, it reruns the fast probes for the chosen lane, so a
revoked session is caught before the lease is taken. When the only free lanes
are unusable here, it names the fix and keeps waiting. `REGISTRY_MISSING`
cannot happen, because every `env` command syncs from the rows and no machine
is "the authority".

Browser sessions are seeded by copying cookies from a signed-in machine, so one
sign-in per lane serves every machine. A Slack session revoked mid-run fails
the journey as signed out. The verifier releases the lane, records the
revocation in the row, and takes another lane. A revocation kills every copy,
so every machine re-probes and the lane shows "needs sign-in" everywhere. The
maintainer signs in once on one machine, and the setup tool reseeds the rest.
Other lanes are never blocked.

## Security

- **New resource:** one D1 database, at no charge on the current plan. Creating
  it needs the maintainer's grant once.
- **New credential, endpoint or service:** none. Access is each machine's
  existing Wrangler session.
- **Contents:** identity, digests, fingerprints, holder labels and ledger lines.
  The rows are private (workspace ids), so the database id lives in
  `~/.chickpea`, never in the public repository.
- **An attacker with one machine** already holds a session that can deploy or
  delete any Worker in the account, plus the lane secrets and browser sessions.
  The table adds only the ability to disrupt QA by taking leases or lying in a
  row. A forged receipt cannot be graded, because hydrate checks it against the
  live stamp. Leases guard against operator error between honest machines, as
  the docs already say of claims.
- **A lost machine:** revoke its Wrangler session, which removes lane and lease
  access together, then `env release <lane> --force`. The epoch bump fences it.
- **Losing the database** pauses QA only. The production deploy path loads no
  lease module.

## Failure modes

| Failure | What happens |
| --- | --- |
| Holder sleeps mid-deploy | Asleep during the build: takeable after 31 min, and its next checkpoint on wake fails with nothing mutated. Asleep inside a mutating step: takeable after window plus grace, and the next holder resolves the intent by observation. Calls that complete on wake are the residual above, caught by `attest` |
| Holder cut off from the network | It cannot renew or mutate. Others take the lane after expiry. On return it gets `LEASE_LOST`. Partitions between machines do not matter |
| D1 or the Cloudflare API down | Acquire and mutation fail closed. A holder inside a window keeps it and nobody can take over. `status` prints the cached view with its age |
| Two agents on one machine | Both go through the table and one wins the `UPDATE`. The local registry still enforces one claim per worktree |
| Simultaneous acquire from two machines | One `UPDATE` matches. The loser tries its next usable lane |
| Local registry corrupt | `env sync --rebuild` moves it aside and rebuilds it from the rows and live Workers |
| Shared row corrupt | Restored with D1 Time Travel, or `<setup> qa-lane sync` reinserts the registration and hydrate re-derives the rest |
| Borrowed lane (install reservation), holder dies | Not takeable by expiry. Restoring needs the reservation's local evidence and installer paths, so the lane waits for the reserving machine. After 4 h, `env status` shows it as a stranded install for the maintainer. The install commands checkpoint the lease like a deploy, so a returning installer cannot overlap anyone. Other lanes are unaffected |
| A 4th lane | `<setup> qa-lane add`. Machines see the row and treat it as unusable until its browser profile is signed in there |
| A 3rd machine | `<setup> qa-host`. A Linux arm64 machine that cannot build the amd64 image is offered core-profile lanes only |

## Migration

Each step rolls forward and is useful alone.

0. **Setup (T0).** Create the database and write each machine's coordinator
   file.
1. **Core (T1).** The lease client and SQL builders, with their statements
   tested on `node:sqlite`. `npm run env -- lanes init` creates the schema and
   `lanes import` uploads registrations, baselines and latest receipts from the
   current authority host while it holds no claims. A read-only shared
   `env status`, the readiness cache with the in-tab `auth.test` probe, and SSH
   keychain detection. Claims on the authority host
   shadow-write the row and log any disagreement. The live probe settles the
   remaining outside facts below.
2. **Core (T3).** Enforcement. Claim, wait-claim, restamp, release and reclaim
   go through the table, with `hold`, `release --force` and `env sync`. This
   step also ships hydrate, intent and receipt publication, and one deploy
   window that covers the whole mutating phase. Two parts follow in their own
   changes. The first is a checkpoint per step, with the egress stamp. The
   second is the reserved palette of eight lane names with browser ports
   derived from the palette index, which widens the registry's accepted lane
   set. The live check is a two-machine rehearsal:
   - contention on one lane;
   - `kill -STOP` on the holder mid-build, a takeover, then `kill -CONT`, which
     must exit `LEASE_LOST` before any mutation;
   - a takeover after an interrupted deploy;
   - a lid close during a sandbox deploy.

   Until a machine has run `env sync`, it refuses to claim when its local
   registry is still a host authority and a coordinator config exists
   (`AMBIGUOUS_ENVIRONMENT_AUTHORITY`). Cutover is the setup tool's `qa-host`
   on each machine. Every machine is then active.
3. **Core and setup (T1, T0x).** The shared smoke ledger and lane notes. Retire
   the whole-registry handover. Update `environments.md`, `hosts.md`, `smoke.md`
   and the skill.

**Step 2 as built** differs from the sections above in these points:

- A worktree keeps its claim marker when it loses the lease. The marker names
  a nonce that the table no longer carries, and the worktree's next `env`
  command reads that as `LEASE_LOST`, removes the marker and stops.
- An unclean takeover does not write the prior holder into the row. The
  `lease_log` table keeps it, and the claim that takes the lane over prints it.
- An install reservation stays local to the machine that made it. The table
  does not yet keep a borrowed lane from expiring.
- After a machine's registry follows the table, `lanes import` sends no
  receipt, because the local copy can be older than the row's. `env sync` on
  the old registry host uploads its records before it converts.
- `env sync --leave` is the way back for one machine. The registry decides
  claims again and keeps its history. It is the rollback of a cutover.
- The table speaks only for a registry that follows it. A registry that still
  decides claims keeps its local rules for the claims it holds. Beside the
  coordinator file it refuses a new claim, `restamp` and `hold`. Once the
  row names another holder, the commands that change the lane refuse too:
  `attest`, `reconciliation`, `schema-advance`, the `install-*` commands, the
  guarded deploy, `lane:seed` and a record's `begin`. `release` and the
  read-only commands still run. That check is one read of the row before the
  command acts. It detects a second holder and does not fence one, because a
  machine that follows the table can still acquire a free row while the host
  registry's deploy runs. Only `env sync` on the host closes that. When the
  coordinator file is missing, a registry that follows the table refuses the
  guarded deploy and every `env` command that claims, changes or releases a
  lane. `status`, `target`, `capabilities` and `sync --leave` still run.
- A row that names a worktree as holder is that worktree's lease, even when
  the machine never recorded the acquire. `claim` and `wait-claim` resume that
  lane and offer the worktree no other, and `release` gives the lease back by
  the row. The match is the machine identity, the machine's name and the
  worktree path.
- A release carries the holder's baseline to the row, so a baseline that the
  holder re-recorded reaches every machine.
- The takeover of a holder whose worktree is gone forces only the holding it
  read, by its nonce.
- An older checkout in the worktree that holds a lane is fenced only through
  the current runner. Its own wrapper, `restamp` and `release` still pass on
  the local claim, which lasts 8 hours. The design gave that claim the
  window's end as its expiry at all times; step 2 does so only while the
  runner's window is open, because a shorter claim would break `attest` for
  that worktree.

**Step 3 as built** covers the shared smoke ledger and the lane notes. The
handover's retirement and the other operator docs follow in their own changes.

- The `smoke_ledger` table is used as step 1 made it. It has no digest column,
  so the insert adds a line only when no row holds that exact line. One
  statement decides that, so two machines that send one line leave one row.
- Each read of the lanes carries at most 50 new ledger lines in the same call.
  `wait-claim` reads once per poll. A cursor file beside the local ledger names the last row this
  machine has, that row's digest, and the file's length. When that row is gone
  or changed, the table was restored. When the file is shorter, the file was.
  Either way the mirror reads the table again from the start. It compares lines
  by content, so no line lands twice.
- A ledger this machine cannot write never stops a lane command. The command
  prints that the mirror did not run. Only `verify:smoke` and
  `lanes ledger-sync --import` send lines, so a run whose line the table did not
  take stays local until someone imports it.
- The shared ledger trusts every machine that can reach the table, as the
  lease does. A line that one machine forges passes on every machine.
- Notes need a `record` column that step 1 did not make. `lanes init` adds it
  once. Until then every lane command runs as before, `env notes` answers
  `LANE_NOTES_NOT_INITIALIZED`, and `capabilities all --write` keeps the notes
  that the file has.
- A notes write is not lane work. It renews nothing and releases nothing.

**Older checkouts,** such as a pinned hosted Core:

- Registry v2, the claim marker, and the receipt, intent and stamp formats do
  not change.
- A lane this machine does not hold appears in its local registry as claimed by
  its own sentinel directory under the registry root, one per lane, because
  `validateRegistry` rejects two claims on one worktree path
  (`environment-registry.mjs:1261`). The sentinel claim never expires, because
  an expired claim is reclaimable (`environment-registry.mjs:362`). An older
  checkout's `claim` sees `TARGET_CLAIMED` and its deploy refuses.
- An older candidate deploys through the current runner's existing
  `npm run deploy -- --worktree <pinned>` path. The runner holds the lease,
  opens one window around the child wrapper and kills it at the window's end.
  The local claim's `expiresAt` is that same instant.
- Checkouts older than step 2 reject a registry that names a fourth lane, so
  pins must pass step 2 before a fourth lane exists.

## Facts checked, and facts still to probe

Checked on 2026-12-10 with Wrangler 4.149:

- D1 evaluates `unixepoch('subsec')` on the server. The client clock read 0.40
  to 0.43 s behind it.
- One `wrangler d1 execute --remote --json` call took 0.83 to 0.89 s (3 runs).
- On remote D1, the conditional acquire with hex-literal values returned the new
  row with `changes 1` on the first call, and an empty result with `changes 0`
  on the second.
- Two machines fired the acquire at the same instant, 2 to 26 ms apart, for 8
  rounds. Each round had exactly one winner (4 rounds each) and the epoch rose
  by one per round.

Still to probe in step 1: how Node's monotonic clock behaves across macOS
sleep. The design reads both clocks, so it does not depend on the answer.

The 30 min idle TTL is a starting value, to be set from the longest gap between
lane commands in recent run journals.

## Rejected

| Alternative | Why not |
| --- | --- |
| Keep the whole-registry handover | One active host. Switching needs both machines awake, and any held claim blocks it |
| Per-lane hand-off with export and import (the reverted #200, #202) | Each hand-off needs both machines and an idle lane, and a dead owner still needs a person |
| A coordinator daemon on one home machine | That machine becomes a dependency of every lane |
| A coordinator Worker with a Durable Object that proxies every Cloudflare call, refusing a woken holder's calls | The only design that closes the residual, but the proxy would see each machine's Wrangler bearer token and the plaintext secret bindings in the Worker upload, which the preflight forbids forwarding to a configurable URL (`environment-preflight.mjs:1927`). It also cannot fence the container image push, which goes to the registry directly. A server-side deploy fence stays the upgrade path behind the same small lease client, if the residual ever bites and a design that forwards no secrets exists |
| A lease inside each lane's own Worker | Every candidate deploy replaces that Worker, including old release tags without the route |
| A keeper process that heartbeats each claim | It proves a process is alive, not that a thread is working |
| Fixed long leases with automatic expiry | A dead thread still blocks a lane for hours |
| Independent sign-in per machine by default | Costs one email code per lane per machine. A copied session is one sign-in, and a revocation shows up everywhere at once |
| Replacing the local registry with the shared store | Rewrites about 5,000 lines of proven fences and breaks pinned checkouts |
