import { createHash } from 'node:crypto';
import type { AuthPrincipal } from '../auth/types.ts';
import { membershipAccessIsActive } from '../identity/access.ts';
import type { IdentityStoreLogic } from '../identity/store.ts';
import type { SlackSecretEnvelope } from '../slack/secret-envelope.ts';
import type { StateDb } from '../state/state-db.ts';
import { CODEX_STATE_PREFIX, codexKeys } from './engine-credential-keys.ts';
import { engineInstallation } from './engine-credential.ts';
import { engineEnv } from './installation-admission.ts';
import { deploymentServesManyInstallations } from './installation-scope.ts';
import { isQaTarget } from './qa-targets.ts';
import type { EncryptedCredentialRevision as Row, SettingsStoreLogic } from './settings-store.ts';
import type { PlatformEnv } from './state-backend.ts';

type CodexActor = Pick<AuthPrincipal, 'membershipId' | 'organizationId' | 'userId'>;
type CodexActive = { generation: string; revision: string; expiresAt: number };
type CodexPending = { attempt: string; baseG: string | null; deadline: number; interval: number; nextPollAt: number };
type CodexControl = { version: 1; active?: CodexActive; pending?: CodexPending };
type CodexReservation = { installationId: string; attempt: string; baseG: string | null; deadline: number };
type CodexChecked = CodexReservation & { proof: string };
export type CodexStatus = { version: string | null; pending: boolean } & (
  | { state: 'connected'; createdAt: number; updatedAt: number }
  | { state: 'disconnected' }
);

export type CodexRequest = { actor: CodexActor } & (
  | { kind: 'status' }
  | { kind: 'disconnect'; expectedVersion: string }
  | { kind: 'start'; expectedVersion: string | null }
  | { kind: 'publish'; reservation: CodexReservation; revision: string; envelope: SlackSecretEnvelope; interval: number }
  | { kind: 'abandon'; reservation: CodexReservation }
  | { kind: 'inspect'; attempt: string; expectedVersion: string }
  | { kind: 'cancel' | 'poll'; checked: CodexChecked }
  | { kind: 'wait' | 'exchange'; checked: CodexChecked; nextPollAt: number }
  | { kind: 'commit'; checked: CodexChecked; active: CodexActive; access: SlackSecretEnvelope; refresh: SlackSecretEnvelope }
);

export type CodexResult =
  | { error: 'forbidden' | 'conflict' | 'unavailable' | 'authorization_expired' }
  | { status: CodexStatus }
  | { reservation: CodexReservation }
  | { checked: CodexChecked; row: Row; interval: number }
  | { waiting: CodexStatus; nextPollAt: number; expiresAt: number }
  | { proceed: true; nextPollAt: number }
  | { exchange: true };

export const deviceTimeout = 10_000;
const attemptLifetime = 900_000;
export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const conflict = { error: 'conflict' } as const;
const unavailable = { error: 'unavailable' } as const;
const forbidden = { error: 'forbidden' } as const;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
export const digest = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

function parse(raw: string | undefined): CodexControl | undefined {
  if (raw === undefined) return { version: 1 };
  try {
    const value = JSON.parse(raw);
    if (value?.version !== 1 || (!value.active && !value.pending)) return;
    const { active, pending } = value;
    if (active && (!uuid.test(active.generation) || !uuid.test(active.revision) || !positive(active.expiresAt))) return;
    if (pending && (!uuid.test(pending.attempt) || pending.baseG !== (active?.generation ?? null) ||
        !positive(pending.deadline) || !positive(pending.interval) || !positive(pending.nextPollAt) ||
        pending.nextPollAt > pending.deadline)) return;
    return value;
  } catch { return; }
}

function validSeal(envelope: SlackSecretEnvelope) {
  return envelope.version === 1 && envelope.algorithm === 'AES-GCM-256' &&
    /^[\w-]{1,64}$/.test(envelope.keyId) && /^[\w-]{16}$/.test(envelope.nonce) &&
    /^[\w-]{24,131072}$/.test(envelope.ciphertext);
}

function matches(row: Row | undefined, active: CodexActive | undefined) {
  if (!row || !active) return !row && !active;
  return row.contextId === active.generation && row.revision === active.revision &&
    positive(row.createdAt) && row.updatedAt >= row.createdAt && positive(row.updatedAt) && validSeal(row.envelope);
}

function status(control: CodexControl, access?: Row): CodexStatus {
  const generation = control.active?.generation ?? null;
  const attempt = control.pending?.attempt ?? null;
  const version = generation || attempt ? digest(generation, attempt) : null;
  const common = { version, pending: !!attempt };
  return access ? { ...common, state: 'connected', createdAt: access.createdAt, updatedAt: access.updatedAt }
    : { ...common, state: 'disconnected' };
}

// The handler authenticates the session inside this seal. Compare the entire
// seal again at each transition, without copying a session identifier to SQL.
function proof(row: Row, pending: CodexPending) {
  return digest(row.revision, row.contextId, row.envelope, pending.interval, pending.deadline, pending.baseG);
}

export function codexConnection(
  db: StateDb, stores: { identity: IdentityStoreLogic; settings: SettingsStoreLogic },
  env: PlatformEnv | undefined, request: CodexRequest,
): CodexResult {
  if (deploymentServesManyInstallations(env) || engineEnv(db)) return forbidden;
  const { actor } = request;
  const { identity, settings } = stores;
  return db.transaction((): CodexResult => {
    const member = identity.getMembership(actor.membershipId);
    if (!member || member.userId !== actor.userId || member.organizationId !== actor.organizationId ||
        !membershipAccessIsActive(member, identity.getMembershipAccessOverlay(member.id))) return forbidden;

    const now = Date.now();
    const key = CODEX_STATE_PREFIX + member.id;
    const [accessKey, refreshKey, pendingKey] = codexKeys(member.id);
    const raw = settings.getSetting(key);
    const control = parse(raw);
    const access = settings.getEncryptedCredentialRevision(accessKey);
    const refresh = settings.getEncryptedCredentialRevision(refreshKey);
    const sealed = settings.getEncryptedCredentialRevision(pendingKey);
    const pending = control?.pending;
    const selector = env?.CHICKPEA_ENGINE_MEMBER_KEY_ID;
    const ordinary = env?.CHICKPEA_CREDENTIAL_KEY_CURRENT_ID;
    const slot = selector ?? (typeof ordinary === 'string' ? ordinary.trim().toLowerCase() : undefined);
    const accepts = (envelope: SlackSecretEnvelope) => validSeal(envelope) &&
      (slot === undefined || envelope.keyId === slot) && (!isQaTarget(env?.CHICKPEA_ENV_TARGET) || !!selector);
    const valid = control && matches(access, control.active) && matches(refresh, control.active) &&
      access?.envelope.keyId === refresh?.envelope.keyId &&
      (sealed ? sealed.contextId === pending?.attempt && uuid.test(sealed.revision) && validSeal(sealed.envelope)
        : !pending || pending.nextPollAt === pending.deadline);
    const wrongSlot = access && selector !== undefined && access.envelope.keyId !== selector;
    const current: CodexStatus = valid && !wrongSlot ? status(control, access) : {
      state: 'disconnected', pending: false, version: digest('damaged', raw, access, refresh, sealed),
    };
    const save = (value: CodexControl) => {
      const stored = value.active || value.pending ? JSON.stringify(value) : undefined;
      if (stored === undefined) settings.deleteSetting(key);
      else settings.setSetting(key, stored);
      if (settings.getSetting(key) !== stored) throw new Error('control_write_failed');
    };
    const deleteSeal = () => {
      if (sealed && !settings.deleteEncryptedCredentialRevision(pendingKey, sealed.revision)) throw new Error('device_delete_failed');
    };
    const removePending = () => {
      deleteSeal();
      const next: CodexControl = control?.active ? { version: 1, active: control.active } : { version: 1 };
      save(next);
      return { status: status(next, access) };
    };
    // Recovery is local even for a corrupt revision or missing keyring.
    if (request.kind === 'disconnect') {
      if (!current.version || current.version !== request.expectedVersion) return conflict;
      db.run('DELETE FROM app_encrypted_credential_revisions WHERE credential_key IN (?, ?, ?)', accessKey, refreshKey, pendingKey);
      save({ version: 1 });
      if (settings.getEncryptedCredentialRevision(accessKey) || settings.getEncryptedCredentialRevision(refreshKey) ||
          settings.getEncryptedCredentialRevision(pendingKey)) throw new Error('disconnect_failed');
      return { status: status({ version: 1 }) };
    }
    if (!valid || wrongSlot) return request.kind === 'status' ? { status: current } : conflict;
    if (pending && pending.deadline <= now) {
      const cleared = removePending();
      if (request.kind === 'status') return cleared;
      if (request.kind === 'inspect' && request.expectedVersion !== current.version) return conflict;
      const attempt = 'checked' in request ? request.checked.attempt :
        'reservation' in request ? request.reservation.attempt : 'attempt' in request ? request.attempt : undefined;
      return pending.attempt === attempt ? { error: 'authorization_expired' } : conflict;
    }
    if (request.kind === 'status') return { status: current };
    const installationId = engineInstallation(stores, env);
    if (!installationId) return unavailable;
    const baseG = control.active?.generation ?? null;
    if (request.kind === 'start') {
      if (current.version !== request.expectedVersion) return conflict;
      if (isQaTarget(env?.CHICKPEA_ENV_TARGET) && !selector) return unavailable;
      if (pending) {
        // Later polls advance nextPollAt, but must not extend the start limit.
        const started = sealed?.createdAt ?? pending.deadline - attemptLifetime;
        if (now < Math.min(started + pending.interval, pending.nextPollAt)) return conflict;
      }
      const attempt = crypto.randomUUID();
      const deadline = now + attemptLifetime;
      deleteSeal();
      save({ ...control, pending: { attempt, baseG, deadline, interval: 5000, nextPollAt: deadline } });
      return { reservation: { installationId, attempt, baseG, deadline } };
    }
    if (!pending) return conflict;
    const { attempt, deadline } = pending;
    const reservation = { installationId, attempt, baseG, deadline };
    if (request.kind === 'inspect') {
      if (request.expectedVersion !== current.version || request.attempt !== attempt || !sealed) return conflict;
      return { checked: { ...reservation, proof: proof(sealed, pending) }, row: sealed, interval: pending.interval };
    }
    const observed = 'reservation' in request ? request.reservation : request.checked;
    if (observed.attempt !== attempt || observed.installationId !== installationId ||
        observed.deadline !== deadline || observed.baseG !== baseG) return conflict;
    const wait = (interval: number) => {
      const nextPollAt = Math.min(deadline, now + interval);
      save({ ...control, pending: { ...pending, interval, nextPollAt } });
      return { waiting: current, nextPollAt, expiresAt: deadline };
    };
    if ('reservation' in request) {
      if (sealed) return conflict;
      if (request.kind === 'abandon') return removePending();
      if (!accepts(request.envelope) || !uuid.test(request.revision) || request.revision === attempt || !positive(request.interval)) return conflict;
      const published = settings.replaceEncryptedCredentialRevisionInTransaction({
        key: pendingKey, expectedRevision: null, contextId: attempt, revision: request.revision, envelope: request.envelope,
      });
      if (!published || published.revision !== request.revision) throw new Error('device_write_failed');
      return wait(request.interval);
    }
    if (!sealed || request.checked.proof !== proof(sealed, pending)) return conflict;
    if (request.kind === 'cancel') return removePending();
    if (!accepts(sealed.envelope)) return conflict;
    if (request.kind === 'poll') {
      if (now < pending.nextPollAt) return { waiting: current, nextPollAt: pending.nextPollAt, expiresAt: deadline };
      // Advance once before I/O. A pending reply resets the interval from receipt.
      pending.nextPollAt = Math.min(deadline, now + Math.max(deviceTimeout, pending.interval));
      save(control);
      return { proceed: true, nextPollAt: pending.nextPollAt };
    }
    // A delayed reply from an earlier poll cannot move a newer poll's
    // clock backwards or reopen an exchange whose outcome is unknown.
    if ('nextPollAt' in request && request.nextPollAt !== pending.nextPollAt) return conflict;
    if (request.kind === 'wait') return wait(pending.interval);
    if (request.kind === 'exchange') {
      // Never make a one-time exchange retryable, even after a lost reply.
      pending.nextPollAt = deadline;
      save(control);
      return { exchange: true };
    }
    if (request.kind !== 'commit') return conflict;
    const { active, access: first, refresh: second } = request;
    const { generation: contextId, revision, expiresAt } = active;
    if (!uuid.test(contextId) || !uuid.test(revision) || contextId === revision || contextId === baseG || revision === control.active?.revision ||
        !positive(expiresAt) || expiresAt <= now || !accepts(first) || !accepts(second) || first.keyId !== second.keyId) return conflict;
    // Observe R here. An in-generation change since start is safe to replace.
    const expectedRevision = control.active?.revision ?? null;
    const put = (key: string, envelope: SlackSecretEnvelope) => {
      const row = settings.replaceEncryptedCredentialRevisionInTransaction({ key, expectedRevision, contextId, revision, envelope });
      if (!row || row.revision !== revision || row.contextId !== contextId) throw new Error('pair_write_failed');
      return row;
    };
    const saved = put(accessKey, first);
    put(refreshKey, second);
    deleteSeal();
    const next = { version: 1, active } as const;
    save(next);
    return { status: status(next, saved) };
  });
}
