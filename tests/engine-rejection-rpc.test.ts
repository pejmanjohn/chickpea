import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import type { DurableObjectState } from 'cloudflare:workers';
import { rejectionProof } from '../src/config/engine-transport-keys.ts';
import { configureWorkspaceSubscriptionEnrollment } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { tagStateInstanceName } from '../src/config/state-rpc.ts';
import { readWorkspaceConnection } from '../src/config/workspace-connection-record.ts';
import { bindingDigest } from '../src/sandbox/native/engine-source-contract.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { seedHostedClaude } from './fixtures/hosted-claude.ts';
import { seedSubscription, workspaceEnv } from './fixtures/workspace-subscription.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

// Load the deployed owner in Node. Only the platform bindings are substitutes.
const bindings = new Map([
  ['cloudflare:workers', 'export const env = {}; export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }'],
  ['@cloudflare/sandbox', 'export class Sandbox {} export class ContainerProxy {}'],
  ['@flue/runtime/cloudflare', 'export function createCloudflareTracing() { return {}; }'],
]);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const source = bindings.get(specifier);
    return source ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) } : next(specifier, context);
  },
});
const { TagStateStore } = await import('../src/cloudflare.ts').finally(() => hooks.deregister());

async function owner(t: TestContext, installationId?: string) {
  const deployment = installationId ? { ...workspaceEnv, CHICKPEA_TENANCY: 'installation' } : workspaceEnv;
  const env = installationId ? scopeInstallationEnv(deployment, { installationId }) : deployment;
  const name = tagStateInstanceName(env);
  const storage = new FakeObjectStorage(name);
  t.after(() => storage.database.close());
  const db = new DoSqlStateDb(storage.asDurableObjectStorage());
  const stores = buildTagStateStores(db, env, { gatewayLeaseOwner: 'fixture' });
  const organizationId = 'synthetic_org';
  if (installationId) stores.installationBinding.bind({ organizationId, installationId });
  await createSlackOwner(localGatewayAppStores(stores).identity, installationId ? { organizationId } : {});
  const store = { db, env, identity: stores.identity, settings: stores.settings };
  if (installationId) await seedHostedClaude(store);
  else await seedSubscription(db, 'anthropic');
  const read = () => readWorkspaceConnection(store, 'anthropic');
  const current = read();
  assert.ok(current.usable && current.ref && current.generation && current.revision && current.accessRevision);
  const digest = bindingDigest({ installationId: current.installationId, workspaceId: current.workspaceId,
    provider: current.vendor, ref: current.ref, generation: current.generation,
    selectionRevision: current.revision, revision: current.accessRevision });
  let ready: Promise<void> | undefined;
  const ctx = { id: { name, toString: () => storage.objectId }, storage: storage.asDurableObjectStorage(),
    blockConcurrencyWhile: (init: () => Promise<void>) => ready = init() };
  const rpc = new TagStateStore(ctx as unknown as DurableObjectState, deployment);
  await ready;
  return { rpc, read, digest, env };
}

test('the named state owner accepts a signed rejection only for its own installation', t =>
  withCloudflareUserAgent(async () => {
    configureWorkspaceSubscriptionEnrollment(async () => true);
    t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
    const a = await owner(t, 'fixture_a'), b = await owner(t, 'fixture_b');
    const proof = rejectionProof(a.env, a.digest);
    assert.deepEqual(await b.rpc.engineRejected('claude-code', a.digest, proof), { ok: true, value: false });
    assert.ok(b.read().usable);
    assert.deepEqual(await a.rpc.engineRejected('claude-code', a.digest, proof), { ok: true, value: true });
    assert.equal(a.read().state, 'retired');
  }));

test('standalone accepts only the original two-argument rejection for the current binding', t =>
  withCloudflareUserAgent(async () => {
    const { rpc, digest, read } = await owner(t);
    assert.deepEqual(await rpc.engineRejected('claude-code', digest, 'a'.repeat(64)), { ok: true, value: false });
    assert.ok(read().usable);
    assert.deepEqual(await rpc.engineRejected('claude-code', digest), { ok: true, value: true });
    assert.equal(read().state, 'retired');
  }));
