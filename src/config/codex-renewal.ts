import { opaqueTurnRef } from '../observability/runtime-latency.ts';
import type { EngineMember } from '../sandbox/native/engine-contract.ts';
import { decryptSlackSecretEnvelope, encryptSlackSecretEnvelope } from '../slack/secret-envelope.ts';
import { loadWorkerCredentialKeyring } from '../slack/worker-credential-keyring.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import { codexMemberSelector } from './agent-funding-read.ts';
import { clearCodexConnection, replaceCodexPair, saveCodexControl } from './codex-connection.ts';
import { refreshCodex, type RefreshFailure } from './codex-protocol.ts';
import { codexPair, digest, matches, parse, positive, uuid } from './codex-record.ts';
import type { ScopedEngineDecision } from './engine-authority.ts';
import { engineInstallation, engineKeyring } from './engine-credential.ts';
import { CODEX_REFRESH_PREFIX, CODEX_STATE_PREFIX } from './engine-credential-keys.ts';
import type { PlatformEnv } from './state-backend.ts';

export type RenewalOptions = { fetch?: typeof fetch; waitUntil?(task: Promise<void>): void };
type RenewalOperation = {
  id: string; generation: string; revision: string; deadline: number;
};
export type RenewalState = {
  operation?: RenewalOperation;
  lastAttempt?: number;
};
type Member = Extract<EngineMember, { expiresAt: number }>;
type Check = () => ScopedEngineDecision;
const limit = 45_000;
const fullTurn = 165 * 60_000;
type Outcome = RefreshFailure | { outcome: 'transient'; class: 'unsent' } |
  { outcome: 'renewed' | 'paced' | 'waited' | 'proceeded_on_current' | 'stale' };

// Only a wake-up optimization. A new state owner can recover from the record alone.
const running = new Map<string, Promise<void>>();

function elect(stores: TagStateStores, decide: Check, claimBy: number) {
  const { settings, config: { db } } = stores;
  return db.transaction(() => {
    const decision = decide();
    if (typeof decision !== 'object' || decision.kind !== 'member' || !('expiresAt' in decision.member)) return;
    const member = decision.member;
    const owner = member.scope.membershipId;
    const control = parse(settings.getSetting(CODEX_STATE_PREFIX + owner));
    const active = control?.active;
    const now = Date.now();
    if (!active || now >= claimBy - 2000 || active.expiresAt > now + 86_400_000) return;
    const { generation, revision, operation, lastAttempt } = active;
    if (lastAttempt !== undefined && !positive(lastAttempt)) return;
    if (operation) {
      if (operation.generation !== generation || operation.revision !== revision || !uuid.test(operation.id) ||
          !lastAttempt || operation.deadline !== lastAttempt + limit) return;
      // Leave time for a response at the deadline to seal and commit.
      if (now < operation.deadline + 5000) return { operation, proceed: active.expiresAt > now + fullTurn };
    }
    // Even a crash or an ambiguous send only delays the next attempt.
    if (lastAttempt && now < lastAttempt + 60_000) return 'paced' as const;
    const row = settings.getEncryptedCredentialRevision(CODEX_REFRESH_PREFIX + owner);
    if (!row || !matches(row, active, true) || row.envelope.keyId !== member.envelope.keyId) return;
    const next = { id: crypto.randomUUID(), generation, revision, deadline: now + limit };
    active.lastAttempt = now;
    active.operation = next;
    saveCodexControl(settings, owner, control);
    return { operation: next, member, envelope: row.envelope };
  });
}

type Winner = Extract<NonNullable<ReturnType<typeof elect>>, { member: Member }>;

async function rotate(stores: TagStateStores, env: PlatformEnv, decide: Check, winner: Winner, send: typeof fetch): Promise<Outcome> {
  const { operation, member, envelope } = winner;
  const { generation, revision, deadline } = operation;
  const { membershipId: owner, installationId } = member.scope;
  const { settings, config: { db } } = stores;
  const current = () => {
    const control = parse(settings.getSetting(CODEX_STATE_PREFIX + owner));
    const active = control?.active;
    if (!active || active.generation !== generation || active.revision !== revision ||
        active.operation?.id !== operation.id || codexMemberSelector(env) !== envelope.keyId ||
        engineInstallation(stores, env) !== installationId || !codexPair(db, owner, envelope.keyId)) return;
    return { control, active };
  };
  const context = (appId: string, revision: string) => ({
    purpose: 'engine_subscription', identityClass: 'workspace_installation', identityId: installationId,
    teamId: owner, deploymentId: generation, revision, appId,
  } as const);
  const open = async () => {
    const ring = engineKeyring(loadWorkerCredentialKeyring(env), env);
    const stored = await decryptSlackSecretEnvelope(ring, context('codex-refresh', revision), envelope);
    return { ring, stored };
  };
  const attempt = async () => {
    const unsent = { outcome: 'transient', class: 'unsent' } as const;
    const credentials = await open().catch(() => undefined);
    if (!credentials) return unsent;
    const { ring, stored } = credentials;
    const { accountId, refreshToken } = stored;
    if (!refreshToken || !accountId || !/^[\w-]{1,128}$/.test(accountId) || accountId === 'synthetic-account' ||
        stored.expiresAt !== String(member.expiresAt) || Object.keys(stored).length !== 3) return unsent;
    const allowed = db.transaction(() => {
      const decision = decide();
      return typeof decision === 'object' && decision.kind === 'member' && decision.member.contextId === generation &&
        decision.member.revision === revision && current();
    });
    if (!allowed || Date.now() >= deadline) return unsent;
    const result = await refreshCodex(send, deadline, accountId, refreshToken);
    if ('outcome' in result) return result;
    // A refresh-only response leaves the access seal and its authenticated
    // revision intact. Main never has to open access to store a new refresh.
    const next = result.access ? crypto.randomUUID() : revision;
    const expiresAt = result.access?.expiresAt ?? member.expiresAt;
    const common = { accountId, expiresAt: String(expiresAt) };
    const access = result.access && await encryptSlackSecretEnvelope(ring, context('codex', next),
      { ...common, accessToken: result.access.accessToken });
    const refresh = await encryptSlackSecretEnvelope(ring, context('codex-refresh', next),
      { ...common, refreshToken: result.refreshToken });
    return { access, refresh, revision: next, expiresAt };
  };
  const answer = await attempt().catch(() => ({ outcome: 'lost' } as const));
  const commit = (result: typeof answer): Outcome => db.transaction((): Outcome => {
    const live = current();
    if (!live) return { outcome: 'stale' };
    const { control, active } = live;
    if ('outcome' in result && result.outcome === 'retired') {
      clearCodexConnection(db, settings, owner);
      return result;
    }
    delete active.operation;
    if (!('outcome' in result)) {
      const { access, refresh, revision: next, expiresAt } = result;
      if (access) {
        control.active = { generation, revision: next, expiresAt, lastAttempt: active.lastAttempt,
          accessProof: digest(expiresAt, access.nonce, access.ciphertext) };
        replaceCodexPair(settings, owner, revision, control.active, access, refresh);
      } else {
        const row = settings.replaceEncryptedCredentialRevisionInTransaction({
          key: CODEX_REFRESH_PREFIX + owner, expectedRevision: revision, revision, contextId: generation, envelope: refresh,
        });
        if (!row || row.envelope.ciphertext !== refresh.ciphertext || row.envelope.nonce !== refresh.nonce) {
          throw new Error('refresh_write_failed');
        }
      }
    }
    saveCodexControl(settings, owner, control);
    return 'outcome' in result ? result : { outcome: 'renewed' };
  });
  // Retry the same sealed values locally. Each transaction checks ownership
  // anew. Even the cleanup after three failed writes must lose to a new owner.
  for (let i = 0; i < 3; i++) {
    try { return commit(answer); }
    catch { /* The transaction rolled back. */ }
  }
  return commit({ outcome: 'lost' });
}

async function wait(operation: RenewalOperation, claimBy: number) {
  const ms = Math.min(claimBy - 2000, operation.deadline) - Date.now();
  if (ms <= 0) return;
  const timeout = Promise.withResolvers<void>();
  const timer = setTimeout(timeout.resolve, ms);
  try {
    await Promise.race([running.get(operation.id) ?? timeout.promise, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

export async function renewAtStart(stores: TagStateStores, env: PlatformEnv, decide: Check, claimBy: number,
  options: RenewalOptions, turnJobId: string): Promise<ScopedEngineDecision> {
  const record = (result: Outcome) => {
    console.info({ event: 'chickpea.native_engine.renewal', turnRef: opaqueTurnRef(turnJobId), outcome: result.outcome,
      ...('class' in result ? { class: result.class } : {}) });
  };
  const election = elect(stores, decide, claimBy);
  if (election === 'paced') record({ outcome: 'paced' });
  else if (election) {
    const { operation } = election;
    if (election.member) {
      const task = rotate(stores, env, decide, election, options.fetch ?? fetch)
        .then(record, () => record({ outcome: 'lost' })).finally(() => { running.delete(operation.id); });
      running.set(operation.id, task);
      options.waitUntil?.(task);
      await wait(operation, claimBy);
    } else if (election.proceed) record({ outcome: 'proceeded_on_current' });
    else {
      await wait(operation, claimBy);
      record({ outcome: 'waited' });
    }
  } else record({ outcome: 'stale' });
  // A result is never authority. Recheck the live job, stop, identity, route
  // and current pair, stamping the decision only after the wait.
  const decision = stores.config.db.transaction(decide);
  if (Date.now() >= claimBy) return 'turn_ended';
  if (typeof decision === 'object' && decision.kind === 'member' && 'expiresAt' in decision.member &&
      decision.member.expiresAt <= decision.member.authorizedAt + 300_000) return 'route_changed';
  return decision;
}
