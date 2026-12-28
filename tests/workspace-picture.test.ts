import { CODEX_VERSION } from '../src/sandbox/native/engine-spec.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import * as v from 'valibot';
import { slackTurnSubmissionId } from '../src/agents/turn-input.ts';
import { resolveAgentRunPlan } from '../src/agents/run-plan-resolution.ts';
import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { engineAuthorityRequest, type PictureAuthority } from '../src/config/engine-authority.ts';
import { authorizePicture, requestEngineRenewal } from '../src/config/engine-source.ts';
import { issueSource } from '../src/config/engine-transport.ts';
import { verifySource } from '../src/config/engine-transport-keys.ts';
import { configureModelAccessResolver, configureModelRequestRecorder, resetModelAccessForTests } from '../src/config/model-access.ts';
import { routeFor } from '../src/config/model-routing.ts';
import { imageCapabilityForResolution, resolveAgentModelForRole, resolveAgentModelRoleFromStore } from '../src/config/model-policy.ts';
import { bindEngineEnv, configureWorkspaceSubscriptionEnrollment, workspaceSubscriptionEnabled } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import { TurnReads } from '../src/config/turn-read-batch.ts';
import { withTurnReads } from '../src/config/turn-reads.ts';
import { keyCandidate, loadConnection, saveConnection, workspaceScope } from '../src/config/workspace-connection-record.ts';
import { resolveImageProvider } from '../src/images/provider.ts';
import { createImageArtifactTool, type ImageArtifactResult } from '../src/sandbox/image-tool.ts';
import { freezeRuntimePlanForTurn } from '../src/slack/run-turn.ts';
import { buildThreadImageInventory } from '../src/slack/thread-images.ts';
import { codexUserAgent } from '../src/sandbox/native/codex-outbound.ts';
import { pictureAddress, pictureDigest, type PictureCall, type PictureReply, type PictureRequest } from '../src/sandbox/native/picture-contract.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import type { ModelRequestRecord } from '../src/usage/model-requests.ts';
import { seedHostedClaude } from './fixtures/hosted-claude.ts';
import { fixtureKeyring } from './fixtures/engine-binding.ts';
import { EngineMemory } from './fixtures/engine-storage.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';
import { seedSubscription, syntheticAccess, syntheticAccount, workspaceEnv } from './fixtures/workspace-subscription.ts';
import { withEnv } from './helpers/env.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== 'cloudflare:workers') return next(specifier, context);
    const source = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' +
      'export class WorkerEntrypoint extends DurableObject {}';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  },
});
const { NativeEngine } = await import('../src/sandbox/native/engine-worker.ts');
hooks.deregister();

// Stock Linux x64 app-server 0.179.0 on the engine's Debian base, synthetic
// Plus sign-in, loopback TLS Responses stub, default model and engine effort.
// Two namespaced image_gen.imagegen calls. Restore the production origin and
// replace only the synthetic bearer, account, per-turn IDs and start time.
const capture = (name: string) => JSON.parse(readFileSync(new URL('./fixtures/codex/image-' + name + '.json', import.meta.url), 'utf8'));
const generate = capture('generate'), edit = capture('edit');
const pixel = edit.body.images[0].image_url.split(',')[1];
const modelId = 'openai/gpt-image-2.5-flare';
const usage = { input_tokens: 4, output_tokens: 11 };
const generation = { prompt: generate.body.prompt as string, format: { format: 'png' as const }, deadlineMs: 5_000 };
const picture: PictureRequest = { prompt: generation.prompt, background: 'opaque', inputs: [], deadlineMs: 5_000 };
const denied = { v: 1, ok: false, reason: 'denied' };
const missing = { ok: false, reason: 'misconfigured', detail: 'missing_api_key' };
const selections = { version: 1, anthropic: 'implicit', openai: null } as const;

async function fixture(t: TestContext) {
  t.after(fixtureKeyring());
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const stores = buildTagStateStores(db, {}, { gatewayLeaseOwner: 'fixture' });
  const ports = localGatewayAppStores(stores);
  const job = turnJob('picture');
  const { turn, assignment } = job;
  const owner = await createSlackOwner(ports.identity, { teamId: turn.workspaceId, userId: turn.userId });
  turn.actorMembershipId = owner.membership.id;
  const model = 'anthropic/claude-sonnet-4-6';
  const agent = stores.config.createAgent({
    id: 'agent_picture', name: 'Fixture', instructions: 'Draw', enabled: true, model,
    creatorMembershipId: owner.membership.id, lifecycle: 'active', skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  Object.assign(assignment, { agent, agentId: agent.id, model });
  await seedSubscription(db, 'openai');
  const recorded: ModelRequestRecord[] = [];
  const calls: string[] = [];
  const requests: Request[] = [];
  const copies: PictureCall[] = [];
  const answers: PictureReply[] = [];
  const storage = new Map<string, EngineMemory>();
  const counters = { renewals: 0, keys: 0, containers: 0 };
  const maintenance: Promise<void>[] = [];
  configureModelAccessResolver({ async resolve() { counters.keys++; return { apiKey: 'fixture' }; } });
  configureModelRequestRecorder(async record => { recorded.push(record); });
  t.after(resetModelAccessForTests);
  const control = {
    legacy: false, broken: false,
    respond: (): Response | Promise<Response> => Response.json({ created: 1, data: [{ b64_json: pixel }], usage: { ...usage, extra: 'discard' } }),
  };
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    requests.push(request);
    return control.respond();
  });
  const view = () => stores.config.getModelConnection('openai', env);
  const rpc = {
    async configModelConnection() {
      calls.push('selection');
      if (control.broken) throw new Error('unavailable');
      return { ok: true, value: await view() };
    },
    async pictureAuthority(request: PictureAuthority) {
      calls.push('issue');
      return { ok: true, value: await authorizePicture(stores, env, request) };
    },
    async engineRenew(id: string) {
      calls.push('renew');
      return { ok: true, value: requestEngineRenewal(stores, env, id, {
        waitUntil: task => maintenance.push(task),
        async fetch() { counters.renewals++; return new Response(null, { status: 503 }); },
      }) };
    },
  };
  function worker(name: string) {
    if (!storage.has(name)) storage.set(name, new EngineMemory());
    return new NativeEngine({
      id: { name, toString: () => name }, storage: storage.get(name),
      get container() { counters.containers++; throw new Error('Unexpected container'); },
    } as never, env as never);
  }
  const env: PlatformEnv = {
    ...workspaceEnv, CHICKPEA_TENANCY: 'standalone',
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'codex' }]), CHICKPEA_ENGINE_UNTIL: String(Date.now() + 600_000),
    TAG_STATE: { getByName: () => rpc },
    ENGINE: {
      idFromName: (name: string) => name,
      get: (name: string) => control.legacy ? {} : {
        async picture(call: PictureCall) {
          copies.push(call);
          const answer = await worker(name).picture(call);
          answers.push(answer);
          return answer;
        },
      },
    },
  };
  const role = await withCloudflareUserAgent(() => resolveAgentModelForRole({
    role: 'image', agent, workspaceRole: { modelId }, env, settings: ports.settings,
  }));
  // A key appearing after admission must never win over subscription selection.
  env.OPENAI_API_KEY = 'fixture';
  const imageCapability = imageCapabilityForResolution(role);
  assert.deepEqual(imageCapability, { role: 'image', filled: true, acceptsImageInput: true, maxOutputsPerCall: 1, supportsOutputControls: false });
  const plan = compileRuntimePlanV2({ turn, assignment, instructions: agent.instructions, memoryEpoch: 1,
    imageCapability, toolSelections: selections });
  const planWithIncarnation = (incarnation: string) => compileRuntimePlanV2({
    turn, assignment: { ...assignment, modelRoute: { ...routeFor('anthropic', 'workspace-key')!, incarnation } },
    instructions: agent.instructions, memoryEpoch: 1, imageCapability, toolSelections: selections,
  });
  stores.turnJobs.enqueue(job);
  const { instanceId } = stores.turnJobs.freezeRuntimePlan(job.id, plan);
  stores.turnJobs.prepareFlueDispatch(job.id, 'Fixture', { generation: job.id });
  const subject = engineAuthorityRequest({ instanceId, submissionId: await slackTurnSubmissionId(instanceId, job.id), turnJobId: job.id }, plan, turn.actorMembershipId);
  const store = { db, env, settings: stores.settings, identity: stores.identity };
  const selected = await view();
  const issue = async (request = picture) => {
    const source = await authorizePicture(stores, env, { v: 1, subject, selectionRevision: selected.revision!, requestDigest: pictureDigest(request) });
    assert.ok(source);
    const call: PictureCall = { v: 1, source, request };
    return { call, peer: worker(pictureAddress(source)) };
  };
  function switchToKey() {
    const current = loadConnection(store, workspaceScope(store, 'openai'));
    const key = keyCandidate(store, current);
    assert.ok(key);
    saveConnection(store, { ...current, method: 'api_key', key, revision: crypto.randomUUID() });
  }
  const resolve = (target = env, frozen = true) => withCloudflareUserAgent(() => resolveImageProvider(modelId, target, ports.settings, {
    pictureSubject: () => subject, ...(frozen && { toolSelections: selections }),
  }));
  const client = async () => {
    const result = await resolve();
    assert.ok(result.ok);
    return result.client;
  };
  return { calls, control, counters, requests, copies, answers, worker, storage, recorded, view, selected, store, stores, subject, plan, planWithIncarnation, rpc,
    ports, turn, assignment,
    env, issue, resolve, client, maintenance, switchToKey };
}

function pictureTool(f: Awaited<ReturnType<typeof fixture>>, capability: typeof f.plan.imageCapability) {
  const staged: Uint8Array[] = [];
  const tool = createImageArtifactTool({
    ...capability, acceptsImageInput: true,
    inventory: buildThreadImageInventory({ threadRecords: [], conversationKey: 'picture' }),
    reserveImageCall: () => ({ ok: true, remaining: 1 }),
    async resolveTransport() { return { maxBytes: 8 * 1024 * 1024 }; },
    async resolveClient() { return { ok: true, client: await f.client() }; },
    async createImageReader() { return assert.fail('unexpected reference'); },
    async stageArtifact({ bytes }) {
      assert.ok(bytes instanceof Uint8Array);
      staged.push(bytes);
      return { attached: true, byteLength: bytes.length };
    },
  });
  async function run(input: object) {
    const result = await (tool.run as (args: unknown) => Promise<{ output: ImageArtifactResult }>)({
      data: v.parse(tool.input, input), toolCallId: 'picture',
      step: { do: (_name: string, fn: () => unknown) => fn() },
    });
    return result.output;
  }
  return { tool, staged, run };
}

test('a subscription selected alongside a key mounts one output without size, quality or background', async t => {
  const f = await fixture(t);
  const { workspaceId } = f.turn;
  await f.ports.config.putWorkspaceModelRole({ workspaceId, role: 'image', modelId });
  await withEnv({ OPENAI_API_KEY: 'fixture' }, () => withCloudflareUserAgent(async () => {
    const parts = await resolveAgentRunPlan({
      assignment: f.assignment, workspaceId, model: f.plan.model, resolvedModel: { runtimeModel: f.plan.model },
      env: f.env, settings: f.ports.settings, roles: f.ports.config, toolSelections: selections,
    });
    assert.deepEqual(parts.imageCapability, f.plan.imageCapability);
    const { tool } = pictureTool(f, parts.imageCapability);
    for (const name of ['size', 'quality', 'background']) assert.equal(Object.hasOwn(tool.input.entries, name), false);
    assert.equal(v.safeParse(tool.input, { prompt: generation.prompt, count: 2 }).success, false);
    // Without a prefetched batch the tool selection freezes after the role resolves.
    const { decision } = await freezeRuntimePlanForTurn({
      turn: f.turn, assignment: f.assignment, configStore: f.ports.config, settingsStore: f.ports.settings,
      platformEnv: f.env, memoryEpoch: Promise.resolve(1),
      resolveRunPlan: input => resolveAgentRunPlan({ ...input, resolvedModel: { runtimeModel: f.plan.model } }),
    });
    assert.equal(decision.runtimePlan.toolSelections?.openai, null);
    assert.deepEqual(decision.runtimePlan.imageCapability, f.plan.imageCapability);
  }));
});

test('a batched tool choice and a native OpenAI reply both reuse the selection already read', async t => {
  const f = await fixture(t);
  await f.ports.config.putWorkspaceModelRole({ workspaceId: f.turn.workspaceId, role: 'image', modelId });
  const reads = t.mock.method(f.stores.config, 'getModelConnection');
  const freeze = (model: string) => freezeRuntimePlanForTurn({
    turn: f.turn, assignment: { ...f.assignment, model, agent: { ...f.assignment.agent, model } },
    configStore: f.ports.config, settingsStore: f.ports.settings, platformEnv: f.env, memoryEpoch: Promise.resolve(1),
    resolveRunPlan: input => resolveAgentRunPlan({ ...input, resolvedModel: input.resolvedModel ?? { runtimeModel: model } }),
  });
  await withEnv({ OPENAI_API_KEY: 'fixture' }, () => withCloudflareUserAgent(async () => {
    const batch = new TurnReads(Promise.resolve(undefined));
    t.mock.method(batch, 'hasModelSelections', async () => true);
    const ordinary = await withTurnReads(batch, () => freeze(f.plan.model));
    assert.equal(ordinary.decision.runtimePlan.toolSelections?.openai, null);
    assert.deepEqual(ordinary.decision.runtimePlan.imageCapability, f.plan.imageCapability);
    assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]), ['anthropic', 'anthropic', 'openai']);
    reads.mock.resetCalls();
    const native = await freeze('openai/gpt-6.1-terra');
    assert.equal(native.decision.runtimePlan.toolSelections, undefined);
    assert.deepEqual(native.decision.runtimePlan.imageCapability, f.plan.imageCapability);
    assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]), ['openai']);
  }));
});

test('a stale size on a subscription generation with a key present delivers the applied dimensions', async t => {
  const f = await fixture(t);
  const role = await withEnv({ OPENAI_API_KEY: 'fixture' }, () => withCloudflareUserAgent(() => resolveAgentModelForRole({
    role: 'image', agent: { id: f.plan.agentId, kind: 'user' }, workspaceRole: { modelId }, env: f.env, settings: f.ports.settings,
  })));
  const { tool, run, staged } = pictureTool(f, imageCapabilityForResolution(role));
  assert.ok(Object.hasOwn(tool.input.entries, 'size'));
  const result = await run({ prompt: generation.prompt, size: '1024x1024', quality: 'high' });
  assert.equal(f.answers[0]?.ok, true);
  assert.deepEqual(await f.requests[0]!.json(), generate.body);
  assert.equal(f.counters.keys, 0);
  assert.ok(result.attached, JSON.stringify(result));
  assert.equal(result.appliedSize, '1x1');
  assert.equal(result.requestedQuality, 'auto');
  assert.equal(Buffer.from(staged[0]!).toString('base64'), pixel);
});

test('a subscription background mismatch after correction refuses once and logs only output facts', async t => {
  const f = await fixture(t);
  const { run, staged } = pictureTool(f, undefined);
  const warnings = t.mock.method(console, 'warn', () => {});
  const result = await run({ prompt: 'Private fixture prompt', size: '1024x1024', background: 'transparent' });
  assert.deepEqual(f.copies.map(call => call.request.background), ['transparent', 'transparent']);
  assert.equal(f.copies[1]!.request.inputs.length, 1);
  assert.ok(!result.attached && result.reason === 'unavailable');
  assert.equal(result.detail, 'output_requirements_not_met');
  assert.equal(staged.length, 0);
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments), [[{
    event: 'chickpea.image.output_requirements_not_met', requirement: 'background', path: 'subscription',
    requestedSize: '1024x1024', appliedSize: '1x1', requestedBackground: 'transparent', transparent: false,
  }]]);
});

test('a different reply provider generates and edits exactly like stock Codex with one customer usage row per send', async t => {
  const f = await fixture(t);
  const client = await f.client();
  const results = [await client.generate(generation), await client.edit({
    ...generation, prompt: edit.body.prompt, format: { format: 'png', background: 'transparent' },
    inputs: [{ mimeType: 'image/png', bytes: Buffer.from(pixel, 'base64') }],
  })];
  for (const result of results) {
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(Buffer.from(result.images[0]!).toString('base64'), pixel);
    assert.deepEqual(result.usage, usage);
  }
  assert.equal(f.requests.length, 2);
  for (const [index, request] of f.requests.entries()) {
    assert.equal(request.redirect, 'manual');
    const headers = Object.fromEntries(request.headers);
    const source = f.copies[index]!.source;
    assert.equal(headers.authorization, 'Bearer ' + syntheticAccess(source.expiresAt));
    assert.equal(headers['chatgpt-account-id'], syntheticAccount);
    assert.equal(headers['x-codex-image-turn-id'], source.permit);
    const m = JSON.parse(headers['x-codex-turn-metadata']!);
    assert.equal(m.turn_id, source.permit);
    assert.equal(m.thread_id, m.session_id);
    assert.equal(m.turn_started_at_unix_ms, source.authorizedAt);
    headers.authorization = 'Bearer <token>';
    headers['chatgpt-account-id'] = '<account>';
    headers['x-codex-image-turn-id'] = '<turn>';
    headers['x-codex-turn-metadata'] = JSON.stringify({ ...m, session_id: '<session>', thread_id: '<session>',
      turn_id: '<turn>', turn_started_at_unix_ms: '<time>' });
    assert.match(headers['user-agent']!, codexUserAgent);
    const expected = structuredClone([generate, edit][index]);
    // Preserve the capture, substituting only the current client version.
    const recorded = expected.headers.version;
    for (const name of ['version', 'user-agent', 'x-codex-turn-metadata']) {
      expected.headers[name] = expected.headers[name].replace(recorded, CODEX_VERSION);
    }
    // Workers owns content negotiation, authority and framing on the wire.
    for (const name of ['accept-encoding', 'host', 'content-length']) {
      assert.equal(request.headers.has(name), false);
      delete expected.headers[name];
    }
    // Header JSON order can differ from Rust serialization.
    assert.deepEqual(JSON.parse(headers['x-codex-turn-metadata']!), JSON.parse(expected.headers['x-codex-turn-metadata']));
    delete headers['x-codex-turn-metadata'];
    delete expected.headers['x-codex-turn-metadata'];
    assert.deepEqual({ method: request.method, url: request.url, headers, body: await request.json() }, expected);
    assert.equal(f.storage.get(pictureAddress(source))?.synced, true);
    assert.equal(JSON.stringify(source).includes(syntheticAccess(source.expiresAt)), false);
  }
  assert.deepEqual(f.counters, { keys: 0, containers: 0, renewals: 0 });
  assert.equal(f.recorded.length, 2);
  assert.equal(new Set(f.recorded.map(r => r.requestId)).size, 2);
  for (const row of f.recorded) {
    assert.deepEqual([row.purpose, row.provider, row.model, row.fundingSource, row.inputTokens, row.outputTokens.total,
      row.providerCostUsdMicros, 'credentialRefId' in row], ['image', 'openai', 'gpt-image-2', 'customer', 4, 11, null, false]);
  }
});

test('one permit survives neither concurrent replay nor a restart, and never authorizes a different request', async t => {
  const f = await fixture(t);
  const { call, peer } = await f.issue();
  const wrong = f.worker(pictureAddress({ ...call.source, installationId: 'other' }));
  assert.deepEqual(await wrong.picture(call), denied);
  assert.deepEqual(await peer.picture({ ...call, source: { ...call.source, proof: '0'.repeat(64) } }), denied);
  assert.deepEqual(await peer.picture({ ...call, request: { ...picture, prompt: 'Changed' } }), denied);
  assert.equal(f.requests.length, 0);
  const outcomes = await Promise.all([peer.picture(call), peer.picture(call)]);
  assert.equal(outcomes.filter(r => r.ok).length, 1);
  assert.deepEqual(await f.worker(pictureAddress(call.source)).picture(call), denied);
  assert.equal(f.requests.length, 1);
});

test('the two transport purposes reject substitution in both directions', async t => {
  const f = await fixture(t);
  const { call, peer } = await f.issue();
  const model = await issueSource(f.store, f.selected);
  assert.equal(verifySource(f.env, model), true);
  assert.equal(verifySource(f.env, call.source), false);
  assert.deepEqual(await peer.picture({ ...call, source: model } as never), denied);
  const { requestDigest, permit, ...rest } = call.source;
  assert.equal(verifySource(f.env, { ...rest, source: model.source }), false);
  assert.deepEqual(await peer.picture({ ...call, source: { ...model, source: call.source.source, permit, requestDigest } } as never), denied);
  assert.equal(f.requests.length, 0);
});

test('closed picture wire rejects malformed, oversized, external, extra and sixth inputs before spend', async t => {
  const f = await fixture(t);
  const { call, peer } = await f.issue();
  const ref = { mimeType: 'image/png' as const, bytes: Buffer.from(pixel, 'base64') };
  for (const change of [
    { prompt: ' ' }, { prompt: 'x'.repeat(32_001) }, { count: 2 }, { model: 'other' }, { headers: {} }, { url: 'https://example.invalid' },
    { inputs: [{ image_url: 'https://example.invalid' }] }, { inputs: [{ file_id: 'other' }] }, { inputs: Array(6).fill(ref) },
    { inputs: [{ ...ref, extra: true }] }, { inputs: [{ ...ref, bytes: new Uint8Array(8 * 1024 * 1024 + 1) }] },
  ]) {
    const request = { ...picture, ...change } as PictureRequest;
    const issued = await f.issue('inputs' in change && !('bytes' in change.inputs[0]!) ? picture : request);
    assert.deepEqual(await issued.peer.picture({ ...issued.call, request }), denied);
  }
  for (const invalid of [null, { ...call, v: 2 }, { ...call, extra: 1 }, { ...call, request: null }]) {
    assert.deepEqual(await peer.picture(invalid as never), denied);
  }
  assert.equal(f.requests.length, 0);
  const five = await f.issue({ ...picture, inputs: Array(5).fill(ref) });
  assert.ok((await five.peer.picture(five.call)).ok);
});

test('a 401 ends the picture, requests paced renewal and leaves the connection active', async t => {
  const f = await fixture(t);
  f.control.respond = () => new Response(null, { status: 401 });
  const client = await f.client();
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await client.generate(generation), missing);
    await Promise.all(f.maintenance);
  }
  assert.equal(f.counters.renewals, 1);
  assert.equal(f.requests.length, 2);
  assert.equal(f.recorded.length, 2);
  assert.equal((await f.view()).usable, true);
});

test('vendor failures retain the key path categories without disclosing vendor text', async t => {
  const f = await fixture(t);
  const client = await f.client();
  const vendor = (status: number, code = 'private_code', message = 'private_message') =>
    Response.json({ error: { code, message } }, { status });
  const cases = [
    [Response.redirect('https://example.invalid'), 'unreachable', 'redirect_rejected'],
    [vendor(403), 'misconfigured', 'missing_api_key'],
    [vendor(429), 'unreachable', 'rate_limited'],
    [vendor(400, 'moderation_blocked'), 'rejected', 'moderation_blocked'],
    [vendor(400), 'invalid-request', 'http_400'],
    [vendor(400, 'moderation_blocked', 'x'.repeat(16 * 1024)), 'invalid-request', 'http_400'],
    [vendor(503), 'unreachable', 'http_503'],
    [new Response('bad'), 'unreachable', 'invalid_response'],
    [Response.json({ data: [{ b64_json: 'YWJj' }] }), 'unreachable', 'invalid_response'],
    [new Response(null, { headers: { 'content-length': String(16 * 1024 * 1024 + 1) } }), 'unreachable', 'response_too_large'],
    [new Response(new ReadableStream({ start(controller) {
      const chunk = new Uint8Array(1024 * 1024);
      for (let i = 0; i < 17; i++) controller.enqueue(chunk);
    } })), 'unreachable', 'response_too_large'],
  ] as const;
  for (const [response, reason, detail] of cases) {
    f.control.respond = () => response;
    const result = await client.generate(generation);
    assert.ok(!result.ok);
    assert.deepEqual([result.reason, result.detail], [reason, detail]);
  }
  assert.equal(f.requests.length, cases.length);
  assert.equal(f.recorded.length, cases.length);
  assert.doesNotMatch(JSON.stringify([f.answers, f.recorded]), /private_code|private_message/);
  assert.equal(f.counters.renewals, 0);
});

test('Stop releases a pending picture without delivering its eventual answer', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const recorded = Promise.withResolvers<void>();
  configureModelRequestRecorder(async () => recorded.resolve());
  f.control.respond = () => { started.resolve(); return pending.promise; };
  const client = await f.client();
  const attempt = client.generate({ ...generation, signal: controller.signal });
  await started.promise;
  controller.abort();
  assert.deepEqual(await attempt, { ok: false, reason: 'timeout', detail: 'aborted', billed: 'unknown' });
  assert.equal(f.answers.length, 0);
  pending.resolve(Response.json({ data: [{ b64_json: pixel }] }));
  await recorded.promise;
  assert.equal(f.answers[0]?.ok, true);
  assert.equal(f.requests.length, 1);
});

test('failed usage writes preserve pictures and paced renewal, even if renewal itself fails', async t => {
  const f = await fixture(t);
  const client = await f.client();
  let writes = 0;
  configureModelRequestRecorder(async () => { writes++; throw new Error('unavailable'); });
  assert.ok((await client.generate(generation)).ok);
  f.control.respond = () => new Response(null, { status: 401 });
  assert.deepEqual(await client.generate(generation), missing);
  await Promise.all(f.maintenance);
  assert.equal(f.counters.renewals, 1);
  const failed = t.mock.method(f.rpc, 'engineRenew', async () => { throw new Error('unavailable'); });
  assert.deepEqual(await client.generate(generation), missing);
  assert.equal(failed.mock.callCount(), 1);
  assert.equal(writes, 3);
  assert.equal(f.requests.length, 3);
});

test('a subscription switch between pictures fences the old client and cannot fall back to a key', async t => {
  const f = await fixture(t);
  const client = await f.client();
  assert.ok((await client.generate(generation)).ok);
  f.switchToKey();
  assert.deepEqual(await client.generate(generation), missing);
  assert.deepEqual(await f.resolve(), missing);
  assert.equal(f.requests.length, 1);
  assert.equal(f.counters.keys, 0);
  await withEnv({ OPENAI_API_KEY: 'fixture' }, async () => {
    const fresh = await f.resolve(f.env, false);
    assert.ok(fresh.ok);
    assert.ok((await withCloudflareUserAgent(() => fresh.client.generate(generation))).ok);
    assert.equal(f.counters.keys, 1);
    assert.equal(f.copies.length, 1);
  });
});

test('hosted picture resolution and authority stay shut with an enrolled, usable subscription', async t => {
  const f = await fixture(t);
  const env = scopeInstallationEnv({ ...f.env, CHICKPEA_TENANCY: 'installation' },
    { installationId: f.selected.installationId });
  configureWorkspaceSubscriptionEnrollment(async () => true);
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  assert.ok(await workspaceSubscriptionEnabled(env, 'openai'));
  const { usablePictureSubscription } = await import('../src/images/provider.ts');
  await withCloudflareUserAgent(async () => {
    assert.ok(await usablePictureSubscription(f.selected, f.env));
    assert.equal(await usablePictureSubscription(f.selected, env), false);
  });
  const request = { v: 1 as const, subject: f.subject,
    selectionRevision: f.selected.revision!, requestDigest: pictureDigest(picture) };
  const source = await authorizePicture(f.stores, f.env, request);
  assert.ok(source);
  bindEngineEnv(f.store.db, env);
  const { current } = await seedHostedClaude({ ...f.store, env });
  const { renewWorkspaceSubscription } = await import('../src/config/workspace-renewal.ts');
  assert.equal(await renewWorkspaceSubscription({ ...f.store, env }, f.selected, fetch, 'forced'), 'stale');
  assert.ok(await workspaceSubscriptionEnabled(env, 'anthropic'));
  assert.equal(await usablePictureSubscription(current, env), false);
  assert.equal(await authorizePicture(f.stores, env, request), null);
  const { sendPicture } = await import('../src/sandbox/native/codex-picture.ts');
  const storage = new EngineMemory();
  const read = t.mock.method(storage, 'get');
  assert.deepEqual(await sendPicture({ CHICKPEA_TENANCY: 'installation',
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'codex' }]), CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    ...workspaceEnv }, storage, () => true, { v: 1, source, request: picture }), denied);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(await f.resolve(env), missing);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.copies, []);
});

test('no companion, older peer, shared tenancy, failed read and unavailable selection all fail closed', async t => {
  const f = await fixture(t);
  assert.deepEqual(await resolveImageProvider(modelId, f.env, undefined, { toolSelections: selections }), missing);
  assert.deepEqual(await f.resolve({ ...f.env, ENGINE: undefined }), missing);
  assert.deepEqual(await f.resolve(scopeInstallationEnv({ ...f.env, CHICKPEA_TENANCY: 'installation' },
    { installationId: 'inst_' + '1'.repeat(32) })), missing);
  f.control.legacy = true;
  assert.deepEqual(await (await f.client()).generate(generation), missing);
  f.control.broken = true;
  assert.deepEqual(await f.resolve(), missing);
  f.control.broken = false;
  f.stores.settings.setSetting('provider.openai.connection', '{}');
  assert.deepEqual(await f.resolve(), missing);
  assert.equal(f.requests.length + f.counters.keys + f.recorded.length, 0);
});

test('a mismatched Agent or ended run cannot get a picture source', async t => {
  const f = await fixture(t);
  const request = { v: 1 as const, subject: f.subject, requestDigest: pictureDigest(picture), selectionRevision: f.selected.revision! };
  assert.equal(await authorizePicture(f.stores, f.env, { ...request, subject: { ...f.subject, agentId: 'other' } }), null);
  assert.equal(await authorizePicture(f.stores, f.env, { ...request, subject: { ...f.subject, submissionId: 'other' } }), null);
  const view = f.stores.turnJobs.runnerView(f.subject.turnJobId);
  const stopped = t.mock.method(f.stores.turnJobs, 'runnerView', () => ({ ...view, job: { ...view.job, stop: { role: 'stopped' } } }));
  assert.equal(await authorizePicture(f.stores, f.env, request), null);
  stopped.mock.restore();
  f.stores.turnJobs.markDelivered(f.subject.turnJobId);
  assert.equal(await authorizePicture(f.stores, f.env, request), null);
});

test('a live key selection cannot issue a picture permit, and a switch fences that key before another send', async t => {
  const f = await fixture(t);
  f.switchToKey();
  await withEnv({ OPENAI_API_KEY: 'fixture' }, async () => {
    const key = await f.resolve(f.env, false);
    assert.ok(key.ok);
    const run = () => withCloudflareUserAgent(() => key.client.generate(generation));
    assert.ok((await run()).ok);
    assert.equal(f.copies.length, 0);
    assert.equal(await authorizePicture(f.stores, f.env, { v: 1, subject: f.subject,
      requestDigest: pictureDigest(picture), selectionRevision: (await f.view()).revision! }), null);
    const current = loadConnection(f.store, workspaceScope(f.store, 'openai'));
    delete current.key;
    saveConnection(f.store, { ...current, method: 'subscription', revision: crypto.randomUUID() });
    assert.equal((await run()).ok, false);
    assert.equal(f.counters.keys, 1);
    assert.ok((await (await f.client()).generate(generation)).ok);
    assert.equal(f.copies.length, 1);
    assert.equal(f.requests.length, 2);
  });
});

test('a standalone frozen key still sends with zero state calls even with the companion installed', async t => {
  const f = await fixture(t);
  f.switchToKey();
  f.calls.length = 0;
  await withEnv({ OPENAI_API_KEY: 'fixture' }, () => withCloudflareUserAgent(async () => {
    const key = await resolveImageProvider(modelId, f.env, undefined, {
      toolSelections: { ...selections, openai: 'implicit' }, pictureSubject: () => f.subject,
    });
    assert.ok(key.ok);
    assert.ok((await key.client.generate(generation)).ok);
    assert.deepEqual(f.calls, []);
    assert.equal(f.counters.keys, 1);
    assert.equal(f.copies.length, 0);
  }));
});

test('a picture permit expires at 30 seconds even after the spend marker is collected', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t);
  const { call, peer } = await f.issue();
  const other = await f.issue();
  const storage = f.storage.get(pictureAddress(call.source))!;
  t.mock.timers.tick(29_999);
  assert.ok((await peer.picture(call)).ok);
  await storage.fire(() => peer.alarm());
  assert.equal(storage.alarm, call.source.authorizedAt + 30_000);
  t.mock.timers.tick(1);
  const wake = new NativeEngine({ id: { toString: () => 'unnamed' }, storage } as never, f.env as never);
  await storage.fire(() => wake.alarm());
  assert.equal(storage.value, undefined);
  assert.deepEqual(await peer.picture(call), denied);
  assert.deepEqual(await other.peer.picture(other.call), denied);
  assert.equal(f.requests.length, 1);
});

test('a deployment deadline denies even a new permit and bounds a permitted fetch', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t);
  const { call, peer } = await f.issue();
  f.env.CHICKPEA_ENGINE_UNTIL = String(Date.now() - 1);
  assert.deepEqual(await peer.picture(call), denied);
  assert.equal(f.storage.get(pictureAddress(call.source))!.transactions, 0);
  assert.equal(f.requests.length, 0);
  f.env.CHICKPEA_ENGINE_UNTIL = String(Date.now() + 1234);
  const timeout = t.mock.method(AbortSignal, 'timeout');
  assert.ok((await peer.picture(call)).ok);
  assert.deepEqual(timeout.mock.calls[0]!.arguments, [1234]);
});

test('the state owner refuses hosted, frozen-key and unfilled image plans before issuing', async t => {
  const f = await fixture(t);
  const view = f.stores.turnJobs.runnerView(f.subject.turnJobId);
  t.mock.method(f.stores.turnJobs, 'runnerView', () => view);
  const check = () => authorizePicture(f.stores, f.env, { v: 1, subject: f.subject,
    selectionRevision: f.selected.revision!, requestDigest: pictureDigest(picture) });
  assert.ok(await check());
  for (const patch of [
    { installation: { installationId: 'inst_' + '1'.repeat(32) } },
    { toolSelections: { ...selections, openai: 'implicit' } },
    { imageCapability: { role: 'image', filled: false, acceptsImageInput: false } },
  ]) {
    view.job!.runtimePlan = Object.assign({}, f.plan, patch);
    assert.equal(await check(), null);
  }
});

test('practice has no scheduled dispatch and cannot borrow a staged Slack submission', async t => {
  const f = await fixture(t);
  const request = { v: 1 as const, selectionRevision: f.selected.revision!, requestDigest: pictureDigest(picture) };
  const { instanceId, submissionId } = f.subject;
  assert.equal(await authorizePicture(f.stores, f.env, { ...request, subject: { kind: 'schedule', instanceId, submissionId } }), null);
  const view = f.stores.turnJobs.runnerView(f.subject.turnJobId);
  t.mock.method(f.stores.turnJobs, 'runnerView', () => view);
  Object.assign(view.job!.runtimePlan!.conversation, { surface: 'test' });
  assert.equal(await authorizePicture(f.stores, f.env, { ...request, subject: f.subject }), null);
});

test('a scheduled picture requires the running attempt, receipt, deadline and live principal', async t => {
  const f = await fixture(t);
  const { routines, identity } = f.stores;
  const { instanceId, submissionId, actorMembershipId, agentId } = f.subject;
  const subject = { kind: 'schedule' as const, instanceId, submissionId };
  const attemptId = 'attempt';
  const envelope = { schemaVersion: 2, attemptId, instanceId, message: { attributes: { occurrenceId: 'occurrence' } },
    initialData: { runtimePlan: f.plan, requestedModel: f.plan.model } };
  const running = { status: 'running', flueAgentEnvelope: envelope, deadlineAt: Date.now() + 60_000,
    resolvedRunsAsMembershipId: actorMembershipId, resolvedAgentId: agentId };
  const attached = { attemptId, status: 'attached', flueAgentReceipt: { submissionId } };
  let run: object = running, admission: object = attached;
  t.mock.method(routines, 'findRunningAgentDispatch', () => envelope);
  t.mock.method(routines, 'getRun', () => run);
  t.mock.method(routines, 'listAdmissions', () => [admission]);
  const check = () => authorizePicture(f.stores, f.env, { v: 1, subject,
    selectionRevision: f.selected.revision!, requestDigest: pictureDigest(picture) });
  assert.ok(await check());
  for (const patch of [
    { status: 'failed' }, { flueAgentEnvelope: { attemptId: 'other' } }, { flueAgentSettlement: {} },
    { deadlineAt: Date.now() }, { resolvedRunsAsMembershipId: 'other' }, { resolvedAgentId: 'other' },
  ]) {
    run = { ...running, ...patch };
    assert.equal(await check(), null, JSON.stringify(patch));
  }
  run = running;
  for (const patch of [{ attemptId: 'other' }, { status: 'attempting' }, { flueAgentReceipt: { submissionId: 'other' } }]) {
    admission = { ...attached, ...patch };
    assert.equal(await check(), null, JSON.stringify(patch));
  }
  admission = attached;
  envelope.initialData.runtimePlan = f.planWithIncarnation('other');
  assert.equal(await check(), null);
  envelope.initialData.runtimePlan = f.planWithIncarnation(f.stores.config.getAgent(agentId).credentialIncarnation!);
  assert.ok(await check());
  t.mock.method(identity, 'resolveSlackIdentity', () => undefined);
  assert.equal(await check(), null);
});

test('a source sealed under another transport key cannot spend at the right address', async t => {
  const f = await fixture(t);
  const other = { ...f.env, CHICKPEA_ENGINE_TRANSPORT_KEY: Buffer.alloc(32, 8).toString('base64url') };
  const source = await authorizePicture(f.stores, other, { v: 1, subject: f.subject,
    selectionRevision: f.selected.revision!, requestDigest: pictureDigest(picture) });
  assert.ok(source);
  const address = pictureAddress(source);
  assert.deepEqual(await f.worker(address).picture({ v: 1, source, request: picture }), denied);
  assert.equal(f.storage.get(address)!.transactions, 0);
  assert.equal(f.requests.length, 0);
});

test('an older state owner without picture authority fails closed before contacting the companion', async t => {
  const f = await fixture(t);
  Reflect.deleteProperty(f.rpc, 'pictureAuthority');
  assert.deepEqual(await (await f.client()).generate(generation), missing);
  assert.equal(f.copies.length + f.requests.length + f.recorded.length + f.counters.keys, 0);
});
test('the subscription picker offers only the model the picture request actually sends', async t => {
  const f = await fixture(t);
  const { availableRoleModels, modelRoleChoiceError } = await import('../src/config/model-choices.ts');
  await withCloudflareUserAgent(async () => {
    const choices = () => availableRoleModels('image', f.ports.settings, f.env);
    const id = 'openai/gpt-image-2';
    assert.deepEqual(await choices(), [{ id, name: 'GPT Image 2', providerId: 'openai',
      authMethod: 'subscription', acceptsImageInput: true, maxOutputs: 1, supportsOutputControls: false }]);
    const choose = (modelId: string) => modelRoleChoiceError({
      role: 'image', modelId, settingsStore: f.ports.settings, platformEnv: f.env,
    });
    assert.equal(await choose(id), undefined);
    assert.ok(await choose(modelId));
    const role = await resolveAgentModelForRole({ role: 'image', agent: { id: 'fixture', kind: 'user' },
      agentRole: { modelId: id }, env: f.env, settings: f.ports.settings, frozenImageKey: null });
    assert.deepEqual(imageCapabilityForResolution(role), f.plan.imageCapability);
    const resolve = () => resolveImageProvider(id, f.env, f.ports.settings, {
      pictureSubject: () => f.subject, toolSelections: selections,
    });
    const result = await resolve();
    assert.ok(result.ok);
    const made = await result.client.generate(generation);
    assert.ok(made.ok);
    assert.equal(made.appliedModel, id);
    assert.equal(f.counters.keys, 0);
    f.switchToKey();
    assert.equal((await resolve()).ok, false);
    assert.ok(await choose(id));
    await withEnv({ OPENAI_API_KEY: 'fixture' }, async () => assert.equal((await choices()).length, 4));
  });
});

test('GPT Image 2 never spends a frozen or live key and a subscription hides key profiles', async t => {
  const f = await fixture(t);
  const { findImageModel, WORKSPACE_PICTURE_ID: id } = await import('../src/model-catalog/image-profiles.ts');
  const { imageModelProfileReady } = await import('../src/images/provider.ts');
  await withEnv({ OPENAI_API_KEY: 'fixture' }, () => withCloudflareUserAgent(async () => {
    const ready = (model: string, env: PlatformEnv) => imageModelProfileReady(findImageModel(model)!, env, f.ports.settings);
    assert.equal(await ready(modelId, f.env), false);
    assert.equal(await ready(id, f.env), true);
    f.switchToKey();
    assert.equal(await ready(modelId, f.env), true);
    assert.equal(await ready(id, f.env), false);
    assert.equal(await ready(id, { OPENAI_API_KEY: 'fixture' }), false);
    for (const options of [{ toolSelections: { ...selections, openai: 'implicit' as const } }, {}]) {
      assert.deepEqual(await resolveImageProvider(id, f.env, f.ports.settings, options), missing);
    }
    for (const pin of [id, 'openai/chatgpt-image']) {
      assert.deepEqual(await resolveAgentModelForRole({ role: 'image', agent: { id: 'fixture', kind: 'user' },
        agentRole: { modelId: pin }, env: f.env, hasProviderCredential: async () => true }),
      { unset: true, reason: 'credential_missing' });
    }
    assert.equal(f.counters.keys, 0);
    assert.equal(f.requests.length, 0);
  }));
});

test('saved OpenAI picture choices keep their names outside the subscription picker', async t => {
  const f = await fixture(t);
  const { createAdminRoutes } = await import('../src/admin/routes.ts');
  const { testAdminAuthority, testAdminHeaders } = await import('./helpers/admin-auth.ts');
  const app = createAdminRoutes({ store: f.ports.config, settings: f.ports.settings, ...testAdminAuthority('fixture') });
  await withCloudflareUserAgent(async () => {
    const read = async () => {
      const response = await app.request('/admin/api/image-models', { headers: testAdminHeaders('fixture') }, f.env);
      assert.equal(response.status, 200);
      return await response.json() as { models: { id: string }[]; keyModelNames?: Record<string, string> };
    };
    const catalog = await read();
    assert.deepEqual(catalog.models.map(m => m.id), ['openai/gpt-image-2']);
    assert.deepEqual(catalog.keyModelNames, {
      'openai/gpt-image-2.5-flare': 'GPT Image 2.5 Flare', 'openai/gpt-image-2.5-sunburst': 'GPT Image 2.5 Sunburst',
      'openai/gpt-image-2.6-flare': 'GPT Image 2.6 Flare', 'openai/gpt-image-2.6-sunburst': 'GPT Image 2.6 Sunburst',
    });
    f.switchToKey();
    assert.equal((await read()).keyModelNames, undefined);
  });
});

for (const pinned of [false, true]) test('picture requests follow subscription, key, subscription for a saved ' +
  (pinned ? 'Agent override' : 'Workspace default'), async t => {
  const f = await fixture(t);
  const { listImageModels, WORKSPACE_PICTURE_ID } = await import('../src/model-catalog/image-profiles.ts');
  await withEnv({ OPENAI_API_KEY: 'fixture' }, () => withCloudflareUserAgent(async () => {
    for (const original of listImageModels('openai').filter(m => m.authMethod === 'api_key')) {
      const reader = f.ports.config;
      const workspaceId = f.turn.workspaceId;
      const agent = { id: f.plan.agentId, kind: 'user' as const };
      const saved = pinned
        ? await reader.putAgentModelRole({ agentId: agent.id, role: 'image', modelId: original.id })
        : await reader.putWorkspaceModelRole({ workspaceId, role: 'image', modelId: original.id });
      const resolve = () => resolveAgentModelRoleFromStore({
        role: 'image', agent, workspaceId, reader, env: f.env, settings: f.ports.settings,
      });
      for (const phase of ['subscription', 'key', 'reselected'] as const) {
        const subscription = phase !== 'key';
        if (!subscription) f.switchToKey();
        const keys = f.counters.keys;
        const requests = f.copies.length;
        const role = await resolve();
        assert.ok(!('unset' in role));
        assert.equal(role.source, pinned ? 'pinned' : 'workspace_default');
        assert.equal(role.modelId, subscription ? WORKSPACE_PICTURE_ID : original.id);
        assert.equal(imageCapabilityForResolution(role).maxOutputsPerCall, subscription ? 1 : undefined);
        // Exercise both an old envelope naming the pin and a new one
        // naming the effective model, with and without a frozen selection.
        const result = await resolveImageProvider(phase === 'subscription' ? original.id : role.modelId, f.env, f.ports.settings, {
          pictureSubject: () => f.subject, ...(phase === 'subscription' && { toolSelections: selections }),
        });
        assert.ok(result.ok);
        assert.equal(result.profile.id, role.modelId);
        assert.equal(result.profile.authMethod, subscription ? 'subscription' : 'api_key');
        const made = phase === 'reselected'
          ? await result.client.edit({ ...generation, inputs: [{ mimeType: 'image/png', bytes: Buffer.from(pixel, 'base64') }] })
          : await result.client.generate(generation);
        assert.ok(made.ok);
        assert.equal(made.appliedModel, role.modelId);
        assert.equal(f.counters.keys - keys, subscription ? 0 : 1);
        assert.equal(f.copies.length - requests, subscription ? 1 : 0);
        assert.deepEqual(await (pinned ? reader.getAgentModelRole(agent.id, 'image') :
          reader.getWorkspaceModelRole(workspaceId, 'image')), saved);
        if (!subscription) {
          const current = loadConnection(f.store, workspaceScope(f.store, 'openai'));
          delete current.key;
          saveConnection(f.store, { ...current, method: 'subscription', revision: crypto.randomUUID() });
        }
      }
    }
  }));
});
