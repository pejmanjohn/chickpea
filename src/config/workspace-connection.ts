import { CoreError } from '../core-error.ts';
import { isDeepStrictEqual } from 'node:util';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { permissionForRole } from '../auth/permissions.ts';
import { InstallationBindingLogic } from '../identity/installation-binding.ts';
import { membershipAccessIsActive } from '../identity/access.ts';
import { loadCredentialKeyring } from '../slack/credential-keyring.ts';
import { decryptSlackSecretEnvelope, encryptSlackSecretEnvelope, type SlackSecretEnvelope } from '../slack/secret-envelope.ts';
import { AuthorizationFailed, exchangeDevice, pollDevice, requestDevice, verificationUri } from './codex-protocol.ts';
import { digest, uuid, validSeal } from './codex-record.ts';
import { validClaudeToken } from './engine-credential.ts';
import type { PlatformEnv } from './state-backend.ts';
import { engineEnrolled, subscriptionEngines, workspaceSubscriptionEnabled } from './installation-admission.ts';
import { subscriptionFunding } from './platform-funding.ts';
import { HOSTED_KEY_VERSION, workspaceStateKey } from './workspace-credential-keys.ts';
import { deploymentServesManyInstallations, requireInstallationScope } from './installation-scope.ts';
import {
  baseGeneration, connectionView, credential, emptyConnection, keyCandidate, loadConnection, putPart, removePart, sameScope,
  saveConnection, sealProof, setting, workspaceRing, workspaceScope, workspaceSealContext,
  type Connection, type ConnectionScope, type ConnectionStore, type Vendor,
} from './workspace-connection-record.ts';

type Actor = { membershipId: string; userId: string; organizationId: string; session: string; installationId: string | null };
export type ConnectionAction = { actor: Actor; vendor: Vendor } & (
  | { kind: 'status' }
  | ({ expectedRevision: string | null } & (
    | { kind: 'prepare' | 'disconnect' | 'start' }
    | { kind: 'connect'; scope: ConnectionScope; revision: string; envelope: SlackSecretEnvelope }
    | { kind: 'select'; method: 'api_key' | 'subscription' }
    | { kind: 'poll' | 'cancel' | 'complete'; attemptId: string }
  ))
);
// Better Auth owns browser sessions outside the installation database. Carry
// its per-request decision to the state owner, bound to the exact action.
// The owner checks this short-lived proof and the current directory together.
export type ConnectionRequest = { action: ConnectionAction; authenticatedAt: number; proof: string };
export function attestConnectionAction(env: PlatformEnv, action: ConnectionAction, authenticatedAt = Date.now()): ConnectionRequest {
  const ring = loadCredentialKeyring(env);
  const proof = createHmac('sha256', workspaceStateKey(ring, 'browser-assertion', env))
    .update(JSON.stringify(['workspace-connection-request-v1', authenticatedAt, action])).digest('hex');
  return { action, authenticatedAt, proof };
}

type Failure = 'forbidden' | 'conflict' | 'unavailable' | 'authorization_expired' | 'authorization_failed';
export type ConnectionResult =
  | { error: Failure }
  | { scope: ConnectionScope }
  | { status: {
    method: Connection['method']; revision: string | null; state: ReturnType<typeof connectionView>['state'];
    subscriptionConnected: boolean; pending: boolean; ready?: boolean; nextPollAt?: number; expiresAt?: number;
    attemptId?: string; userCode?: string; verificationUri?: string;
  } };

class Refused extends CoreError {
  constructor(readonly code: Failure) { super(code); }
}

export function leavesSubscription(action: ConnectionAction) {
  return action.kind === 'disconnect' || action.kind === 'select' && action.method === 'api_key';
}

function authorize(store: ConnectionStore, { action, proof, authenticatedAt }: ConnectionRequest) {
  const { actor, vendor } = action;
  const hosted = deploymentServesManyInstallations(store.env);
  if (hosted && !leavesSubscription(action) &&
      !engineEnrolled(store.env, { engine: subscriptionEngines[vendor] })) throw new Refused('forbidden');
  const age = Date.now() - authenticatedAt;
  if (!Number.isSafeInteger(age) || age < -1000 || age >= 30_000 || !/^[a-f0-9]{64}$/.test(proof) ||
      !timingSafeEqual(Buffer.from(proof), Buffer.from(attestConnectionAction(store.env, action, authenticatedAt).proof))) {
    throw new Refused('forbidden');
  }
  if (hosted) {
    const bound = InstallationBindingLogic.read(store.db);
    if (!bound || bound.installationId !== actor.installationId || bound.organizationId !== actor.organizationId) {
      throw new Refused('forbidden');
    }
  }
  const { identity } = store;
  const member = identity.getMembership(actor.membershipId);
  if (!member || member.organizationId !== actor.organizationId || member.userId !== actor.userId ||
      identity.getOrganization()?.id !== member.organizationId || !permissionForRole(member.role).has('admin.configure') ||
      !membershipAccessIsActive(member, identity.getMembershipAccessOverlay(member.id)) ||
      !/^[a-f0-9]{64}$/.test(actor.session) ||
      actor.installationId !== (requireInstallationScope(store.env)?.installationId ?? null)) throw new Refused('forbidden');
  try { return workspaceScope(store, vendor); } catch { throw new Refused('forbidden'); }
}

export function intakeContext(scope: ConnectionScope, session: string, expected: string | null, revision: string) {
  return workspaceSealContext(scope, 'pending', digest('intake', session, expected), revision);
}

type Pending = NonNullable<Connection['pending']>;
export async function workspaceConnection(store: ConnectionStore, assertion: ConnectionRequest, send: typeof fetch = fetch):
Promise<ConnectionResult> {
  try {
    const request = assertion.action;
    const { vendor, actor, kind } = request;
    const hosted = deploymentServesManyInstallations(store.env);
    const requireEnrollment = async () => {
      if (!await workspaceSubscriptionEnabled(store.env, vendor)) throw new Refused('forbidden');
    };
    // Only an authenticated owner may inspect a stored choice after revocation.
    // Never let absence of a control turn this into first-time key selection.
    const leaving = hosted && leavesSubscription(request);
    if (hosted && !leaving) await requireEnrollment();
    const scope = authorize(store, assertion);
    const storedExit = () => store.settings.getSetting(setting(vendor)) !== undefined;
    if (leaving && !storedExit()) await requireEnrollment();
    // Status is hidden once enrollment ends, so the owner cannot learn the
    // revision. Removal alone may omit it then. A key choice still needs it.
    const blind = leaving && request.kind === 'disconnect' && request.expectedRevision === null && storedExit() &&
      !await workspaceSubscriptionEnabled(store.env, vendor);
    const session = digest(scope, actor.membershipId, actor.userId, actor.session);
    let expected = request.kind === 'status' ? null : request.expectedRevision;
    const transaction = <T>(action: (c: Connection) => T): T => {
      const cleaned = Symbol('expired');
      const result = store.db.transaction(() => {
        if (!sameScope(scope, authorize(store, assertion))) throw new Refused('forbidden');
        if (leaving && !storedExit() && !engineEnrolled(store.env, { engine: subscriptionEngines[vendor] })) throw new Refused('forbidden');
        let expired: string | undefined;
        const c = loadConnection(store, scope, id => { expired = id; });
        if (hosted && c.damaged) {
          // Status cannot expose a repair revision. An explicit null can
          // discard damaged local rows only, never a healthy replacement.
          if (kind !== 'disconnect') throw new Refused('forbidden');
          if (expected !== null && expected !== c.revision) throw new Refused('conflict');
          return action(c);
        }
        const enrolled = engineEnrolled(store.env, { engine: subscriptionEngines[vendor] });
        if (blind && !enrolled) return action(c);
        // An old control with no method is no choice. Never let it become a first one.
        if (leaving && kind === 'select' && !c.revision && !enrolled) throw new Refused('forbidden');
        // Commit expiry cleanup even when refusing the expired or stale action.
        if (kind !== 'status' && c.revision !== expected) return new Refused('conflict');
        if (expired && 'attemptId' in request && expired === request.attemptId) return new Refused('authorization_expired');
        // A following action can still roll back. Commit cleanup first,
        // then reauthorize and compare a fresh snapshot for that action.
        if (expired && kind !== 'status') return cleaned;
        if (!c.damaged || kind === 'status' || kind === 'prepare' || kind === 'disconnect') return action(c);
        if (kind !== 'start' && kind !== 'connect' &&
            !(request.kind === 'select' && request.method === 'api_key')) return new Refused('conflict');
        for (const part of ['access', 'refresh', 'pending'] as const) removePart(store, vendor, part);
        // A failed or cancelled device repair must still block the key.
        // Keep the subscription unavailable until a choice or Disconnect.
        expected = crypto.randomUUID();
        return action({ ...emptyConnection(scope, expected), method: 'subscription' });
      });
      if (result === cleaned) return transaction(action);
      if (result instanceof Refused) throw result;
      return result;
    };
    const status = (c: Connection): ConnectionResult => {
      const { method, revision, state } = connectionView(store, c);
      const subscriptionConnected = !!c.subscription && (method === 'subscription'
        ? state === 'active' : connectionView(store, { ...c, method: 'subscription' }).usable);
      return { status: { method, revision, state, subscriptionConnected, pending: !!c.pending, ...(c.pending && { attemptId: c.pending.attemptId }) } };
    };
    const save = (c: Connection) => {
      saveConnection(store, c);
      return status(c);
    };
    const clearPending = (c: Connection) => {
      removePart(store, vendor, 'pending');
      delete c.pending;
    };
    const select = (c: Connection, method: NonNullable<Connection['method']>) => {
      clearPending(c);
      c.method = method;
      c.revision = crypto.randomUUID();
      delete c.retired;
      if (method === 'api_key') {
        const key = keyCandidate(store, scope);
        if (!key) throw new Refused('conflict');
        c.key = key;
      } else delete c.key;
      return save(c);
    };
    if (kind === 'status') return transaction(status);
    if (kind === 'disconnect') return transaction(() => {
      for (const part of ['access', 'refresh', 'pending'] as const) removePart(store, vendor, part);
      return save(emptyConnection(scope, null));
    });
    if (hosted && (kind === 'connect' || kind === 'select' && request.method === 'subscription' ||
        vendor === 'openai' && (kind === 'start' || kind === 'poll' || kind === 'complete'))) {
      const funding = await subscriptionFunding(store.env);
      await requireEnrollment();
      if (funding !== 'customer') throw new Refused(funding === 'platform' ? 'conflict' : 'unavailable');
    }
    if (kind === 'select') return transaction(c => {
      if (request.method === 'api_key') {
        if (c.key && isDeepStrictEqual(c.key, keyCandidate(store, scope))) return status(c);
      } else if (request.method === 'subscription') {
        if (!c.subscription || !connectionView(store, { ...c, method: 'subscription' }).usable) throw new Refused('conflict');
        if (c.method === 'subscription') return status(c);
      } else throw new Refused('conflict');
      return select(c, request.method);
    });

    const ring = loadCredentialKeyring(store.env);
    const pendingRing = workspaceRing(ring, 'pending', store.env);
    const activate = async (fields: Record<string, string>, pending?: Pending) => {
      const generation = crypto.randomUUID();
      const revision = crypto.randomUUID();
      const expiresAt = vendor === 'openai' ? Number(fields.expiresAt) : null;
      const common = { accountId: fields.accountId!, expiresAt: String(expiresAt) };
      const seal = (part: 'access' | 'refresh', value: Record<string, string>) =>
        encryptSlackSecretEnvelope(workspaceRing(ring, part, store.env), workspaceSealContext(scope, part, generation, revision), value);
      const access = await seal('access', vendor === 'anthropic' ? { token: fields.token! } : { ...common, accessToken: fields.accessToken! });
      const refresh = vendor === 'openai' ? await seal('refresh', { ...common, refreshToken: fields.refreshToken! }) : undefined;
      if (hosted) await requireEnrollment();
      return transaction(c => {
        if (pending) compare(c, pending);
        if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) throw new Refused('authorization_expired');
        const prior = c.subscription?.revision ?? null;
        putPart(store, vendor, 'access', generation, revision, access, prior);
        if (refresh) putPart(store, vendor, 'refresh', generation, revision, refresh, prior);
        c.subscription = { ...(hosted && { keyVersion: HOSTED_KEY_VERSION }), generation, revision, expiresAt,
          accessProof: sealProof(scope, 'access', generation, revision, expiresAt, access),
          ...(refresh && { refreshProof: sealProof(scope, 'refresh', generation, revision, expiresAt, refresh) }) };
        return select(c, 'subscription');
      });
    };
    if (vendor === 'anthropic') {
      if (kind === 'prepare') return transaction(() => ({ scope }));
      if (kind !== 'connect' || !sameScope(scope, request.scope) || !uuid.test(request.revision) ||
          !validSeal(request.envelope)) throw new Refused('conflict');
      // The assertion key and pending key share the hosted derivation version.
      // No incoming field may choose another version or an unknown slot.
      if (hosted && !Object.hasOwn(pendingRing.keys, request.envelope.keyId)) throw new Refused('conflict');
      // Check the live scope, control version and revision before opening intake,
      // then compare them again at commit after both asynchronous operations.
      if (hosted) transaction(() => undefined);
      const fields = await decryptSlackSecretEnvelope(pendingRing,
        intakeContext(scope, actor.session, request.expectedRevision, request.revision), request.envelope);
      if (hosted) await requireEnrollment();
      if (!validClaudeToken(fields.token)) throw new Refused('conflict');
      return await activate(fields);
    }

    function compare(c: Connection, p: Pending) {
      if (p.session !== session || !isDeepStrictEqual(c.pending, p) ||
          (!c.retired && p.baseG !== baseGeneration(store, c))) throw new Refused('conflict');
      if (p.deadline <= Date.now()) throw new Refused('authorization_expired');
      if (p.seal) {
        const row = store.settings.getEncryptedCredentialRevision(credential(vendor, 'pending'));
        if (!row || digest(row.revision, row.envelope) !== p.seal) throw new Refused('conflict');
      }
    }

    const publish = async (p: Pending, phase: 'waiting' | 'ready', fields: Record<string, string>, interval: number) => {
      const revision = crypto.randomUUID();
      const envelope = await encryptSlackSecretEnvelope(pendingRing, workspaceSealContext(scope, 'pending', p.attemptId, revision),
        { ...fields, session, base: p.baseG ?? 'none', phase, deadline: String(p.deadline) });
      return transaction(c => {
        compare(c, p);
        const old = store.settings.getEncryptedCredentialRevision(credential(vendor, 'pending'));
        putPart(store, vendor, 'pending', p.attemptId, revision, envelope, old?.revision ?? null);
        const nextPollAt = Math.min(Date.now() + interval, p.deadline);
        c.pending = { ...p, interval, nextPollAt, seal: digest(revision, envelope), phase };
        const result = save(c);
        if ('status' in result) Object.assign(result.status, phase === 'ready' ? { ready: true } :
          { attemptId: p.attemptId, userCode: fields.userCode, verificationUri, nextPollAt, expiresAt: p.deadline });
        return result;
      });
    };
    const abandon = (p: Pending) => transaction(c => { compare(c, p); clearPending(c); return save(c); });
    if (kind === 'start') {
      const p = transaction(c => {
        const now = Date.now();
        if (c.pending && c.pending.deadline > now) throw new Refused('conflict');
        clearPending(c);
        const deadline = now + 900_000;
        c.pending = { attemptId: crypto.randomUUID(), baseG: baseGeneration(store, c), session, deadline, interval: 5000,
          nextPollAt: deadline, operation: crypto.randomUUID(), phase: 'starting' };
        saveConnection(store, c);
        return c.pending;
      });
      try {
        const { deviceAuthId, userCode, interval } = await requestDevice(send, p.deadline);
        return await publish(p, 'waiting', { deviceAuthId, userCode }, interval);
      } catch (error) {
        abandon(p);
        throw error;
      }
    }
    if (kind !== 'cancel' && kind !== 'poll' && kind !== 'complete') throw new Refused('conflict');
    const inspected = transaction(c => {
      const p = c.pending;
      if (!p || p.attemptId !== request.attemptId) throw new Refused('conflict');
      if (kind === 'cancel') { clearPending(c); return { result: save(c) }; }
      if (p.session !== session) throw new Refused('forbidden');
      compare(c, p);
      const row = store.settings.getEncryptedCredentialRevision(credential(vendor, 'pending'));
      if (!row || row.contextId !== p.attemptId) throw new Refused('conflict');
      if (kind === 'complete') {
        if (p.phase !== 'ready') throw new Refused('conflict');
      } else {
        if (p.phase === 'ready') {
          const result = status(c);
          if ('status' in result) result.status.ready = true;
          return { result };
        }
        if (p.phase === 'exchanging') throw new Refused('conflict');
        if (p.nextPollAt > Date.now()) {
          const result = status(c);
          if ('status' in result) result.status.nextPollAt = p.nextPollAt;
          return { result };
        }
        p.phase = 'polling';
        p.operation = crypto.randomUUID();
        p.nextPollAt = Math.min(p.deadline, Date.now() + Math.max(10_000, p.interval));
        saveConnection(store, c);
      }
      return { row, p };
    });
    if ('result' in inspected) return inspected.result!;
    const { p, row } = inspected;
    const fields = await decryptSlackSecretEnvelope(pendingRing, workspaceSealContext(scope, 'pending', p.attemptId, row.revision), row.envelope);
    if (fields.session !== session || fields.base !== (p.baseG ?? 'none') || fields.deadline !== String(p.deadline) ||
        fields.phase !== (kind === 'complete' ? 'ready' : 'waiting')) throw new Refused('conflict');
    if (kind === 'complete') return await activate(fields, p);
    transaction(c => compare(c, p));
    const grant = await pollDevice(send, p.nextPollAt, fields.deviceAuthId!, fields.userCode!).catch(error => {
      if (error instanceof AuthorizationFailed) { abandon(p); throw error; }
      return undefined;
    });
    if (!grant) return transaction(c => {
      compare(c, p);
      const nextPollAt = Math.min(Date.now() + p.interval, p.deadline);
      c.pending = { ...p, phase: 'waiting', nextPollAt };
      const result = save(c);
      if ('status' in result) result.status.nextPollAt = nextPollAt;
      return result;
    });
    // Never replay an exchange with an uncertain outcome.
    const exchanging = transaction(c => {
      compare(c, p);
      c.pending = { ...p, phase: 'exchanging' };
      saveConnection(store, c);
      return c.pending;
    });
    try {
      const pair = await exchangeDevice(send, p.deadline, grant);
      return await publish(exchanging, 'ready', { ...pair, expiresAt: String(pair.expiresAt) }, p.interval);
    } catch (error) {
      abandon(exchanging);
      throw error;
    }
  } catch (error) {
    return { error: error instanceof Refused ? error.code : error instanceof AuthorizationFailed ? 'authorization_failed' : 'unavailable' };
  }
}
