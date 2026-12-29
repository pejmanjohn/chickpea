# Models and Flue/Pi upgrades

This runbook is for contributors. It explains how a new model reaches a
Chickpea installation, and how to move Chickpea to a newer Flue release and
the Pi version that Flue ships with.

## How a new model reaches an installation

A model is usable only when Chickpea can route it with known request behavior.
The source depends on how the workspace pays for the model.

| Source | Needs an app update | What it covers |
| --- | --- | --- |
| Pi's built-in tables (`@earendil-works/pi-ai`) | Yes | Anthropic and OpenAI API-key models. The tables are generated when Pi is released and do not refresh at run time. |
| Hosted catalog (`catalog/current.json`) | No | API-key models that the installed Pi does not know. Each entry maps to a compiled request profile. Keep the subscription lane for older installations. |
| Engine lists (`catalog/engines.json`) | No | Claude Code and Codex subscription models, their limits and their supported efforts. |
| Live provider lists (`/v1/models`) | No | The picker only. A listed model runs only if one of the sources above can route it. |
| Workers AI binding | No | Flue gives an unknown `@cf/...` ID zero metadata (no cost, no context window). Chickpea curates Workers AI models instead. |
| Reviewed Gemini table (`src/config/gemini-models.ts`) | Yes | The only Google Gemini models Chickpea registers. Gemini stays out of the hosted catalog, which accepts only `anthropic/` and `openai/` entries. |

Pi's `refresh()` only changes providers that load their model list at run time
(in Pi 1.1, only Radius). It does not add Anthropic or OpenAI models.

Installations refresh the hosted catalog about every 6 hours from the
repository's `main` branch. A merged revision is therefore a release to every
installation. A hosted entry can only select a profile that the installation
already compiles, so it cannot add new request behavior.

An installation rejects the whole hosted document, not only one entry, when
any entry names a profile that the installation does not compile
(`src/model-catalog/schema.ts`). The installation keeps its last accepted
catalog and rejects every later revision that still carries that entry.
Withdrawing the API-key models in `BUNDLED_API_KEY_ADDITIONS` requires an app
update because their bundled routes take precedence over the hosted catalog.

### Publish a model for Claude Code or Codex

1. Edit the appropriate list in `catalog/engines.json` in picker order. Use
   the vendor id without its provider prefix. Set the context and output
   limits and the supported efforts. Set `minVersion` when an older client
   cannot run the model. For Claude budget thinking set `thinking` to
   `budget`. For Codex set `clientWindow` when the app-server uses a larger
   window. To retire a choice, mark it `legacy` so existing Agents keep working.
2. Raise `revision`, update `generatedAt` and run `npm run verify:model-catalog`.
3. Prove the model on a real subscription on staging. A deployment may point
   `CHICKPEA_ENGINE_MODELS_URL` at an HTTPS copy of the candidate.
4. Merge to publish. Installations check for updates when someone opens a
   model list, about once an hour. Bundled mode disables both catalog fetches.

Each installation stores its last accepted engine list and refresh lease
separately from the API-key catalog. It uses the bundled list until it has a
valid newer revision. An older engine skips rows it cannot run. A document
that leaves either engine without a choice cannot replace the last good copy.

### Add a Gemini model

Gemini models never go in the hosted catalog: a `google/` entry makes every
released installation reject the whole document.

1. Add the model to `OFFERED_GEMINI_MODELS` in `src/config/gemini-models.ts`, copied
   from Pi's `GOOGLE_MODELS` when Pi ships it.
2. Check that Pi sends a `thinkingLevel`, not a token budget, for the id.
   Pi 1.5.2 misses unversioned IDs and lacks Google's XHIGH level. Recheck
   the compatibility code in `src/config/gemini-payload.ts` on Pi upgrades.
   `tests/gemini-provider.test.ts` compares multi-turn requests with Carbon.
3. Add its price to a new catalog file, as for any model.
4. The unsupported-model text follows the offered list. Update the Admin
   onboarding note if the model changes the recommended choices.

Hosted credits charge only for models that have a reviewed list price in
`src/usage/pricing/catalogs/`. A model without one runs with the customer's own
key and is refused on credits. Pi's `cost` metadata never sets a charge. A
price past its review date keeps serving, charged at the model's newest
effective price; see [price review](price-review.md).

### Add a model to the hosted catalog

1. Add the entry to `catalog/source.json` with its lanes, `provenance`, and
   `laneStatus`. Increase `revision`. Use only profiles that released
   installations already compile.
2. For each OpenAI lane, read `thinkingLevelMap.off` in Pi's own entry for the
   model: `openai` for the API-key lane, `openai-codex` for the subscription
   lane. If it is `null`, the model rejects reasoning effort `none`, so the
   lane's profile must also map `off` to `null`, which omits the effort.
   `tests/model-catalog.test.ts` enforces this for the bundled and hosted
   catalogs. For example, GPT-6.1 Sol rejects `none` and the Sol-tier profile
   sends it, so the bundled API-key lane uses the Astra-tier profile, which
   omits it. When Pi has no entry for the model, ask the API: run
   `npm run verify:model-compatibility:live -- --live --lane openai-api-key --model <id>`
   once as is and once with `--reasoning medium`. Its `sentReasoningEfforts`
   shows the effort each request sent. The OpenAI API-key profiles also carry
   the request flags of Pi's own GPT-6 entries, such as explicit prompt cache
   breakpoints and tool search. Check that the model page lists
   `prompt_caching` and `tool_search` before you put a new model on one.
3. Run `npm run catalog:build -- --write`. It writes `catalog/current.json` and
   the unchangeable `catalog/releases/revision-<N>.json`.
4. Run `npm run verify:model-catalog`.
5. To offer the model on credits, add a reviewed price version, with the
   provider's pricing page as `sourceUrl`. Its review date only tells an
   operator when to check the price again; see [price review](price-review.md).

## Upgrade Flue and Pi

1. Read Flue's release lockfile for the target version. Pin every
   `@earendil-works/*` package to the version that Flue was tested with. Use
   `overrides` for packages Chickpea does not depend on directly. If npm
   resolves a range to a newer release, the lockfile can hold two copies of
   Pi. `tests/node-lane-guard.test.ts` fails when any Pi package resolves
   twice or at a different version from `pi-ai`.
2. Run `npm ci --strict-allow-scripts`, then `npm run typecheck`.
3. Check every provider wrapper against Pi's changelog. In Pi 1.1, providers
   receive a `TranscriptContext`: the system prompt and tools are system
   messages, and later system messages can add or remove tools. Read them with
   `getCurrentSystemPrompt()` and `getCurrentTools()`. Create provider input
   only with `normalizeContext()`. Turn off any request behavior that a new Pi
   turns on by default until it is measured: add it to
   `TURNED_OFF_PI_DEFAULTS` in `src/config/pi-provider-registry.ts`, which
   every request applies. It turns off Pi 1.5.1's Anthropic message threads,
   and Pi 1.3's OpenAI `configuration_update` effort, which OpenAI applied
   only in part when measured.
4. Run `npm run catalog:reconcile`. It reports catalog API-key lanes that the
   new Pi now ships natively. An API-key lane routes to Pi's own model as soon
   as Pi ships it (`resolveActiveCatalogRoute` in
   `src/model-catalog/catalog.ts`). `laneStatus` records the review state and
   does not change routing. The upgrade therefore moves every reported lane to
   the native route. List the reported lanes in the upgrade pull request as
   follow-up live checks. After a live check on the native route, mark the
   lane `native_verified` with a `retainUntil` date. Keep the entry until that
   date, because older installations still route through it.
5. Regenerate request snapshots that follow Pi's wire format, such as
   `UPDATE_SHARED_PREFIX=1 node --import tsx --test tests/shared-prefix.test.ts`.
   Review the diff before you accept it. The shared-prefix snapshot,
   `src/agents/shared-prefix-tools.json`, also feeds the hosted prewarm:
   `sharedPrefixRequests()` builds each prewarm from it, one per Agent kind
   and interactive shape, eight per model. The `management`, `coding` and
   `front_desk` segments are never warmed: their first request writes the
   prefix, and a charge may name a shape that includes one of them, such as
   `system/interactive_streaming_management`. A prewarm carries
   `betas` beside its wire `body`, because the Anthropic API refuses `betas`
   in the body. The hosted prewarm must POST `body` as JSON to
   `https://api.anthropic.com/v1/messages?beta=true`. When `betas` is not
   empty, it must also send `anthropic-beta: <betas joined by ",">`. Pi 1.1
   added `betas`, so check that the hosted prewarm sends them this way before
   the hosted service updates to this core.
6. Run `npm run verify:regression`, then the live checks for the changed
   provider paths.

## Update Claude Code or Codex

Run `npm run engines:update` for a read-only JSON report. Claude Code follows
npm's stable tag. Codex takes the highest stable version published at least
24 hours ago. The updater skips deprecated releases and marks an older
candidate with `status: "older"`. It never downgrades. A registry error
stops the check.

Run `npm run engines:update -- --write` to apply both updates, optionally
adding `--engine claude-code` or `--engine codex`. The `applied` object lists
the versions written. The Linux x64 versions and
SHA-256 hashes live in `src/sandbox/native/cli-pins.json`. The updater
regenerates the Dockerfile downloads, recipe digest and version literals
in the registry and driver, keeping the daemon self-contained. Claude Code
also updates the matching Agent SDK in the package manifest and lockfile.
Run `npm ci --strict-allow-scripts` before building with the updated SDK.

Run `npm run verify:host -- --shared -- npm run verify:engines` with Docker
and OpenSSL. Cache the Node base image named in the engine Dockerfile
locally first. The real binaries run against loopback providers in a Linux
container with external networking disabled. On ARM64 the check uses the
native Claude binary verified against the SDK manifest and requires x64
emulation for Codex. Only emulated Codex uses its launch arguments for
identity because Linux reports the emulator as its executable. The checks
on process start time and privileges still run.

The check mounts Slack and workspace management tools. It exercises plain
answers at each effort, a tool call, resume, a picture result, Stop during a
request and an unfamiliar model ID. It leaves parallel tool calls, stored
history, budget-thinking models and conversation compaction uncovered.
A CLI that makes an optional call without using the proxy settings fails at DNS
and is not reported.

Claude's `droppedHeaders` lists names for review only. A refusal or unknown
event means the new wire format needs review. Inspect the named host, path,
header, field or event before changing the policy or driver. Keep recordings tied
to their original versions. Open a PR for review. A real subscription
check on staging is still required before production.
