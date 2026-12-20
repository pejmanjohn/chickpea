import type { EngineMember } from '../sandbox/native/engine-contract.ts';
import { decryptSlackSecretEnvelope, encryptSlackSecretEnvelope } from '../slack/secret-envelope.ts';
import { loadWorkerCredentialKeyring } from '../slack/worker-credential-keyring.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import { codexMemberSelector } from './agent-funding-read.ts';
import { clearCodexConnection, replaceCodexPair, saveCodexControl } from './codex-connection.ts';
import { refreshCodex } from './codex-protocol.ts';
import { codexPair, digest, matches, parse, positive, uuid } from './codex-record.ts';
import type { ScopedEngineDecision } from './engine-authority.ts';
import { engineInstallation, engineKeyring } from './engine-credential.ts';
import { CODEX_REFRESH_PREFIX, CODEX_STATE_PREFIX } from './engine-credential-keys.ts';
import type { PlatformEnv } from './state-backend.ts';

export type RenewalOptions = { fetch?: typeof fetch; waitUntil?(task: Promise<void>): void };
type RenewalOperation = {
  id: string; generation: string; revision: string; deadline: number; resend: boolean;
};
export type RenewalState = {
  operation?: RenewalOperation;
  lastAttempt?: number;
  recovery?: 'lost' | 'transport' | 'exhausted';
};
type Member = Extract<EngineMember, { expiresAt: number }>;
type Check = () => ScopedEngineDecision;
const limit = 45_000;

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
          typeof operation.resend !== 'boolean' || !lastAttempt || operation.deadline !== lastAttempt + limit) return;
      if (now < operation.deadline) return { operation };
      if (operation.resend) {
        clearCodexConnection(db, settings, owner);
        return;
      }
    } else if (active.recovery === 'exhausted') {
      // A transient refusal on the sole resend leaves usable access alone.
      if (active.expiresAt <= now) clearCodexConnection(db, settings, owner);
      return;
    } else if (lastAttempt && now < lastAttempt + (active.recovery === 'lost' ? limit : 60_000)) return;
    const row = settings.getEncryptedCredentialRevision(CODEX_REFRESH_PREFIX + owner);
    if (!row || !matches(row, active, true) || row.envelope.keyId !== member.envelope.keyId) return;
    const next = { id: crypto.randomUUID(), generation, revision, deadline: now + limit, resend: !!operation || !!active.recovery };
    active.lastAttempt = now;
    active.operation = next;
    saveCodexControl(settings, owner, control);
    return { operation: next, member, envelope: row.envelope };
  });
}

type Winner = Extract<NonNullable<ReturnType<typeof elect>>, { member: Member }>;

async function rotate(stores: TagStateStores, env: PlatformEnv, decide: Check, winner: Winner, send: typeof fetch) {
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
    const credentials = await open().catch(() => undefined);
    if (!credentials) return 'unsent' as const;
    const { ring, stored } = credentials;
    const { accountId, refreshToken } = stored;
    if (!refreshToken || !accountId || !/^[\w-]{1,128}$/.test(accountId) || accountId === 'synthetic-account' ||
        stored.expiresAt !== String(member.expiresAt) || Object.keys(stored).length !== 3) return 'unsent' as const;
    const allowed = db.transaction(() => {
      const decision = decide();
      return typeof decision === 'object' && decision.kind === 'member' && decision.member.contextId === generation &&
        decision.member.revision === revision && current();
    });
    if (!allowed || Date.now() >= deadline) return 'unsent' as const;
    const result = await refreshCodex(send, deadline, accountId, refreshToken);
    if (typeof result === 'string') return result;
    // A failed seal or storage write after rotation must leave the operation
    // recoverable. Never retry the network from this invocation.
    const next = crypto.randomUUID();
    const common = { accountId, expiresAt: String(result.expiresAt) };
    const access = await encryptSlackSecretEnvelope(ring, context('codex', next), { ...common, accessToken: result.accessToken });
    const refresh = await encryptSlackSecretEnvelope(ring, context('codex-refresh', next), { ...common, refreshToken: result.refreshToken });
    return { access, refresh, revision: next, expiresAt: result.expiresAt };
  };
  const answer = await attempt();
  db.transaction(() => {
    const live = current();
    if (!live) return;
    const { control, active } = live;
    const lost = answer === 'lost' || answer === 'transport';
    if (answer === 'terminal' || (operation.resend && lost)) {
      clearCodexConnection(db, settings, owner);
      return;
    }
    if (typeof answer === 'string') {
      delete active.operation;
      if (lost) active.recovery = answer;
      else if (operation.resend) active.recovery = answer === 'unsent' ? 'transport' : 'exhausted';
    } else {
      const { access, refresh, revision: next, expiresAt } = answer;
      control.active = { generation, revision: next, expiresAt,
        accessProof: digest(expiresAt, access.nonce, access.ciphertext) };
      replaceCodexPair(settings, owner, revision, control.active, access, refresh);
    }
    saveCodexControl(settings, owner, control);
  });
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
  options: RenewalOptions): Promise<ScopedEngineDecision> {
  const election = elect(stores, decide, claimBy);
  if (election) {
    const { operation } = election;
    if (election.member) {
      const task = rotate(stores, env, decide, election, options.fetch ?? fetch)
        .catch(() => {}).finally(() => { running.delete(operation.id); });
      running.set(operation.id, task);
      options.waitUntil?.(task);
    }
    await wait(operation, claimBy);
  }
  // A result is never authority. Recheck the live job, stop, identity, route
  // and current pair, stamping the decision only after the wait.
  const decision = stores.config.db.transaction(decide);
  if (Date.now() >= claimBy) return 'turn_ended';
  if (typeof decision === 'object' && decision.kind === 'member' && 'expiresAt' in decision.member &&
      decision.member.expiresAt <= decision.member.authorizedAt + 300_000) return 'route_changed';
  return decision;
}
