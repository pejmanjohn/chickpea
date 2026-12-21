import { hkdfSync } from 'node:crypto';
import * as v from 'valibot';
import type { IdentityStoreLogic } from '../identity/store.ts';
import { loadCredentialKeyring } from '../slack/credential-keyring.ts';
import type { CredentialKeyring, SlackSecretEnvelope } from '../slack/secret-envelope.ts';
import type { StateDb } from '../state/state-db.ts';
import { digest, positive, uuid, validSeal } from './codex-record.ts';
import { engineInstallation } from './engine-credential.ts';
import { engineEnv } from './installation-admission.ts';
import { requireInstallationScope } from './installation-scope.ts';
import { modelCredentialSettingKeys } from './model-credential-settings.ts';
import type { EncryptedCredentialRevision, SettingsStoreLogic } from './settings-store.ts';
import type { PlatformEnv } from './state-backend.ts';

export type Vendor = 'anthropic' | 'openai';
export type ConnectionStore = { db: StateDb; env: PlatformEnv; identity: IdentityStoreLogic; settings: SettingsStoreLogic };
export type ConnectionScope = { installationId: string; workspaceId: string; vendor: Vendor };
type Part = 'access' | 'refresh' | 'pending';
const id = v.pipe(v.string(), v.regex(uuid));
const hash = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
const time = v.pipe(v.number(), v.check(positive));
const schema = v.strictObject({
  version: v.literal(1), installationId: v.string(), workspaceId: v.string(), vendor: v.picklist(['openai', 'anthropic']),
  revision: v.nullable(id), method: v.nullable(v.picklist(['subscription', 'api_key'])),
  key: v.optional(v.strictObject({
    source: v.picklist(['env', 'stored']), ref: v.string(), generation: hash, revision: hash, endpointPolicyId: hash,
  })),
  retired: v.optional(v.literal(true)),
  subscription: v.optional(v.strictObject({
    generation: id, revision: id, expiresAt: v.nullable(time), accessProof: hash, refreshProof: v.optional(hash),
    limitedUntil: v.optional(time), lastAttempt: v.optional(time), lease: v.optional(v.strictObject({
      id, deadline: time, generation: id, revision: id,
    })),
  })),
  pending: v.optional(v.strictObject({
    attemptId: id, session: hash, baseG: v.nullable(hash), deadline: time, interval: time, nextPollAt: time,
    phase: v.picklist(['starting', 'waiting', 'polling', 'exchanging', 'ready']),
    seal: v.optional(hash), operation: id,
  })),
});
export type Connection = v.InferOutput<typeof schema>;
export type Subscription = NonNullable<Connection['subscription']>;
export const setting = (vendor: Vendor) => 'provider.' + vendor + '.connection';
export const credential = (vendor: Vendor, part: Part) => 'workspace_subscription.' + vendor + '.' + part;

export function workspaceScope(store: ConnectionStore, vendor: Vendor): ConnectionScope {
  const installationId = engineInstallation(store, store.env);
  const workspaceId = store.identity.getOrganization()?.slackTeamId;
  if (!installationId || !workspaceId || (vendor !== 'anthropic' && vendor !== 'openai') ||
      requireInstallationScope(engineEnv(store.db))?.installationId !== requireInstallationScope(store.env)?.installationId) {
    throw new Error('invalid_connection_scope');
  }
  return { installationId, workspaceId, vendor };
}

// Derive disjoint keys so an access-only consumer never needs a state key.
// Preserve slot IDs for the existing credential inventory.
export function workspaceRing(ring: CredentialKeyring, part: Part): CredentialKeyring {
  return { currentKeyId: ring.currentKeyId, keys: Object.fromEntries(Object.entries(ring.keys).map(([keyId, secret]) =>
    [keyId, Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'base64url'), 'workspace_subscription.v1', part, 32)).toString('base64url')])) };
}

export function workspaceSealContext(scope: ConnectionScope, part: Part, generation: string, revision: string) {
  return { purpose: 'workspace_subscription', identityClass: 'workspace_installation', identityId: scope.installationId,
    teamId: scope.workspaceId, appId: credential(scope.vendor, part), deploymentId: generation, revision } as const;
}

export function keyCandidate(store: ConnectionStore, scope: ConnectionScope, selection: string | null = null): Connection['key'] {
  const { vendor } = scope;
  const { settings, env } = store;
  const keys = modelCredentialSettingKeys(vendor);
  const hosted = !!requireInstallationScope(env);
  const variable = (name: string) => {
    const key = vendor.toUpperCase() + '_' + name;
    const value = env[key] ?? process.env[key];
    return typeof value === 'string' ? value.trim() : '';
  };
  const endpointPolicyId = digest(vendor, hosted ? '' : variable('BASE_URL'));
  const environment = !hosted && variable('API_KEY');
  const source = environment ? 'env' : 'stored';
  let ref: string;
  let version: string;
  if (environment) {
    ref = 'cred_' + vendor + '_environment';
    version = variable('CREDENTIAL_EPOCH');
  } else {
    const [reference, epoch, active, from] = settings.getSettings([keys.credentialRefId, keys.version, keys.active, keys.activeFrom]);
    const legacy = [reference, epoch, active, from].every(value => value === undefined);
    if (!legacy && (!reference || !/^[\w-]{1,128}$/.test(reference) || !epoch || !positive(Number(epoch)) ||
        !/^\d+$/.test(from ?? '') || active !== 'true')) return;
    ref = reference ?? 'legacy_' + vendor;
    version = epoch ?? 'legacy';
    if (hosted) {
      const row = settings.getEncryptedCredentialRevision(keys.envelope);
      if (legacy || !row || row.revision !== 'v' + version || row.contextId !== ref || !validSeal(row.envelope) ||
          !Object.hasOwn(loadCredentialKeyring(env).keys, row.envelope.keyId)) return;
    } else if (!settings.getSetting(keys.apiKey)?.trim()) return;
  }
  // Older standalone stores and deployments need a change detector even
  // before they have a version. Never expose it through the Admin API.
  const revision = digest(scope.installationId, scope.workspaceId, vendor, ref, version,
    hosted ? null : environment || settings.getSetting(keys.apiKey)?.trim());
  return { source, ref, revision, generation: digest(source, revision, endpointPolicyId, selection), endpointPolicyId };
}

export function sameScope(a: ConnectionScope, b: ConnectionScope) {
  return a.installationId === b.installationId && a.workspaceId === b.workspaceId && a.vendor === b.vendor;
}

// Once any control exists, even an explicit disconnect, the old selector is inert.
export function loadConnection(store: ConnectionStore, scope: ConnectionScope): Connection {
  const raw = store.settings.getSetting(setting(scope.vendor));
  if (raw === undefined) {
    const legacy = store.settings.getSetting('provider.' + scope.vendor + '.authMethod');
    const key = legacy === undefined || legacy === 'api_key' ? keyCandidate(store, scope) : undefined;
    const orphan = (['access', 'refresh', 'pending'] as const).some(part =>
      store.settings.getEncryptedCredentialRevision(credential(scope.vendor, part)));
    if (orphan) throw new Error('invalid_connection');
    return { version: 1, ...scope, revision: null, method: key ? 'api_key' : legacy === 'subscription' ? 'subscription' : null,
      ...(key && { key }) };
  }
  const control = v.parse(schema, JSON.parse(raw));
  const { subscription, pending, method, key, retired } = control;
  if (!sameScope(control, scope) || (method === 'api_key') !== !!key || (!method && subscription) ||
      (retired && (subscription || method !== 'subscription')) ||
      (pending && (scope.vendor !== 'openai' || pending.baseG !== baseGeneration(control) || pending.nextPollAt > pending.deadline)) ||
      (subscription && (subscription.generation === subscription.revision ||
        (scope.vendor === 'openai') !== !!subscription.expiresAt || !!subscription.refreshProof !== !!subscription.expiresAt))) {
    throw new Error('invalid_connection');
  }
  return control;
}

export function baseGeneration(control: Connection) {
  return control.key?.generation ?? (control.subscription ? digest(control.subscription.generation) : null);
}

// These helpers run only inside the synchronous transaction that read and compared the state.
export function saveConnection(store: ConnectionStore, control: Connection) {
  const raw = JSON.stringify(v.parse(schema, control));
  store.settings.setSetting(setting(control.vendor), raw);
  if (store.settings.getSetting(setting(control.vendor)) !== raw) throw new Error('connection_write_failed');
}

export function removePart(store: ConnectionStore, vendor: Vendor, part: Part) {
  const key = credential(vendor, part);
  const row = store.settings.getEncryptedCredentialRevision(key);
  if (row && !store.settings.deleteEncryptedCredentialRevision(key, row.revision)) throw new Error('connection_delete_failed');
}

export function putPart(store: ConnectionStore, vendor: Vendor, part: Part, generation: string, revision: string,
  envelope: SlackSecretEnvelope, expectedRevision: string | null) {
  const key = credential(vendor, part);
  const row = store.settings.replaceEncryptedCredentialRevisionInTransaction({
    key, contextId: generation, revision, envelope, expectedRevision,
  });
  if (!row || row.contextId !== generation || row.revision !== revision || digest(row.envelope) !== digest(envelope)) {
    throw new Error('connection_write_failed');
  }
}

export function sealProof(scope: ConnectionScope, part: 'access' | 'refresh', generation: string,
  revision: string, expiresAt: number | null, envelope: SlackSecretEnvelope) {
  return digest(workspaceSealContext(scope, part, generation, revision), expiresAt, envelope);
}

export function subscriptionPair(store: ConnectionStore, c: Connection) {
  const active = c.subscription;
  if (!active) return;
  const access = store.settings.getEncryptedCredentialRevision(credential(c.vendor, 'access'));
  const refresh = store.settings.getEncryptedCredentialRevision(credential(c.vendor, 'refresh'));
  const valid = (part: 'access' | 'refresh', row: EncryptedCredentialRevision | undefined, proof: string | undefined) =>
    row && row.contextId === active.generation && row.revision === active.revision && validSeal(row.envelope) &&
    sealProof(c, part, active.generation, active.revision, active.expiresAt, row.envelope) === proof &&
    Object.hasOwn(loadCredentialKeyring(store.env).keys, row.envelope.keyId);
  if (!access || !valid('access', access, active.accessProof) ||
      (c.vendor === 'openai' ? !valid('refresh', refresh, active.refreshProof) : !!refresh)) return;
  return { access, refresh };
}

export type ConnectionBinding = ConnectionScope & {
  revision: string | null; method: Connection['method']; generation: string | null; accessRevision: string | null;
  ref: string | null; endpointPolicyId: string | null;
};
export type ConnectionView = ConnectionBinding & {
  state: 'active' | 'disconnected' | 'unavailable' | 'retired' | 'limited';
  usable: boolean; source?: 'env' | 'stored'; limitedUntil?: number; expiresAt?: number; envelope?: SlackSecretEnvelope;
};

export function matchesBinding(view: ConnectionBinding, expected: ConnectionBinding) {
  return sameScope(view, expected) && view.method === expected.method && view.revision === expected.revision &&
    view.generation === expected.generation && view.accessRevision === expected.accessRevision &&
    view.ref === expected.ref && view.endpointPolicyId === expected.endpointPolicyId;
}

// The state owner supplies an already authorized binding to obtain access.
// Discovery and Admin use the metadata-only form. Never return renewal or device material.
export function connectionView(store: ConnectionStore, c: Connection, expected?: ConnectionBinding): ConnectionView {
  const { installationId, workspaceId, vendor, revision, method, subscription, key } = c;
  const view: ConnectionView = { installationId, workspaceId, vendor, revision, method, usable: false,
    state: c.retired ? 'retired' : method ? 'unavailable' : 'disconnected',
    ref: null, generation: null, accessRevision: null, endpointPolicyId: null };
  if (method === 'api_key' && key) {
    Object.assign(view, { source: key.source, ref: key.ref, generation: key.generation, accessRevision: key.revision, endpointPolicyId: key.endpointPolicyId });
    const current = keyCandidate(store, c, revision);
    if (!current || current.generation !== key.generation || current.source !== key.source ||
        current.ref !== key.ref || current.revision !== key.revision || current.endpointPolicyId !== key.endpointPolicyId) return view;
  } else if (method === 'subscription' && subscription) {
    const { generation, revision: accessRevision, expiresAt, limitedUntil } = subscription;
    Object.assign(view, { generation, accessRevision, ref: credential(vendor, 'access'), endpointPolicyId: vendor + '.subscription.v1' });
    if (expiresAt) view.expiresAt = expiresAt;
    const pair = subscriptionPair(store, c);
    if (!pair || (expiresAt && Date.now() >= expiresAt)) return view;
    if (limitedUntil && Date.now() < limitedUntil) return { ...view, state: 'limited', limitedUntil };
    if (expected) {
      if (!matchesBinding(view, expected)) return view;
      view.envelope = pair.access.envelope;
    }
  } else return view;
  if (method === 'api_key' && expected && !matchesBinding(view, expected)) return view;
  return { ...view, usable: true, state: 'active' };
}

export function readWorkspaceConnection(store: ConnectionStore, vendor: Vendor, expected?: ConnectionBinding): ConnectionView {
  try {
    return store.db.transaction(() => connectionView(store, loadConnection(store, workspaceScope(store, vendor)), expected));
  } catch {
    return { installationId: '', workspaceId: '', vendor, revision: null, method: null, usable: false, state: 'unavailable',
      generation: null, accessRevision: null, ref: null, endpointPolicyId: null };
  }
}

export function retireSubscription(store: ConnectionStore, c: Connection) {
  for (const part of ['access', 'refresh', 'pending'] as const) removePart(store, c.vendor, part);
  delete c.subscription;
  delete c.pending;
  c.retired = true;
  saveConnection(store, c);
}

function vendorReset(vendor: Vendor, response: Response) {
  if (response.status !== 429 || response.redirected) return;
  const now = Date.now();
  const retry = response.headers.get('retry-after');
  const retryAt = retry && /^\d+$/.test(retry) ? now + Number(retry) * 1000 :
    retry && retry.endsWith(' GMT') ? Date.parse(retry) : NaN;
  if (positive(retryAt) && retryAt > now) return retryAt;
  const names = vendor === 'anthropic' ? ['anthropic-ratelimit-unified-reset'] :
    ['x-codex-primary-reset-at', 'x-codex-secondary-reset-at'];
  for (const name of names) {
    if (vendor === 'openai') {
      const used = response.headers.get(name.replace('reset-at', 'used-percent'));
      if (!used || !/^100(?:\.0+)?$/.test(used)) continue;
    }
    const raw = response.headers.get(name);
    const time = raw && /^\d+$/.test(raw) ? Number(raw) * 1000 : NaN;
    if (positive(time) && time > now) return time;
  }
}

// Only the trusted sender classifies a direct vendor response. Transport
// failures and unverified reset estimates never reach persistent state.
export function connectionOutcome(store: ConnectionStore, used: ConnectionBinding,
  outcome: { kind: 'plan_limit'; response: Response } | { kind: 'rejected' }) {
  return store.db.transaction(() => {
    const c = loadConnection(store, workspaceScope(store, used.vendor));
    if (c.method !== 'subscription' || !c.subscription || !matchesBinding(connectionView(store, c), used)) return false;
    if (outcome.kind === 'rejected') retireSubscription(store, c);
    else {
      const time = vendorReset(used.vendor, outcome.response);
      if (!time) return false;
      c.subscription.limitedUntil = Math.max(time, c.subscription.limitedUntil ?? 0);
      saveConnection(store, c);
    }
    return true;
  });
}
