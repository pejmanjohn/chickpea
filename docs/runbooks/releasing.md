# Releasing Chickpea

Releases are source tags and GitHub releases, not npm publications. Keep
`package.json` private. Use SemVer tags such as `v0.1.0` (not `v0.01`), matching
the package and lockfile versions. No first release is implied by these docs.

## Cadence

Cut a release weekly, or on request. A release is never on a feature's path,
so no merged change waits for one. Every release follows one sequence. Open the
release PR, run the source gates, update a QA lane in place and run the batch
smoke there, then publish. The release PR's review runs in parallel with the
source gates.

Chickpea-credits list prices are reviewed on their own schedule, not with a
release. See [Price review](price-review.md).

## Roll forward

Chickpea always rolls forward. Nothing rehearses, tests, or gates on a
rollback. A bad release is fixed by the next one, through the normal path.

- **Migrations only add.** A migration may create a table or an index, or add
  a column that is nullable or has a constant default. A drop, rename, type
  change, data rewrite, or NOT NULL on an existing column ships as expand, then
  contract: add the new shape, move the code to it, and remove the old shape
  in a later release once no code uses it. Mark that removal with a
  `-- contract: <reason>` comment: in a `.sql` file on the line before the
  statement, in TypeScript inside the statement's SQL string.
- **New code reads old data.** `tests/config-storage-contract.test.ts` reads a
  database the previous release wrote. Nothing tests old code against new data.

`npm run verify:hygiene` holds the Durable Object migrations
(`src/identity/migrations.ts`, `src/work/migrations.ts`, and the DDL in
`src/config/store.ts`) and the D1 chain in `migrations/better-auth/` to this,
against the commit where the candidate leaves `origin/main`. It also refuses an
edit to an applied D1 migration file. It reads SQL only, so a TypeScript
migration that rewrites rows through code is left to review.

### RPC contract

A deploy does not replace a Durable Object that is in memory. Cloudflare can
keep a held state store, runner or Agent on its old build for about five
minutes, while the new Worker and new objects call it, and it calls them. For
those minutes two builds call each other in both directions.

`npm run verify:rpc-contract` checks that they can. It reads every class that
`wrangler.jsonc` deploys: the state store, the thread runner, the gateway
session, the Sandbox and the five Flue Agents. For each public method, it
resolves the parameter and return types through the TypeScript checker. It
also reads three payloads that cross an object boundary as JSON: the staged
turn input, the coding worker binding and the runner job payload. It records
them in `contracts/rpc-surface.json`, with each named type defined once under
`types`, and compares them with the snapshot at the commit where the branch
leaves `origin/main`.

| Change from the base | Result |
| --- | --- |
| A method, an optional parameter or field, or a union member added | Passes; the report notes it |
| A parameter given a new name, in the same place | Passes; the report notes it |
| A method removed or renamed | Refused |
| A parameter added, removed, retyped or moved to another place | Refused |
| A field added as required, removed, renamed, or made optional or required | Refused |
| A union member removed from a parameter or a return | Refused |
| A new version of the Flue, Agents SDK or Sandbox base, or of a package whose types cross a boundary | Refused |

An addition passes, but the other build cannot use it yet:

- A call to a method that a held object lacks rejects, and runs nothing.
- `withStoreFallback` (`src/config/store-fallback.ts`) covers a state store
  method: the caller takes its old path. The report says whether each new store
  method is behind it.
- Nothing covers runner, gateway, Sandbox or Agent calls. **A new runner or
  Agent method lands one release before its first caller.** A new store method
  does the same, unless its caller uses `withStoreFallback`. The report lists
  the calls in the build that may reach a new method.
- A new union member in a return reaches an old caller once new code produces
  it. Check that the old code tolerates a value it does not know.

The check reads declared types on the object's side, so it cannot see:

- **A change in meaning under an unchanged type.** A store-side behavior
  change, a stricter parse of a `string` or `unknown` argument, or a new
  route inside an Agent's `fetch` passes unseen.
- **A value typed `unknown`.** `putCodingTask(record)`, the `initialData` of
  a routine or test run, and the arguments of `stateReadBatch` are examples.
  List a payload that crosses as JSON under `PAYLOADS` in
  `scripts/lib/rpc-surface.mjs` to have it read.
- **A caller's own stub type.** A caller that casts a binding to an interface
  it declares, as `src/agents/turn-input.ts` does for `chickpeaWake`, can
  change what it sends while the class's signature stays the same.
- **Flue's and the Agents SDK's own methods and routes** (`?view=updates`,
  `?view=history`, `/abort`). Only a version change shows.
- **A deploy var that two object classes read**, and stored rows.
- **Cloud's own classes and the methods its subclasses add.**

A change of one of these kinds still gets a line in the PR description that
judges both directions.

**When it runs.** `verify:train` runs it first. Each PR runs it too, because a
change to any type an object takes or returns makes the snapshot stale. Then
run `npm run verify:rpc-contract -- --update` and commit the file. When two
PRs in a train both changed it, merge them and run `--update` again. If the
merge changed a subject that one of them gave a reason for, the reason no
longer names its value: restate it with the new digest, in the merge commit's
message or in the snapshot.

**Give a reason.** A refused change passes only with a reason: why the two
builds can serve side by side, and the release that makes it safe. A reason
names the subject and the digest the report prints for it. It holds only while
the subject keeps that value, so a later change to the same subject needs its
own reason. Put it in one of two places:

- The snapshot's `contract` section, keyed by the subject, with `to` set to
  the digest. `--update` drops it once the subject changes again.

  ```json
  "contract": {
    "type SlackWorkspaceManagementRpcRequest": {
      "to": "71e61f7d164c",
      "reason": "No Slack Agent registers the four removed tool names. A held store answers them forbidden, as before."
    }
  }
  ```

- A commit message on the branch, as a line
  `contract: <subject> <digest>: <reason>`. The report prints the line to
  copy, for example
  `contract: type SlackWorkspaceManagementRpcRequest 71e61f7d164c: No Slack Agent registers the four removed tool names.`

**Compare two commits.** `npm run verify:rpc-contract -- --base <serving>
--head <candidate>` judges one commit against another, such as the Core pin
production serves against the next one. A commit without a snapshot is read
from its source, with this checkout's dependencies. The default base is
`origin/main`, not what production serves. A method added in one train and
called in the next passes both trains, so a promotion that spans them needs
this run against the serving pin. Each reason in the range was written
against `origin/main` of its day, and the run accepts it again. Read every
`accepted` line of this run against the serving pin: "no caller since the last
release" may not hold for the build production still serves.

## Before the first release

- Land release preparation through a GitHub PR or a maintainer-authorized local
  worktree merge, verified in root `main` before pushing. Keep source changes,
  repository settings, live deployment, and release publication separate.
- Keep force pushes/deletions blocked on `main` and resolve conversations when
  using a PR. PRs are not a GitHub requirement; maintainers may push verified
  changes directly. Keep GitHub Actions disabled and do not require workflow
  status checks. Record local verification with the change or release evidence.
- Enable Dependabot alerts/security updates and private vulnerability reporting.
  Verify the public links in CONTRIBUTING and SECURITY work.
- Decide whether to retain history. Rewriting it is optional, not a security
  cleanup. If explicitly approved, preserve a private recovery copy and author
  attribution, resolve other branches/PRs, and coordinate fresh clones. Old
  public commits, forks, tags, and cached references may remain accessible;
  rotate any exposed credentials regardless of a rewrite.

## Source gates

Source hygiene runs before every merge, so a release does not discover it
late. `npm run verify:hygiene` takes about two seconds and needs no install,
build, or network; the tracked pre-push hook (`npm run hooks:install`) runs
it for every pushed commit. It checks the tracked manifest against the
public-source policy (forbidden roots, private `docs/` shapes, the exact
live-verifier inventory), that every tracked `docs/` file is deliberately
un-ignored in `.gitignore`, the private-name leak scan, that a `git archive`
of the commit reproduces every tracked byte, the release manifest and version
agreement, additive-only migrations (see [Roll forward](#roll-forward)),
lockfile integrity hashes, package metadata, the authentication export
contract, and the npm pack manifest.

Start from a clean checkout of the exact candidate commit, with no private
environment files. Use the lockfile and run checks serially per checkout:

```sh
nvm install && nvm use
npm ci --strict-allow-scripts
npm audit --omit=dev
npm run verify:regression -- --mode release
```

Run the source gates once on Node 24.22.1 from `.nvmrc`. Node 24.x is the only
supported major, minimum 24.22.1. Update the single baseline for later patch or
security releases, then verify it once; do not retain a second runtime sweep.

The release command requires clean committed source without private environment
files. Its steps run cheapest and most likely to fail first, and the first
failure ends the run. The contract checks, the Node scheduler proof, and
cf-smoke run together after one shared Node build; the alarm-fallback cf-smoke
follows alone (it rebuilds the same Cloudflare artifact), and the export runs
last and alone:

| step | proves | typical |
| --- | --- | --- |
| `verify:hygiene` | source hygiene of committed HEAD (above) | 2 s |
| `build` | the Cloudflare artifact builds within the size budget | 3 s |
| `verify:node-scheduler-capability`, `evaluate:agent-authoring`, `evaluate:schedule-contract`, `verify:admin-ui` | authoring, schedule, and Admin contracts | 5 s |
| `verify:node-scheduler-offline` | Node schedules deliver once across restarts and crashes, including Flue's own 30 s crash-lease expiry (other modes expire the lease directly) | 35 s |
| `verify:cf-smoke` | both Cloudflare profiles build; the core profile runs in local workerd with the default thread-runner executor | 55 s |
| `verify:cf-smoke:alarm` | the same smoke with the `SLACK_TAG_TURN_EXECUTOR=alarm` emergency fallback | 55 s |
| `verify:oss-export` | the immutable archive installs from the lockfile with an empty npm cache, builds, passes the full root/CLI suite, the offline turn, durability, and provider checks, and a deployment dry run | 215 s |

The full suite runs exactly once per release, inside the export, where a pass is
the strongest evidence: no `.git`, no untracked files, no reused dependencies.
Do not add a second outer run. The export repeats hygiene on the archived
commit before installing anything. Its receipt covers the declared test
inventory and offline checks only after the whole export passes. Old receipts
do not acquire new coverage retroactively. Missing logs, source/configuration
drift, and unresolved failures still block completion.

The root test suite runs through `scripts/run-tests.mjs` under 8-way
concurrency: files that fail, or whose process ends before all of their tests
report (no test at all, no summary of their own, or fewer tests than that
summary counts), are rerun once, alone. A file that passes alone is logged as
`RETRIED IN ISOLATION` and the run still passes; the step's receipt and the run
summary list it under `retries`. Note it in the release notes.
A file that starts and finishes no test for three minutes is logged as `HUNG`,
its processes are killed, and it reruns alone like any other failure.
A file that fails or comes up short twice, or more failing files than the
runner's concurrency, fails the run. Verification servers take loopback ports from a fixed range outside
the OS ephemeral range, locked per host under
`~/.chickpea/verification-host/ports/`; the offline durability harness still
retries a server start that lost its port to a foreign process. Neither retry
covers a test that fails the same way twice, so a repeat is a real failure to
fix, not a host race.

Use `--record <private-run.json>` for the existing skill's evidence notebook.
Passing an earlier commit does not validate new changes. Verify the actual merge
result before landing. The command never tags, publishes, or deploys a release.

Record the uncompressed ("Total Upload") size from the deployment dry run, not
the size of the repository or `node_modules`. Keep headroom below Cloudflare's
platform-wide 64 MiB Worker upload limit, per the budget in
`scripts/verify-worker-size.mjs`. A dynamic import still contributes its
uploaded chunk to that limit. Do not advertise a specific plan's compatibility
unless the actual release artifact fits its other limits (CPU time, request
volume, containers) and the relevant runtime checks pass.

## Dependency install policy

The pinned Node 24.22.1 baseline includes npm 11.19.1. Install with
`npm ci --strict-allow-scripts`. In npm 11.19, an uncovered dependency hook runs
with a warning unless strict mode is enabled. Root `allowScripts` records exact
package/version approvals and denials; the source export exercises strict mode.
When changing the lockfile, review the actual published hooks and update their
exact entries together. Keep the root Node version guard enabled separately.

| Locked hook | Decision | Reason |
| --- | --- | --- |
| esbuild 0.28.2 | Allow | Installs and validates the platform build binary. |
| workerd 1.20261006.1 | Allow | Installs and validates the local Worker runtime binary. |
| @google/genai 2.21.0 | Deny | Published preinstall only prints a no-op message. |
| core-js-pure 3.50.0 | Deny | Sponsorship banner and its temporary throttle file are not needed by the polyfills. |
| protobufjs 7.6.6 | Deny | Postinstall only warns about dependency version notation. |
| @mongodb-js/zstd 7.0.0 | Deny | just-bash 3.0.2 leaves native codecs disabled; avoid an unnecessary binary download and broken source-build fallback. |
| node-liblzma 2.2.0 | Deny | The same codec guard makes the native compiler/system-library setup unnecessary. |

Verify a clean install without saved approvals: required binary versions, a
build/local workerd run, protobuf serialization and polyfill imports, and
just-bash gzip tar behavior. XZ/Zstandard should retain their existing disabled
codec response rather than reaching a missing native addon. Do not infer that
a warning means a hook was skipped.

The current updater preserves immutable older source with a private npmrc
policy only for the exact reviewed v0.1.16 commit and manifest/lockfile digests.
That config format supports approvals but not denials, so all seven historical
hooks are explicitly reviewed and allowed there. The native hooks may fail as
optional dependencies; their codecs remain disabled. This retains the older
release's install behavior and is not a reason to enable those hooks in new
source. The historical liblzma source downloader can use ambient `GITHUB_TOKEN`
for GitHub API access. The updater preserves environment substitutions because
the selected registry configuration may also need those credentials.

An additional historical release needs its own source/digest and hook review.
Unknown identities fail before npm; do not add a runtime trust flag, edit the
retained source, or weaken clean-source verification. Policy coverage alone
never establishes upgrade compatibility or changes `supportedOrigins`.

## Attended acceptance

Choose an approved disposable deployment and Slack workspace first. Do not use
a production workspace or overwrite another task's environment implicitly.
Keep identities, bindings, secrets, and evidence outside the public repository.

- Update a QA lane in place from the prior release to the exact candidate.
  Confirm Admin reports the new version with the Owner signed in and existing
  state kept, and that a real DM or mention gets a reply from the candidate.
- Run the [batch smoke](../../qa/live/operator/smoke.md) on that lane with
  `npm run verify:smoke -- --lane <lane> --candidate <worktree> --skip-deploy`.
- Only when installer or setup code changed, also install the exact candidate
  from a fresh public source checkout with no local private files. Complete
  Slack installation, first-Owner sign-in, provider/model selection, and a real
  DM or mention that receives a reply.
- Remove only the fixtures/resources created for this acceptance run. Record
  the source commit, target/version, observed outcomes, limitations, and cleanup.

Fake-backend tests and local workerd establish deterministic coverage; they do
not replace this real Slack/Admin acceptance.

## Publish

Build a release engine image from an empty builder cache, so its Debian packages are resolved on the day of the build and `/opt/pdf-page-packages.txt` records them.

A prebuilt engine image conveys the PDF page helper binary (GPL-3.0-only) and Debian packages under GPL, LGPL and MPL licences, including Poppler. Publish it only together with their corresponding source at the exact versions it contains, offered from the same place as the image.

The release PR carries matching package/lockfile versions and release notes.
Publish only after the source gates and attended acceptance pass on it. Notes
must cover prerequisites, installation links, changes, known limitations,
supported upgrade origins, and migrations. For a 0.x release,
state its experimental status and whether GitHub's prerelease flag is
appropriate.

Land through a PR or a maintainer-authorized local merge, rerun/confirm local
checks on the final `main` commit, and obtain
explicit authorization to tag/publish that exact commit. Create the version tag
and GitHub release together. Verify that downloading its source archive follows
the documented install path. Publish no secrets or private acceptance evidence.
Do not move a published tag; issue a new version for corrections.

## Plugin release

The Chickpea plugin ([chickpea-plugin](https://github.com/pejmanjohn/chickpea-plugin))
vendors the playbook in `src/management/playbook/` as its skills, and its
`.mcp.json` names the server its clients connect to. A plugin built from newer
Core than that server can name a tool the server lacks, and the client gets
"Tool not found". Before each plugin publish, check the build against that
server:

```sh
npx chickpea-cli login https://app.chickpea.co
npm run verify:plugin-guide -- <plugin-dir>
```

`<plugin-dir>` is the plugin repository, its `plugins/chickpea`, or the build
output. The check reads each `skills/<name>/SKILL.md` and applies the rules
`tests/management-mcp-v5-guide.test.ts` applies to the playbook
(`src/management/playbook/names.ts`). It lists the tools of the server in the
plugin's `.mcp.json` through the CLI's saved session for that origin. Use
`--origin <url>` for another server, or `--tools <file>` to read a saved
`tools/list` result. An all-lowercase word that a skill's own files use, such
as a label its bundled script prints, counts as that skill's word. A snake_case
tool name or a camelCase field never counts this way, so those always come from
the server.

The check prints each name the server does not serve as
`<file>:<line>: <name>: <reason>`, then one summary line, and exits non-zero
when it finds one. Publish only after it passes. Otherwise, deploy the newer
Core to the server first, or build the plugin from the Core commit the server
runs.

## Application release contract

`package.json`, both root version entries in `package-lock.json`, and
`release.json` must agree. Run `npm run verify:release` after updating them.
`release.json` records the storage generation, reviewed incoming versions,
and exact migration-content digests. A digest change requires a compatibility
decision; do not merely regenerate digests to silence a failed gate. The first
updater deliberately rejects any changed storage chain, even if a maintainer
accidentally lists the origin.

The `configuration` digest covers `src/config/storage-contract.json`, not the
source of `store.ts`, so a code-only edit leaves it unchanged. **Change stored
meaning, bump the contract.** When a change alters what the config store
writes, how it reads stored data, or its schema, raise the affected table,
`*_json` column, or settings namespace version. A new migration ID also changes
the contract. `schemaVersion` and `schemaMarker` are the clean-slate gate, not
versions to bump.

`tests/config-storage-contract.test.ts` enforces the rule for what its scenario
writes, against `tests/fixtures/config-storage/`:

- After a bump, record it with `npm run fixture:config-storage -- current`.
- After you publish a release, or change the scenario, regenerate the
  previous-release fixture from a checkout of that release with its
  dependencies installed:
  `npm run fixture:config-storage -- release <checkout>`.

The test cannot see a code path its scenario never reaches, such as a rewrite
of legacy data or an edit to a migration that every fixture already applied.
Never edit an applied migration; add one with a new ID.

Releases through v0.1.37 declared the whole of `store.ts`. Their updater cannot
verify a later release, and the first release with the contract changes
`configuration` once.

Application tags are `vX.Y.Z`. The separately published `chickpea-cli` package
has its own version and `cli-vX.Y.Z` publication workflow; it does not establish
the application's installed version. Keep all other tests/builds local.

Publish stable application releases with GitHub's immutable-release protection
enabled. The upgrade executor requires the release API's `immutable: true`, a
matching official tag, and the exact fetched commit before executing dependency
scripts. Attach complete notes before publishing. Do not mark a release
prerelease if it is intended for the stable updater. A correction needs a new
version; neither retagging nor replacing a published artifact is an update path.

Each subsequent supported transition must run the populated recipe in
`fixtures/upgrades/v0.1.0.json` on an existing disposable customer-path Worker,
including pre-upload interruption/retry and post-upload recovery. Retain the
baseline source and private before/after readbacks. Registered QA-lane checks
alone do not cover the ordinary customer wrapper path. The initial release
advertises `supportedOrigins: []` until an incoming transition has evidence.

The build embeds application version and commit from the source being built,
not the launcher checkout or an environment-supplied SHA. `.gitattributes`
substitutes the commit in Git source archives. Verify the downloaded archive's
identity as part of publication acceptance; the support report and product
telemetry use the same embedded identity.

### Shared gateway compatibility

The in-repository protocol constant is
`src/slack/gateway/protocol.ts:CHICKPEA_GATEWAY_PROTOCOL_VERSION`. Keep the
gateway implementation private. Record gateway compatibility alongside each
release's acceptance evidence:

| Application release | Required protocol | Acceptance evidence |
| --- | --- | --- |
| v0.1.0 candidate | 1 | Pending the candidate's live release run |
| v0.1.22 | 1 | Node/ngrok candidate `f51d4ec`: shared-app installation, signed-in Admin, real Slack replies, managed restart, and crash recovery passed. The release preserves that runtime source. |
| v0.1.23 | 1 | Cobalt QA lane on `1dfcd57e` (Worker a1958ce6) plus local checks on the release commit: real Slack DM/mention/thread replies, Agent creation with one welcome, instruction proposal approved and read back in Admin, MCP door (instructions, prompts, `create_agent` links) and `/connect` verified; Codex/Claude Code OAuth logins passed. Shared gateway protocol 1 unchanged. |
| v0.1.24 | 1 | Cobalt QA lane on the merged performance tree (Worker ef876eef, PR #114) plus local checks on the release commit: real Slack mention routing with the bash tool (threaded replies), one-time schedules acknowledged and delivered to the channel at the due time, and the Admin Connections/boot journey (catalog paints in its final layout, no legacy gallery, single-fetch Agent switches) passed; full Node suite, local workerd smoke, and recorded offline checks passed. Shared gateway protocol 1 unchanged. |
| v0.1.25 | 1 | Amber QA lane on the merged browser tree (Worker versions 65052400, ca3e6afd, 03305a59, d0afd7cb) plus local checks on the release commit: public browsing with screenshot proof, website login sign-in on a real site, an approved data-changing step, and session recordings of 10.9 MB, 18.5 MB, and 79.2 MB (5 minutes 22 seconds) streamed to Slack through gateway upload tickets and shown in Slack's inline player on desktop and mobile; full Node suite, local workerd smoke, and recorded offline checks passed. Configuration digest updated for the additive website-login column; shared gateway protocol 1 gains two operations. |
| v0.1.26 | 1 | Cobalt QA lane on `4b0fa218` (Worker version f32c552a, sandbox profile) plus local checks on the release commit: the guarded `deploy:sandbox` passed its new R2 check on an R2-enabled account, kept the `BACKUP_BUCKET` binding, and brought the Container application to ready; Admin → Coding sandbox showed Installed but off with the Workers Paid and R2 note and no checkpoints-off line; a real channel mention received one threaded reply. The checkpoints-off path on an account without R2 is covered by local tests only. Shared gateway protocol 1 unchanged. |
| v0.1.27 | 1 | Violet QA lane (sandbox profile, Durable Object migration `v10`) on main `a172a05e` plus #194, #196 and #198 before their merge with the parallel-turns work (Worker versions 0c0769f0 and 9b56b3f0), plus earlier candidate builds for the other journeys: a 61-minute delegated `workspace_task` delivered one final answer with bot-authored commits and a draft PR while the working indicator showed rotating progress and channel mentions were answered in about 10 s; a same-source redeploy mid-task reset the coding worker's Sandbox Durable Object and the worker reconnected and finished; create/welcome/first-approve, instruction approval, a channel schedule, connector file attach with `connection_request`, two named workspaces, sandbox-off follow-up, and persistence across redeploys passed on earlier builds of the same work. The release also contains Durable Object migration `v11` and the per-thread runner groundwork (#182-#185, #187, #188, #190), which are pending the maintainer's final verification on a `v11` lane. Shared gateway protocol 1 unchanged. |
| v0.1.28 | 1 | Violet QA lane (sandbox profile, Durable Object migration `v11`, no new migration) on the release candidate before its merge: `06757df7` (Worker version 06787e1f, runtime identical to main `8ab70372`) for most journeys, then the final tree `df41c71a` (Worker version 1abeee5a, adding #224, #225 and #227). Real channel, DM and mention-free thread replies; `@Chickpea` Agent creation with one welcome and a repository proposal applied on the first `approve`; instruction proposal approved and read back exactly in Admin; a plain turn on a repository-granted Agent made no Sandbox calls; a delegated `workspace_task` opened a draft PR whose commit was authored and committed as the GitHub App bot, while the working indicator showed rotating progress and cleared when the answer posted; two named workspaces stayed isolated; a one-time routine opened a workspace and delivered on time; the workspace restored from its R2 checkpoint after 31 minutes idle; five concurrent streamed answers finished on their first attempt with no degradation. On the final tree: state, sign-in and delivery retained across a redeploy, a clean welcome (#227), a team API-connection read, and a file attached from a workspace. Shared gateway protocol 1 unchanged. |
| v0.1.29 | 1 | Cobalt QA lane (sandbox profile, Durable Object migration `v11`, no new migration) on the release commit `af9a25e4` (Worker version 5e61ccfb), after a deep regression pass of v0.1.28 on the same lane (Worker version 0449c5a2: core Slack journeys, 12-thread streaming bursts, connectors, routines, coding workspaces and their limits, Admin). On the release commit: the first mention 10 s after deploy readiness was answered in 14 s; sign-in, Agents and settings were retained across the redeploy; a DM, a channel mention and a delegated `workspace_task` draft PR authored by the GitHub App bot; Usage showed one row per channel and routine names instead of ids (#231); `workspace_list` kept two open named workspaces and the open limit after an Agent edit moved the thread to a new coordinator instance (#232); a Slack request for all-repositories access produced a valid grant and coding workspaces kept working (#233). Shared gateway protocol 1 unchanged. |
| v0.1.30 | 1 | Cobalt QA lane (sandbox profile, Durable Object migration `v11`, no new migration) on the release commit `32a2d603` (Worker version bdfec9ac), with the shared app subscribed to `agent_session_stopped`. On the release commit: the first mention about two minutes after deploy readiness was answered in 12 s; Admin stayed signed in with every Agent retained; a DM was answered; a Block Kit choice rendered and one click was answered once; an Agent asked to broadcast `@channel` posted it neutralized; a delegated `workspace_task` opened a draft PR authored by the GitHub App bot, went quiet, and after five minutes showed Slack's working indicator with the Stop button; `status` got a private answer with the step, `5+` minutes without progress and the run time; pressing Stop posted one note listing the pushed branch and PR; a typed `stop` with one mid-run message posted one note counting it unread. Steering's other journeys passed earlier on the same lane on builds of #247 (typed stop phrases, two unread messages, the quiet hand-over with `10+`/`15+` check-ins, and stopped plan rows shown as skipped). Shared gateway protocol 1 unchanged; the shared app now also subscribes to `agent_session_stopped`. |
| v0.1.31 | 1 | Cobalt QA lane (sandbox profile, Durable Object migration `v11`, no new migration) on the release commit `e245464b` (Worker version 5b96dc3b), updated in place from a build of `1ce41acd`. The first mention about 80 s after deploy readiness was answered in 14 s; Admin stayed signed in with all 48 Agents retained; a DM was answered; in one thread an Agent recalled a code word from its earlier turn; given a link to another thread, an Agent read it and reported its contents; one message mentioning two Agents got one answer from each in mention order; a 4,900-character answer with bold steps, a link and a code block finished intact. An Agent that asked a teammate for a figure said it was checking, and the teammate answered the person directly; the asking Agent posted no final answer (twice; a known limit of this release). The ask, group-turn and coordinator journeys also passed on Cobalt during development on builds of #270, #271 and #273. Shared gateway protocol 1 unchanged. |
| v0.1.32 | 1 | Cobalt QA lane (sandbox profile, Durable Object migration `v11`, no new migration) on the release candidate `76b12e5b` (Worker version f757aee1), updated in place from a build of `89877141`. Admin stayed signed in, reported 0.1.32 and kept all 48 Agents; the first mention about 30 s after deploy readiness was answered in 15 s; a DM was answered. The v0.1.31 known limit is fixed: an Agent asked for a figure said it was checking and asked a teammate, the teammate answered without mentioning it, and the answer was handed back so the asking Agent gave its final answer 9 s later. The hand-back journeys (a request that needed the teammate's figure, a lookup ending silently) also passed on Cobalt during development on builds of #275. Shared gateway protocol 1 unchanged. |
| v0.1.33 | 1 | Amber QA lane (Durable Object migration `v11`, no new migration) on the release candidate `58e8599b` (Worker version f6f893e1), updated in place from a build of `9d1dec56`. Admin stayed signed in as the Owner and reported 0.1.33; the API-key chat method and default model were preserved; Connect ChatGPT opened the new guided setup dialog; a real Slack DM got one reply through the shared gateway. The GitHub update lookup was rate-limited, so version identity was read from Admin and Cloudflare directly. Sign in with ChatGPT also passed on Amber during development on builds of #276 (fresh Owner sign-in, account confirmation, cross-tab completion, all six account models, and a real Slack reply on the ChatGPT plan). Shared gateway protocol 1 unchanged. |
| v0.1.34 | 1 | Amber QA lane on the acceptance candidate `ac27cb3d`, updated in place from v0.1.33; the release gate passed again on the final tree `97d8e69a`, whose only later change is the update guide. Admin reported 0.1.34 with the Owner signed in and the default model kept, a DM and two channel mentions each got one real Slack reply, and every team and personal connection account stayed ready. After a rollback to v0.1.33, Slack replies continued, and after the update forward the connections saved on v0.1.33 worked once their secrets were re-entered. On the Cobalt QA lane (sandbox profile), `npm run deploy:sandbox` updated an earlier build in place to `ac27cb3d`, a DM got one reply, and a coding task ran on the new container image. Shared gateway protocol 1 unchanged. |
| v0.1.35 | 1 | Amber QA lane on the release candidate `7b450678`, updated in place. Admin reported 0.1.35 with the Owner signed in and the default model and every Agent kept, and a real Slack DM got its reply in 15 s. Effort levels also passed on Amber during development on builds `12ae6ae7` and `3e1b75ff`. Shared gateway protocol 1 unchanged. |
| v0.1.36 | 1 | Amber QA lane on the release candidate `eeece6a6` (Worker version 5f238a1e), updated in place. Admin reported 0.1.36 with the Owner signed in and all 67 Agents kept, and a real DM through the shared gateway got its reply in 13 s. After the shared app gained `mpim:history` and `message.mpim` and the Owner used Reconnect with Slack, in a group DM on the shared app `@Chickpea` read an earlier message, and an Agent answered its handle alone and a plain thread reply. Group DMs passed 9 live cases on a fresh install before #461 merged. Shared gateway protocol 1 unchanged; the gateway now requests `mpim:history`. |
| v0.1.37 | 1 | Cobalt QA lane (sandbox profile, no new Durable Object migration) on `main` at `123f8e4f` (Worker version bb6c956f), whose tree differs from the release commit `4d58e9cd` only in version numbers and one update-guide paragraph, with the MCP server `chickpea-workspace` 3.1.0 and its 18 tools. Inspect returned the model catalog, the Workspace models and each Agent's effective models; a Workspace effort change over MCP applied and its undo restored it; in Slack, "yes, go ahead" approved a Workspace model change. A no-auth MCP server named with a made-up tool was refused with its real tools named, and discovery saved them; disconnect asked first and Admin then showed no connection. A confirmed disable showed Disabled in Admin, and undo on the confirmation enabled the Agent again, which then answered a Channel mention. `list_mcp_clients` marked the current client and `revoke_mcp_client` ended its refresh tokens (`invalid_grant`). A DM routine was listed, paused, resumed and deleted after confirmation over MCP, a forgotten memory came back with undo, and a DM got a reply in about 10 s. Shared gateway protocol 1 unchanged. |
| v0.1.38 | 1 | Amber QA lane on `main` at `505c2f9f` (Worker version d19aa4d1), whose tree differs from the release commit `970e14ba` only in version numbers and the update guide: the batch smoke passed 8 of 8 (DM, channel mention, thread follow-up, Agent creation with one welcome, instruction proposal, Owner save, due-now routine, MCP sign-in resume). Shared gateway protocol 1 unchanged. |
| v0.1.39 | 1 | Cobalt QA lane (sandbox profile, no new Durable Object migration) deployed from the v0.1.38 tag (Worker version 16d33870), then updated in place to `1c9fe368` (Worker version aab4f93f), whose tree the release commit `d476a606` shares. Admin reported 0.1.39 with the Owner signed in, setup ready and all 81 Agents kept; the batch smoke passed 8 of 8 (DM reply in 13.5 s, channel mention in 14.3 s); the authorization-server metadata listed only `none`, and a registration shaped like claude.ai's, without `application_type`, was accepted as a public client. Shared gateway protocol 1 unchanged. |
| v0.1.40 | 1 | Cobalt QA lane (sandbox profile, no new Durable Object migration) deployed from the v0.1.39 tag (Worker version 7b0fadf2), then updated in place to the release candidate `8a0e4db9` (Worker version f4652495), which differs from the release commit only in the update guide's v0.1.40 paragraph and this table. On v0.1.39 a channel mention carrying a synthetic Markdown file got its reply. After the update Admin reported 0.1.40 with the Owner signed in, setup ready and all 82 Agents kept; a follow-up in that thread got a reply without an error, and its earlier file had no handle, as designed for rows written before the update; the batch smoke passed 8 of 8 (DM reply in 13.7 s, channel mention in 12.9 s). Shared gateway protocol 1 unchanged; the attachment read gains an optional `accept` field and the `zip_original` representation, which the shared gateway served before this release. An older gateway answers `attachment_field_not_allowed`, which Core reports as `gateway_attachment_unsupported`, and analysis reads retry without `accept`. |
| v0.1.41 | 1 | Amber QA lane (no new Durable Object migration) deployed from the v0.1.40 tag (Worker version 623cf393), then updated in place to the release candidate `8cfa26b1` (Worker version 8e081ced), which differs from the release commit only in the update guide's v0.1.41 paragraph wording and this table. On v0.1.40 a channel mention got its reply, so its usage row was written without a stored Slack message time. After the update Admin reported 0.1.41 with the Owner signed in, setup ready and all 115 Agents kept; a threaded mention in that thread got its reply; on Usage, the row written on v0.1.40 opened its channel message and the new reply's row opened inside its thread, both through the fallback link, because the shared gateway does not offer `chat.getPermalink`; the batch smoke passed 8 of 8 (DM reply in 13.8 s, channel mention in 16.1 s). Shared gateway protocol 1 unchanged; a person's edit (`message_changed`) reaches Chickpea through the gateway as before. |
| v0.1.42 | 1 | Amber QA lane (no new Durable Object migration) deployed from the v0.1.41 tag (Worker version ba38706b), then updated in place to the release candidate `dad21b5a` (Worker version ee04e3f6), which differs from the release commit only in the update guide's v0.1.42 paragraph wording and this table. On v0.1.41 a root DM to Chickpea got its reply. After the update Admin reported 0.1.42 with the Owner signed in, setup ready and all 126 Agents kept; a plain reply in that DM thread was answered by Chickpea, with no hand-off; the batch smoke passed 8 of 8 (DM reply in 15.1 s, channel mention in 14.0 s). Shared gateway protocol 1 unchanged; during #588's checks on the same lane, clicks on the front desk's card and the edit and delete of a message that closed a card reached Chickpea through the gateway. |
| v0.1.43 | 1 | Amber QA lane (no new Durable Object migration) deployed from the v0.1.42 tag (Worker version 439a6edf), then updated in place to the release candidate `e53935d7` (Worker version 18cc6b90), which differs from the release commit only in the update guide's v0.1.43 paragraph wording and this table. On v0.1.42 a member added a website login on their own Agent, stored as a personal login. After the update Admin reported 0.1.43 with the Owner signed in, setup ready and all 130 Agents kept; the Owner's Admin showed that login as a team login; the member's Websites tab showed `Ask an Owner or Admin to add a website login.` with no Add or Remove button, and the member's add request returned 403; the member's root DM to Chickpea went straight to that Agent, which the member created, and the Agent signed in with the login and reported the site's secure area; the batch smoke passed 8 of 8 (DM reply in 16.3 s, channel mention in 13.3 s). Shared gateway protocol 1 unchanged. |
| v0.1.44 | 1 | Amber QA lane (core profile; every standing lane had already applied Durable Object migration `v12`) updated in place from a build of main `ef7919e1` (Worker version 349c4654) to the release candidate `0acc4b2c` (Worker version cb50fa48); the release commit changes only docs after it. Admin reported 0.1.44 with the Owner signed in, setup ready and all 154 Agents kept; a real DM got its reply in 6.4 s; the batch smoke passed 8 of 8 (DM reply in 5.5 s, channel mention in 7.1 s). Because no standing lane could serve v0.1.43 after `v12`, the update from v0.1.43 ran on a disposable customer-path Worker in the Violet lane's workspace with a run-owned Slack app: installed fresh from the v0.1.43 tag (Worker version 17a11419, DM reply in 14.3 s), then updated by the update guide's `npm run deploy` to `fdd61909` (Worker version ec190799), which applied D1 `0003_client_assertion_expiry` and `v12`; Admin kept the same Owner session, reported 0.1.44 and kept its Agent, and a DM got its reply in 5.9 s. A fresh install of `fdd61909` on a second disposable Worker (version 69ede326) granted all 30 requested bot scopes, the seven new ones included, listed Google Gemini at the provider step, signed the first Owner in, and answered a DM in 7.3 s. Both disposable installations, their Slack apps and their D1 databases were deleted. Shared gateway protocol 1 unchanged; Core's gateway operation lists gain the canvas methods, `files.info`, and `conversations.create`, `conversations.invite` and `conversations.setPurpose`, which an older gateway answers as unsupported (#630, #632). |
| v0.1.45 | 1 | Cobalt QA lane (sandbox profile; no new D1 or Durable Object migration) updated in place from a build of main `c264a73d` (Worker version 0c84418e) to the release candidate `dd8a0859` (Worker version 163b39a1); the release commit changes only docs after it. Admin reported 0.1.45 with the Owner signed in, setup ready and all 103 Agents kept; a real DM got its reply in 5.5 s; the batch smoke passed 8 of 8 (DM reply in 5.0 s, channel mention in 6.6 s). The update from v0.1.44 ran on a disposable customer-path Worker in the Violet lane's workspace with a run-owned Slack app: installed fresh from the v0.1.44 tag (Worker version 986ff19d, DM reply in 7.1 s), then updated by the update guide's `npm run deploy` to `dd8a0859` (Worker version c4b430f0), with no migration to apply; Admin kept the same Owner session, reported 0.1.45 and kept its Agent, model and Slack connection, and a DM got its reply in 5.8 s. The disposable installation, its Slack app and its D1 database were deleted. Both checks had also passed on the earlier candidate `726f508b`, before main gained #910, with the lane updated from `c0013c14`, the commit Chickpea Cloud production serves. Shared gateway protocol 1 unchanged. |
| v0.1.46 | 1 | Cobalt QA lane (sandbox profile; no new D1 or Durable Object migration) deployed from the v0.1.45 tag (Worker version d55c9569), then updated in place to the release candidate `b6e21d77` (Worker version 02516faf, with the lane's secret egress Worker deployed first); the release commit changes only docs after it. On v0.1.45 a real DM got its reply in 5.7 s and the Worker reported `redact_query_string` false. After the update Admin reported 0.1.46 with the Owner signed in, setup ready and all 107 Agents kept, the Worker reported `redact_query_string` true, a real DM got its reply in 5.0 s, and the batch smoke passed 8 of 8 (DM reply in 4.7 s, channel mention in 5.0 s). The update from v0.1.45 ran on a disposable customer-path Worker in the Violet lane's workspace with a run-owned Slack app: installed fresh from the v0.1.45 tag (Worker version b2231043, DM reply in 5.4 s), then updated by the update guide's `npm run deploy` to `b6e21d77` (Worker version d3f03c9f), with no migration to apply; `redact_query_string` went from false to true, Admin kept the same Owner session, reported 0.1.46 and kept its Agent, model and Slack connection, and a DM got its reply in 7.3 s. Because the setup routes changed (#919), a fresh public install of `fb24bb2b` ran on a second disposable Worker in the Amber lane's workspace (Worker version c9b35d31): all 30 requested bot scopes granted, first-Owner sign-in, OpenAI with gpt-5.6-terra, and a DM reply in 6.5 s, with `redact_query_string` true and no egress binding. Both disposable installations, their Slack apps and their D1 databases were deleted. Shared gateway protocol 1 unchanged. |

Run `npm run verify:gateway-live` against the explicitly selected approved
gateway, followed by real installation/Slack delivery on the candidate. The
command creates a short-lived claim; its result proves the handshake only.
Do not change the shared gateway's configuration as part of an application
release. Do not declare old deployments unsupported without a separately
announced compatibility change and migration path.

## One-time initial-history cut

This repository's initial cut is explicitly authorized to produce one public
root commit named **`initial version v0.1.0`**, archive previous history, and
retire the old public branches and `cli-v0.1.0` tag. This is a one-time release
operation, not a routine step for future releases. Preserve the published npm
CLI artifact and the source to which its retired tag pointed.

1. Complete the implementation PR/review and all source and attended acceptance
   gates. Coordinate other open branches/PRs and freeze pushes for the cut.
   Inventory remote refs, release/tag metadata, repository settings, and branch
   protection; retain the exact expected remote `main` SHA privately.
2. Create a private mirror and a `git bundle --all` archive containing all old
   refs, including the annotated CLI tag. Save GitHub release metadata beside
   it. Clone from the bundle into a different directory, run `git fsck --full`,
   compare every archived ref/object ID, and check out the CLI tag's source.
   Record checksums and restore evidence. An untested bundle is not sufficient.
3. Create the prospective root commit from the reviewed candidate's exact tree
   with `git commit-tree <tree>` and no parent. Use the exact message above.
   Keep all migration files/declarations and attribution unchanged. Check that
   the candidate/root tree IDs agree. Build and run the full release gate from
   a clean checkout of this prospective root, including embedded source identity
   and the source archive. Bind live evidence to this candidate according to
   the live-verification workflow; a changed tree invalidates prior evidence.
4. Immediately before replacing public history, re-read remote refs/protection
   and require the expected SHA. Temporarily change only the protection needed
   for this authorized cut; use an explicit expected-SHA force-with-lease for
   `main`. Restore protection immediately and verify it. Stop on any concurrent
   ref change. Never use an unqualified force push or disable unrelated controls.
5. Retire only the inventoried, archived old branches and old CLI tag/release
   reference. Preserve the archive and published npm package. Verify remote
   `main` has exactly one ancestor-inclusive commit, the expected message/tree,
   and the restored protection. Close or retarget obsolete PRs deliberately.
6. Create `v0.1.0` and its immutable GitHub release on that exact root. Verify
   the API/tag/commit, source archive build identity, installation guide, and
   Settings no-update/current states. Record the new canonical source SHA.

Tell existing contributors to retain local work and use a fresh clone/rebase
onto the new root; a normal pull cannot reconcile rewritten ancestry safely.
Old clones, forks, GitHub pull-request refs, and caches can retain old commits.
This operation simplifies public history and does not erase previously exposed
material. Never delete the private archive to imply otherwise.

The initial launcher refuses newly introduced plain Worker variables and resource classes before deployment. A transition requiring either needs a reviewed launcher update and explicit compatibility support first. The customer upgrade path uses version upload plus exact-version activation with a minimal configuration, preserving existing routes, domains, crons, observability, logpush, and tail consumers. Wrangler may synchronize service/environment tags. Guided upgrades support only the core profile until the Sandbox container-image path has explicit implementation and live acceptance. Verify this path on the disposable customer installation; an ordinary deployment does not prove it.
