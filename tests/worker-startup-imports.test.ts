import assert from 'node:assert/strict';
import { rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { directImporters, importGraph, reachable, workerEntries } from './helpers/import-graph.ts';
// @ts-expect-error Build tooling JavaScript helper.
import { compareSizes, exportCommit, formatGrowth, growthFailure, growthLine, growthPlan, short } from '../scripts/lib/budget-growth.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * Modules that load on first use and never at Worker startup, with where they
 * first load. Every module a Worker's entry imports statically loads before a
 * Durable Object's constructor runs, at about 0.1 s per MiB. One static import
 * from anything the entry reaches turns a lazy load into a no-op, which is how
 * the lazy loads of just-bash and shared-prefix.ts stopped working unnoticed.
 */
const LAZY_MODULES: Record<string, string> = {
  'src/agents/model-access-lookup.ts': 'the model access interceptor on its first operation',
  'src/slack/turn-judges.ts': 'Slack admission judges',
  'just-bash': "a Flue agent's sandbox (agents/slack-thread.ts, config/egress.ts)",
  'src/agents/shared-prefix.ts': "the Anthropic platform-funded payload hook (config/model-access.ts)",
  'src/agents/shared-prefix-tools.json': "the Anthropic platform-funded payload hook (config/model-access.ts)",
  '@composio/core': 'the Composio client (config/composio-settings.ts)',
  'src/management/mcp-listing-record.ts': "a conversation's MCP listing record (config/profile-mcp.ts)",
  'src/connections/key-parts.ts': "a key's placement on a request or in its slots (connections/connection-check.ts, agents/slack-thread.ts, config/connector-secrets.ts)",
  'src/management/reviewed-tools.ts': "a person's change to a reviewed connector's tools (management/service.ts, admin/routes.ts)",
  'src/connections/catalog/manifests':
    "a connector's detail (connections/catalog/index.ts): turn staging, an Agent object's start, the Composio provider, Admin",
  'image-in-browser': 'image output preparation (images/prepare-output.ts)',
  'unpdf': 'the first PDF attachment read (slack/attachment-normalization.ts)',
  '@modelcontextprotocol/sdk/client': 'the MCP SDK (config/mcp-sdk.ts): a connection test, an identity probe, an OAuth start, exchange, refresh or registration',
  '@modelcontextprotocol/sdk/validation': 'the MCP SDK (config/mcp-sdk.ts): a connection test or an identity probe',
  '@modelcontextprotocol/sdk/shared/auth-utils.js': "the MCP SDK (config/mcp-sdk.ts): an OAuth authorization's start",
  '@modelcontextprotocol/server': 'the management MCP server (management/mcp.ts), behind the MCP route app.ts mounts lazily',
  'better-auth': 'Better Auth (auth/better-auth.ts): a sign-in, a session read, an MCP or an Admin authentication',
  '@better-auth/mcp': 'Better Auth (auth/better-auth.ts): a sign-in, a session read, an MCP or an Admin authentication',
  '@better-auth/cimd': 'client ID metadata documents (auth/mcp-client-metadata.ts, from auth/better-auth.ts)',
  'src/auth/mcp-client-metadata.ts': 'client ID metadata documents (auth/better-auth.ts)',
  'src/auth/better-auth-runtime.ts': "Better Auth's public routes (app.ts) and Admin's sign-out (admin/routes.ts)",
  'src/auth/better-auth-routes.ts': "Better Auth's public routes (auth/better-auth-runtime.ts)",
  'src/auth/mcp-oauth-routes.ts': 'the MCP resource and its sign-in pages (app.ts)',
  'src/management/mcp.ts': 'the management MCP server (auth/mcp-oauth-routes.ts)',
  'src/management/playbook': 'get_guide and the discovery guide resource (management/mcp-v5/tools.ts, management/mcp.ts)',
  'src/management/recipes.ts': 'a workspace recipe export or preview (management/service.ts)',
  'src/management/setup-return-app.ts': "a finished MCP setup link's success page (management/setup-routes.ts)",
  'src/slack/group-dm/runtime.ts': "start_slack_group_dm's first call (slack/group-dm/tools.ts)",
  'src/slack/group-dm/service.ts': "start_slack_group_dm's first call (slack/group-dm/runtime.ts)",
  'src/slack/channel-creation/runtime.ts': "create_slack_channel's first call (slack/channel-creation/tools.ts)",
  'src/slack/channel-creation/service.ts': "create_slack_channel's first call (slack/channel-creation/runtime.ts)",
  'src/management/slack-key-setup.ts': "an Add key setup's issue, its approval-time setups, or a pasted-key check (management/service.ts)",
  'src/slack/key-form.ts': 'an Add key card, click or form (channels/slack.ts, cloudflare.ts, slack/run-turn.ts)',
  'src/slack/board-ask-modal.ts': "a Work Board question's Answer click or form (channels/slack.ts, cloudflare.ts, slack/gateway/node-runtime.ts)",
  'src/connections/connection-reason.ts': "a failed connection check (connections/connection-check.ts) or a key setup page (management/setup-routes.ts)",
  'src/connections/reflected-credential.ts': "an MCP listing or account probe read against the credential it was sent (config/mcp-test.ts, config/mcp-identity.ts, management/mcp-listing.ts)",
  'src/connections/inspect.ts': "inspect_connection's first call, or connect_service's check of a custom MCP server (management/service.ts, live-service.ts, mcp-v5/connections.ts)",
  'src/connections/openapi-digest.ts': "the first OpenAPI document inspect_connection reads (connections/inspect.ts)",
  'src/slack/canvases/service.ts': 'a canvas tool call (slack/canvases/tools.ts)',
  'src/slack/ui/card-set-message.ts': 'a card click redraw or an update_card call (channels/slack.ts, slack/ui/agent-card-redraw.ts)',
  'src/slack/ui/agent-card-redraw.ts': "update_card's first call (agents/slack-thread.ts)",
  'src/admin/web-chat-routes.ts': "a chat request under an Agent in Admin (admin/routes.ts)",
  'src/admin/web-chat-press.ts': "a chat request under an Agent in Admin (admin/web-chat-routes.ts)",
  'src/admin/web-chat-viewer.ts': "a chat request under an Agent in Admin (admin/web-chat-routes.ts)",
  'src/web-chat/handles.ts': "a chat request under an Agent in Admin (admin/web-chat-routes.ts)",
  'src/slack/funding-refusal-reply.ts': 'an out-of-usage reply or an Ask an Owner click (slack/run-turn.ts, channels/slack.ts)',
  'src/board/store.ts': "the Work Board's first call: boardExecute, the alarm's retention sweep, a restore, or a board port (state/tag-state-stores.ts, config/state-backend.ts)",
  'src/board/lifecycle.ts': 'the Work Board store (board/store.ts)',
  'src/slack/board-projection.ts': "a Work Board Slack post coming due, or a question's Answer click or form: the state store's alarm or the Node relay (cloudflare.ts, slack/node-turn-relay.ts, slack/board-ask-modal.ts)",
  'src/agents/board-tools.ts': "a Slack Agent's first create_board_task or list_board_tasks call (agents/board-tool-mount.ts)",
  'src/slack/answer-release.ts': "a turn's shadow of the host answer release, with its latency log (slack/run-turn.ts), or the host release itself",
  'src/slack/host-release-relay.ts': "a reply's relay while host answer release is on (slack/agent-view-presentation.ts)",
  'src/routines/execution-failure.ts': 'a routine executor classifying a failure (routines/execution.ts)',
  'src/routines/delivery.ts': 'a routine delivery or heartbeat pause notice sweep',
  'src/routines/commands.ts': "a person's exact !routine or !routines command (slack/run-turn.ts)",
  'src/routines/service.ts': "a routine command, schedule action, confirmed deletion or takeover, or Admin (routines/commands.ts, routines/slack-command.ts, management/service.ts, admin/routes.ts)",
  'src/routines/pause-notice.ts': "a routine's out-of-usage pause, or the good run after it (routines/execution.ts)",
  'src/routines/post-components.ts': "a routine result that posts (routines/execution.ts) and a post with components (routines/delivery.ts)",
  'src/routines/recovery-store.ts': "a routine's observation lease, notice receipt, recovery event or operator incident (cloudflare.ts routinesRecovery, routines/store.ts)",
  'src/routines/notice-copy.ts': "a routine occurrence's one notice (routines/delivery.ts)",
  'src/routines/side-effects.ts': "a routine attempt that reads its agent (routines/execution.ts)",
  'src/routines/recovery.ts': "a routine attempt: its observation lease, delivery recovery and notice (routines/execution.ts)",
  'src/routines/recovery-window.ts': "a routine attempt's recovery (routines/recovery.ts), the pause sweep (routines/delivery.ts) or the heartbeat backstop (routines/recovery-store.ts)",
  'src/routines/reattachment.ts': "a dispatched routine attempt that reattaches or delivers (routines/execution.ts, routines/recovery.ts)",
  'src/review/record.ts': "a run's Help improve Chickpea copy being built, after its reply (review/capture.ts)",
  'src/review/website-logins.ts': "a run's Help improve Chickpea copy being built, after its reply (review/record.ts, from review/capture.ts)",
  'src/review/html-references.ts': "a run's Help improve Chickpea copy being built, after its reply (review/website-logins.ts)",
  'src/connections/service-error-text.ts': "a Composio-reported failure's reason (connections/providers/composio.ts)",
  'src/connections/providers/composio/google-file-gate.ts': "a Google file tool call by an Agent limited to chosen files (connections/providers/composio.ts)",
  'src/connections/google-file-choice.ts': "a file a limited Agent created (connections/managed.ts) or the Google file gate (connections/providers/composio/google-file-gate.ts)",
  'src/connections/google-file-picker.ts': "Admin's Google file picker (connections/store.ts, admin/routes.ts)",
  'src/connections/providers/composio/google-file-finder.ts': "Admin's Google file picker asking Google (connections/providers/composio.ts)",
  'src/connections/providers/composio/google-ads-changes.ts': "a Google Ads budget-change report's first call (connections/providers/composio.ts)",
  'src/connections/providers/composio/google-ads-promotions.ts': "a Google Ads promotion tool's first call (connections/providers/composio.ts)",
  'src/connections/providers/composio/google-ads-promotion-plan.ts': "a Google Ads promotion tool's first call (connections/providers/composio/google-ads-promotions.ts)",
  'src/connections/providers/composio/google-ads-rows.ts': "a Google Ads budget-change or promotion call's first read (connections/providers/composio/google-ads-changes.ts, google-ads-promotions.ts)",
  'src/admin/usage-report.ts': "a hosted Usage report or activity page (admin/usage-api.ts)",
  'src/admin/routes.ts': "Admin's first request (app.ts)",
  'src/management/setup-routes.ts': "a setup link's or Admin's first request (app.ts, admin/routes.ts)",
  'src/management/connect-routes.ts': "a connect page's first request (app.ts)",
  'src/slack/agent-apps/admin-routes.ts': "an Agent app's token page, in Admin (admin/routes.ts)",
  'src/slack/agent-apps/service.ts': "an Agent app's first press, delivery or job, or a state store's sweep finding a live app (slack/agent-apps/live.ts)",
  'src/admin/page.ts': "an Admin page's first render (admin/routes.ts, slack/agent-apps/admin-routes.ts)",
  'src/management/connector-landing-page.ts': 'a connect page or a setup link (management/connect-routes.ts, management/setup-routes.ts)',
  'src/config/connector-logos.ts': 'an Admin page or a connect page (admin/page.ts, management/connector-landing-page.ts)',
  'src/config/suggested-skills.ts': "an Admin page's first render (admin/page.ts)",
  'src/admin/billing-api.ts': "the Plan page's API, on its first request (admin/routes.ts)",
  'src/state/test-run-lifecycle.ts': "a state store's first test run, test-run alarm pass or cancellation pass (cloudflare.ts)",
  'src/state/test-run-instance.ts': "a test run's first dispatch or step (cloudflare.ts)",
  'src/usage/test-run-usage.ts': 'the test-run lifecycle or tools (state/test-run-lifecycle.ts, management/mcp-v5/test-runs.ts)',
  'src/agents/test-run-plan.ts': 'the test-run instance port or tools (state/test-run-instance.ts, management/mcp-v5/test-runs.ts)',
  'src/management/mcp-v5/test-runs.ts': "a practice tool's first call (management/mcp-v5/tools.ts)",
  'src/management/mcp-v5/schedule-preview.ts': "preview_schedule's first call (management/mcp-v5/tools.ts)",
  'src/management/mcp-v5/schedule-preview-schemas.ts': 'the management MCP server (management/mcp-v5/tools.ts, from management/mcp.ts)',
  'src/management/mcp-v5/setup-reason.ts': 'get_setup_status reading a failed setup (management/mcp-v5/reads.ts)',
  'src/browser/approval.ts': "browser_open's or browser_act's first call (browser/tools.ts)",
  'src/slack/turn-plan-reads.ts': "a turn's hand-off and begin (cloudflare.ts, slack/thread-runner.ts)",
  'src/management/model-sources.ts': 'management model choices and availability (management/live-service.ts)',
  'src/config/workspace-chat-models.ts': 'Google chat model choices on a registered host (slack/workspace-turn-host.ts)',
  'src/slack/workspace-turn-runtime.ts': 'a selected Slack workspace turn or delivery (slack/workspace-turn-host.ts)',
  'src/observability/turn-timeline.ts': "a turn's latency record (slack/thread-runner.ts, slack/run-turn.ts)",
  'src/slack/turn-envelope-builder.ts': "the runner prepares its Agent dispatch (slack/run-turn.ts)",
  'src/config/turn-read-batch.ts': "a thread runner's first turn, or a state store's first read batch (cloudflare.ts)",
  'src/routines/principal-attributes.ts': "a scheduled occurrence's first dispatch as its runs-as member (routines/execution.ts)",
  'src/routines/day-post.ts': "a scheduled occurrence's first prompt or post (routines/execution.ts, routines/delivery.ts)",
  'src/routines/day-post-store.ts': "a report date's first listing or settlement (cloudflare.ts routinesDayPost, routines/store.ts)",
  'src/config/agent-recipe-store.ts': "a recipe's Create, or a read or write of the setup that waits on an Agent (cloudflare.ts configRecipe, config/store.ts)",
  'src/config/agent-pending-setup.ts': "the record of the setup that waits on an Agent (config/agent-recipe-store.ts, routines/recipe-store.ts)",
  'src/management/agent-recipe-routes.ts': "a host's first call for a recipe's member (app.ts)",
  'src/management/agent-recipe-create.ts': "a recipe's context read or Create (management/agent-recipe-routes.ts)",
  'src/management/agent-recipe-host.ts': "the schemas of a recipe route's request and answer (management/agent-recipe-create.ts)",
  'src/routines/event-store.ts': "the event inbox's first event, claim or sweep (cloudflare.ts routinesEvents, routines/store.ts)",
  'src/events/ingress-routes.ts': "a sender's first event (app.ts)",
  'src/events/schemes.ts': "a sender's first event, or a trigger's source (events/ingress-routes.ts, routines/event-store.ts)",
  'src/events/filter.ts': "a sender's first event, or a trigger's source (events/ingress-routes.ts, routines/event-store.ts)",
  'src/routines/event-payload.ts': "an event's payload, as its endpoint keeps it or a run's prompt shows it (routines/prompt.ts)",
  'src/routines/recipe-store.ts': "a step of the start of a recipe's schedules (cloudflare.ts routinesRecipe, routines/store.ts)",
  'src/management/typed-key.ts': 'the save rule for a typed key (management/setup-routes.ts, admin/connection-key-replacement.ts, management/key-in-chat.ts)',
  'src/management/key-in-chat.ts': "save_connection_key, or try_connection on an MCP connection (management/discovery.ts)",
  'src/management/saved-key-check.ts': 'a saved key checked under new settings (management/service.ts, management/live-service.ts)',
  'src/connections/connection-token.ts': "a request whose token Chickpea gets and renews (config/egress.ts), or a turn that mounts one (agents/slack-thread.ts)",
  'src/config/api-oauth-custom.ts': "a custom API's own sign-in: its token, setup page or check (connections/connection-token.ts, management/setup-routes.ts, management/discovery.ts, management/service.ts)",
  'src/connections/query-key.ts': 'a request whose key goes in its query (config/egress.ts, config/mcp-test.ts, config/profile-mcp.ts)',
  'src/management/pending-key-note.ts': 'the wake for a key saved unused (management/setup-routes.ts, slack/key-form.ts)',
  'src/management/checked-key-write.ts': 'a key written where it was checked (management/connection-credential.ts, management/setup-routes.ts)',
  'src/web-chat/admission.ts': "a web conversation's send, a turn in one, or a task of one resumed after OAuth (web-chat/send.ts, channels/slack.ts, app.ts, cloudflare.ts)",
  'src/web-chat/turn-fence.ts': "a web turn's admission, dispatch or repair (channels/slack-admission.ts, channels/slack-admission-commit.ts, slack/web-conversation-binding.ts, the repair drains)",
  'src/web-chat/access.ts': "the chat rule, decided for a web turn (web-chat/turn-fence.ts)",
  'src/web-chat/store.ts': "a web conversation's first read or write (slack/claim-store.ts, state/tag-state-stores.ts, config/state-backend.ts)",
  'src/agents/engine-route.ts':
    "a Slack turn's plan freeze where native engines are configured, or a native plan's render (slack/run-turn.ts, agents/slack-thread.ts)",
  'src/agents/native-engine-provider.ts':
    "an agent operation where native engines are configured (agents/native-engine-gate.ts)",
  'src/agents/engine-turn.ts': "a native plan's Slack turn (agents/native-engine-provider.ts)",
  'src/sandbox/native/engine-host.ts': "a native plan's Slack turn (agents/engine-turn.ts)",
  'src/agents/slack-harness.ts': "a native plan's Slack turn (agents/engine-turn.ts)",
  'src/agents/slack-harness-stream.ts': "a native plan's model step (agents/native-engine-provider.ts)",
};

/**
 * Source bytes of the repository modules Worker startup loads, comments and
 * types included. A change may add 16 KiB over its merge base
 * (scripts/lib/budget-growth.mjs); this ceiling backstops the total. Once per
 * merge train it may be set to the measured size plus 64 KiB, and it comes
 * down when a change moves modules behind import(). scripts/worker-closure.mjs
 * holds the built artifact to the growth rule alone.
 */
const STARTUP_SOURCE_CEILING_BYTES = 11_007_879 + 64 * 1024;

function isModule(node: string, module: string): boolean {
  return node === module || node.startsWith(module + '/');
}

/** Each repository module Worker startup loads under `root`, with its size in bytes. */
function startupSources(root: string): Map<string, number> {
  const graph = importGraph(root);
  return new Map([...graph.reachable(graph.workerEntries(), false).keys()]
    .filter((node) => node.startsWith('src/'))
    .map((file) => [file, statSync(join(root, file)).size]));
}

const current = startupSources(ROOT);
const measured = new Map<string, Map<string, number>>();
/** Startup sources at `commit`, or in the working tree when it is undefined. */
function startupSourcesAt(commit: string | undefined): Map<string, number> {
  if (commit === undefined) return current;
  if (!measured.has(commit)) {
    const directory = exportCommit(ROOT, commit, ['src', 'package.json']);
    try {
      measured.set(commit, startupSources(directory));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  return measured.get(commit)!;
}

const plan = growthPlan(ROOT);

test('the lazily loaded modules stay out of what the Worker loads at startup', () => {
  const entries = workerEntries();
  assert.ok(entries.includes('src/agents/slack-thread.ts'), "the scan finds the 'use agent' modules");
  const startup = reachable(entries, false);
  const everything = reachable(entries, true);
  for (const [module, firstLoad] of Object.entries(LAZY_MODULES)) {
    // A renamed or removed module would otherwise pass without guarding anything.
    assert.ok([...everything.keys()].some((node) => isModule(node, module)),
      `${module} is still imported somewhere; update LAZY_MODULES`);
    const loaded = [...startup].find(([node]) => isModule(node, module));
    assert.equal(loaded, undefined,
      `${module} loads at Worker startup through ${loaded?.[1].join(' -> ')}. ` +
      `Import it with import() where it is used: ${firstLoad}.`);
  }
});

test('the repository modules Worker startup loads stay under their ceiling', () => {
  const bytes = [...current.values()].reduce((sum, size) => sum + size, 0);
  if (bytes <= STARTUP_SOURCE_CEILING_BYTES) return;
  const grew = plan.base === undefined ? '' : `Modules that grew since the merge base:\n${
    formatGrowth(compareSizes(startupSourcesAt(plan.base), current).rows)}\n`;
  assert.fail(`Worker startup loads ${current.size} repository modules, ${bytes} bytes, over the ` +
    `${STARTUP_SOURCE_CEILING_BYTES}-byte ceiling.\n${grew}Load new code with import() where it is used. ` +
    'Once per merge train, STARTUP_SOURCE_CEILING_BYTES may be set to the measured size plus 64 KiB.');
});

test('a change adds at most its allowance to Worker startup over its merge base', { skip: plan.skip ?? false }, (t) => {
  if (plan.error) assert.fail(plan.error);
  t.diagnostic(`The merge base with ${plan.ref} is ${short(plan.base)}.`);
  for (const change of plan.changes) {
    const { growth, rows } = compareSizes(startupSourcesAt(change.from), startupSourcesAt(change.to));
    t.diagnostic(growthLine(change, growth));
    assert.ok(growth <= change.allowance,
      growthFailure({ what: "Worker startup's repository source", change, ref: plan.ref, growth, rows }));
  }
});

test('the main Worker cannot load the companion grant or provider token swap, even lazily', () => {
  const graph = reachable(workerEntries(), true);
  for (const module of ['engine-worker', 'engine-container', 'engine-grant', 'engine-outbound',
    'engine-policies', 'claude-outbound', 'codex-picture', 'codex-policy']) {
    assert.equal(graph.get('src/sandbox/native/' + module + '.ts'), undefined);
  }
  assert.equal(graph.get('src/config/engine-transport-outbound.ts'), undefined);
});

test('the container daemon cannot load the grant, a vendor policy or the code that opens a credential', () => {
  const graph = reachable(['src/sandbox/native/daemon.ts'], true);
  for (const module of ['engine-policies', 'claude-outbound', 'codex-picture', 'codex-policy', 'engine-grant', 'engine-outbound']) {
    assert.equal(graph.get('src/sandbox/native/' + module + '.ts'), undefined);
  }
  assert.equal(graph.get('src/config/engine-transport-outbound.ts'), undefined);
});

test('transport opening is companion-only and resealing is state-owner-only', () => {
  const state = 'src/config/engine-transport.ts';
  const outbound = 'src/config/engine-transport-outbound.ts';
  const daemon = reachable(['src/sandbox/native/daemon.ts'], true);
  assert.equal(daemon.get(state), undefined);
  assert.equal(daemon.get(outbound), undefined);
  assert.equal(reachable(workerEntries(), true).get(outbound), undefined);
  assert.equal(reachable(['src/sandbox/native/engine-worker.ts'], true).get(state), undefined);
  const primitives = 'src/config/engine-transport-keys.ts';
  assert.deepEqual(directImporters(state), ['src/config/engine-source.ts']);
  assert.deepEqual(directImporters('src/config/engine-source.ts'), ['src/cloudflare.ts']);
  assert.deepEqual(directImporters(outbound), ['src/sandbox/native/claude-outbound.ts', 'src/sandbox/native/codex-picture.ts', 'src/sandbox/native/codex-policy.ts']);
  assert.deepEqual(directImporters(primitives), [state, outbound, 'src/sandbox/native/engine-worker.ts'].sort());
  assert.deepEqual(directImporters('src/sandbox/native/codex-picture.ts'), ['src/sandbox/native/engine-policies.ts']);
  assert.equal(daemon.get(primitives), undefined);
  const verifier = 'src/config/hosted-source-verifier.ts';
  assert.deepEqual(directImporters(verifier), [
    'src/agents/hosted-attempt.ts', state, 'src/sandbox/native/engine-host.ts',
  ]);
  assert.equal(daemon.get(verifier), undefined);
  assert.equal(reachable([verifier], true).get(primitives), undefined);
  for (const entry of ['src/admin/routes.ts', 'src/slack/run-turn.ts', 'src/agents/slack-thread.ts']) {
    assert.equal(reachable([entry], true).get(state), undefined);
  }
});
