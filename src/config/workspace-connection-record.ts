import * as v from 'valibot';
import { InstallationBindingLogic } from '../identity/installation-binding.ts';
import type { IdentityStoreLogic } from '../identity/store.ts';
import { loadCredentialKeyring } from '../slack/credential-keyring.ts';
import type { CredentialKeyring, SlackSecretEnvelope } from '../slack/secret-envelope.ts';
import type { StateDb } from '../state/state-db.ts';
import { digest, positive, uuid, validSeal } from './codex-record.ts';
import { engineInstallation } from './engine-credential.ts';
import { engineEnv } from './installation-admission.ts';
import { requireInstallationScope } from './installation-scope.ts';
import { workspaceKeyEvidence } from './model-credential-refs.ts';
import type { EncryptedCredentialRevision, SettingsStoreLogic } from './settings-store.ts';
import { HOSTED_KEY_VERSION, workspaceKey } from './workspace-credential-keys.ts';
import type { PlatformEnv } from './state-backend.ts';

export type Vendor = 'anthropic' | 'openai';
export type ConnectionStore = { db: StateDb; env: PlatformEnv; identity: IdentityStoreLogic; settings: SettingsStoreLogic };
export type ConnectionScope = { installationId: string; workspaceId: string; vendor: Vendor };
type Part = 'access' | 'refresh' | 'pending';
const id = v.pipe(v.string(), v.regex(uuid));
const hash = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
const time = v.pipe(v.number(), v.check(positive));
const schema = v.strictObject({
  version: v.literal(2), installationId: v.string(), workspaceId: v.string(), vendor: v.picklist(['openai', 'anthropic']),
  revision: v.nullable(id), method: v.nullable(v.picklist(['subscription', 'api_key'])),
  key: v.optional(v.strictObject({
    source: v.picklist(['env', 'stored']), ref: v.string(), endpointPolicyId: hash,
  })),
  retired: v.optional(v.literal(true)),
  subscription: v.optional(v.strictObject({
    keyVersion: v.optional(v.literal(HOSTED_KEY_VERSION)),
    generation: id, revision: id, expiresAt: v.nullable(time), accessProof: hash, refreshProof: v.optional(hash),
    lastAttempt: v.optional(time), lease: v.optional(v.strictObject({
      id, deadline: time, generation: id, revision: id,
    })),
  })),
  pending: v.optional(v.strictObject({
    attemptId: id, session: hash, baseG: v.nullable(hash), deadline: time, interval: time, nextPollAt: time,
    phase: v.picklist(['starting', 'waiting', 'polling', 'exchanging', 'ready']),
    seal: v.optional(hash), operation: id,
  })),
});
export type Connection = v.InferOutput<typeof schema> & { damaged?: true };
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
export function workspaceRing(ring: CredentialKeyring, part: Part, env: PlatformEnv): CredentialKeyring {
  return { currentKeyId: ring.currentKeyId, keys: Object.fromEntries(Object.entries(ring.keys).map(([keyId, secret]) =>
    [keyId, workspaceKey(secret, part, env).toString('base64url')])) };
}

export function workspaceSealContext(scope: ConnectionScope, part: Part, generation: string, revision: string) {
  return { purpose: 'workspace_subscription', identityClass: 'workspace_installation', identityId: scope.installationId,
    teamId: scope.workspaceId, appId: credential(scope.vendor, part), deploymentId: generation, revision } as const;
}

export function keyCandidate(store: ConnectionStore, scope: ConnectionScope): Connection['key'] {
  const key = workspaceKeyEvidence(store.settings, store.env, scope);
  if (!key) return;
  const { source, ref, endpointPolicyId } = key;
  return { source, ref, endpointPolicyId };
}

export function sameScope(a: ConnectionScope, b: ConnectionScope) {
  return a.installationId === b.installationId && a.workspaceId === b.workspaceId && a.vendor === b.vendor;
}

// Earlier Disconnects kept a revision with no method. Treat that as no
// choice on both read and write, preserving any later device attempt.
function parseControl(data: unknown) {
  const control = v.parse(schema, data);
  if (control.method === null) control.revision = null;
  return control;
}

function decode(raw: string) {
  try {
    const data = JSON.parse(raw);
    if (data?.version === 2 && data.revision === null && !data.pending) return;
    return parseControl(data);
  } catch { return; }
}

function validControl(control: Connection) {
  const { subscription, pending, method, key, retired } = control;
  if ((method === 'api_key') !== !!key || (!method && subscription) || (method && !control.revision) ||
      (retired && (subscription || method !== 'subscription')) ||
      (pending && (control.vendor !== 'openai' || pending.nextPollAt > pending.deadline)) ||
      (subscription && (subscription.generation === subscription.revision ||
        (control.vendor === 'openai') !== !!subscription.expiresAt || !!subscription.refreshProof !== !!subscription.expiresAt))) {
    return false;
  }
  return true;
}

// Selecting a route never opens a key. Until the first committed choice,
// including while sign-in is pending, the legacy selector is authoritative.
export function modelSelection(vendor: Vendor, raw: string | undefined, legacy: string | undefined): ConnectionView {
  const control = raw === undefined ? undefined : decode(raw);
  const view: ConnectionView = { vendor, installationId: '', workspaceId: '', revision: null, method: null,
    ref: null, generation: null, endpointPolicyId: null, accessRevision: null, usable: false, state: 'needs_reconnect' };
  if (raw !== undefined && (!control || control.vendor !== vendor || !validControl(control))) return view;
  if (!control?.revision) {
    if (legacy === 'subscription') return { ...view, method: legacy, state: 'unavailable' };
    if (legacy !== undefined && legacy !== 'api_key') return view;
    return { ...view, method: 'api_key', usable: true, state: 'active' };
  }
  const { installationId, workspaceId, method, revision, key } = control;
  if (method === 'api_key' && key) return { ...view, installationId, workspaceId, method, revision,
    ...key, generation: revision, usable: true, state: 'active' };
  return { ...view, installationId, workspaceId, method, revision,
    state: control.retired ? 'retired' : 'unavailable' };
}

export function emptyConnection(scope: ConnectionScope, revision: string | null): Connection {
  return { version: 2, ...scope, revision, method: null };
}

// Always load inside a transaction. A damaged snapshot is usable only as a
// repair fence, including orphaned rows even if the control itself is absent.
export function loadConnection(store: ConnectionStore, scope: ConnectionScope, expired?: (id: string) => void): Connection {
  let raw = store.settings.getSetting(setting(scope.vendor));
  const row = (part: Part) => store.settings.getEncryptedCredentialRevision(credential(scope.vendor, part));
  const control = raw === undefined ? emptyConnection(scope, null) : decode(raw);
  const damaged = (): Connection => ({
    ...emptyConnection(scope, digest(scope, raw, row('access'), row('refresh'), row('pending'))),
    method: control?.method ?? null, damaged: true,
  });
  if (!control || !sameScope(control, scope)) return damaged();
  if (!validControl(control)) return damaged();
  const { subscription, pending } = control;
  if (pending && pending.deadline <= Date.now()) {
    removePart(store, scope.vendor, 'pending');
    delete control.pending;
    saveConnection(store, control);
    raw = store.settings.getSetting(setting(scope.vendor));
    expired?.(pending.attemptId);
  }
  const attempt = control.pending;
  const staged = row('pending');
  if (!attempt || attempt.phase === 'starting') {
    if (staged || attempt?.seal) return damaged();
  } else if (!staged || staged.contextId !== attempt.attemptId || !validSeal(staged.envelope) ||
      digest(staged.revision, staged.envelope) !== attempt.seal) return damaged();
  if (subscription ? !subscriptionPair(store, control) : row('access') || row('refresh')) return damaged();
  return control;
}

export function baseGeneration(store: ConnectionStore, control: Connection) {
  if (control.key) return connectionView(store, control).generation;
  return control.subscription ? digest(control.subscription.generation) : null;
}

// These helpers run only inside the synchronous transaction that read and compared the state.
export function saveConnection(store: ConnectionStore, control: Connection) {
  const key = setting(control.vendor);
  const parsed = parseControl(control);
  if (parsed.revision === null && !parsed.pending) {
    store.settings.deleteSetting(key);
    if (store.settings.getSetting(key) !== undefined) throw new Error('connection_delete_failed');
    return;
  }
  const raw = JSON.stringify(parsed);
  store.settings.setSetting(key, raw);
  if (store.settings.getSetting(key) !== raw) throw new Error('connection_write_failed');
}

export function removePart(store: ConnectionStore, vendor: Vendor, part: Part) {
  const key = credential(vendor, part);
  const row = store.settings.getEncryptedCredentialRevision(key);
  if (!row) return;
  // Repair also has to remove damaged revisions rejected by the normal writer.
  if (store.db.run('DELETE FROM app_encrypted_credential_revisions WHERE credential_key = ? AND revision = ?',
    key, row.revision).changes !== 1) throw new Error('connection_delete_failed');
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
  const hosted = requireInstallationScope(store.env);
  if (hosted && hosted.installationId !== c.installationId) return;
  const version = hosted && c.vendor === 'anthropic' ? HOSTED_KEY_VERSION : undefined;
  if (active.keyVersion !== version) return;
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
  state: 'active' | 'disconnected' | 'unavailable' | 'retired' | 'needs_reconnect';
  usable: boolean; source?: 'env' | 'stored'; expiresAt?: number; envelope?: SlackSecretEnvelope;
};

export function sameConnectionGeneration(view: ConnectionBinding, expected: ConnectionBinding) {
  return sameScope(view, expected) && view.method === expected.method && view.revision === expected.revision &&
    view.generation === expected.generation &&
    view.ref === expected.ref && view.endpointPolicyId === expected.endpointPolicyId;
}

export function matchesBinding(view: ConnectionBinding, expected: ConnectionBinding) {
  return sameConnectionGeneration(view, expected) && view.accessRevision === expected.accessRevision;
}

// An exact binding is a freshness check. The state owner must authorize access
// independently before asking for the sealed envelope.
export function connectionView(store: ConnectionStore, c: Connection, expected?: ConnectionBinding): ConnectionView {
  const { installationId, workspaceId, vendor, revision, method, subscription, key } = c;
  const view: ConnectionView = { installationId, workspaceId, vendor, revision, method, usable: false,
    state: c.retired ? 'retired' : 'unavailable',
    ref: null, generation: null, accessRevision: null, endpointPolicyId: null };
  if (c.damaged) return { ...view, state: 'needs_reconnect' };
  // Pending work alone leaves the compatibility read in effect. Never save it.
  if (!revision || (method === 'api_key' && key)) {
    if (!revision) {
      const legacy = store.settings.getSetting('provider.' + vendor + '.authMethod');
      if (legacy === 'subscription') return { ...view, method: 'subscription', state: 'unavailable' };
      if (legacy !== undefined && legacy !== 'api_key') return { ...view, state: 'disconnected' };
      view.method = 'api_key';
    }
    if (key) Object.assign(view, key);
    const current = workspaceKeyEvidence(store.settings, store.env, c, key?.source);
    if (!current || (key && (current.source !== key.source || current.ref !== key.ref ||
        current.endpointPolicyId !== key.endpointPolicyId))) return view;
    const { source, ref, endpointPolicyId, revision: accessRevision } = current;
    Object.assign(view, { method: 'api_key', state: 'unavailable', source, ref, endpointPolicyId, accessRevision,
      generation: digest(source, accessRevision, endpointPolicyId, revision) });
  } else if (method === 'subscription' && subscription) {
    const { generation, revision: accessRevision, expiresAt } = subscription;
    Object.assign(view, { generation, accessRevision, ref: credential(vendor, 'access'), endpointPolicyId: vendor + '.subscription.v1' });
    if (expiresAt) view.expiresAt = expiresAt;
    const pair = subscriptionPair(store, c);
    if (!pair || (expiresAt && Date.now() >= expiresAt)) return view;
    if (expected) {
      if (!matchesBinding(view, expected)) return view;
      view.envelope = pair.access.envelope;
    }
  } else return view;
  if (view.method === 'api_key' && expected && !matchesBinding(view, expected)) return view;
  return { ...view, usable: true, state: 'active' };
}

export function readConnectionInTransaction(store: ConnectionStore, vendor: Vendor, expected?: ConnectionBinding) {
  return connectionView(store, loadConnection(store, workspaceScope(store, vendor)), expected);
}

export function readWorkspaceConnection(store: ConnectionStore, vendor: Vendor, expected?: ConnectionBinding): ConnectionView {
  try {
    return store.db.transaction(() => readConnectionInTransaction(store, vendor, expected));
  } catch {
    return { installationId: '', workspaceId: '', vendor, revision: null, method: null, usable: false, state: 'unavailable',
      generation: null, accessRevision: null, ref: null, endpointPolicyId: null };
  }
}

export function retireSubscription(store: ConnectionStore, c: Connection) {
  for (const part of ['access', 'refresh'] as const) removePart(store, c.vendor, part);
  delete c.subscription;
  if (c.method === 'subscription') c.retired = true;
  saveConnection(store, c);
}

// The vendor answers each request. Only a definitive rejection of the current,
// unexpired pair changes state. A challenge at expiry calls for renewal.
export function connectionOutcome(store: ConnectionStore, used: ConnectionBinding,
  outcome: { kind: 'plan_limit'; response: Response } | { kind: 'rejected' }) {
  if (outcome.kind !== 'rejected') return false;
  try {
    return store.db.transaction(() => {
      if (requireInstallationScope(store.env)) {
        const bound = InstallationBindingLogic.read(store.db);
        if (!bound || bound.installationId !== used.installationId ||
            bound.organizationId !== store.identity.getOrganization()?.id) return false;
      }
      const c = loadConnection(store, workspaceScope(store, used.vendor));
      if (c.method !== 'subscription' || !c.subscription || !connectionView(store, c, used).usable) return false;
      retireSubscription(store, c);
      return true;
    });
  } catch { return false; }
}
