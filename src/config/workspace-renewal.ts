import { loadCredentialKeyring } from '../slack/credential-keyring.ts';
import { decryptSlackSecretEnvelope, encryptSlackSecretEnvelope } from '../slack/secret-envelope.ts';
import { refreshCodex } from './codex-protocol.ts';
import { deploymentServesManyInstallations } from './installation-scope.ts';
import { digest } from './codex-record.ts';
import {
  connectionView, loadConnection, matchesBinding, putPart, retireSubscription, sameScope, saveConnection, sealProof, subscriptionPair,
  workspaceRing, workspaceScope, workspaceSealContext, type ConnectionBinding, type ConnectionStore,
} from './workspace-connection-record.ts';

const lifetime = 45_000;
type Outcome = 'renewed' | 'retired' | 'stale' | 'paced' | 'transient' | 'lost' | 'busy' | 'current';

// Renewal is maintenance, never admission. Re-read the live binding after
// waiting and again before a send, including when another caller won.
export async function renewWorkspaceSubscription(store: ConnectionStore, expected: ConnectionBinding,
  send: typeof fetch = fetch, mode: 'due' | 'forced' = 'due'): Promise<Outcome> {
  if (deploymentServesManyInstallations(store.env) || expected.vendor !== 'openai' || expected.method !== 'subscription') return 'stale';
  const live = (electing: boolean) => {
    const c = loadConnection(store, workspaceScope(store, 'openai'));
    const active = c.subscription;
    if (!active || !sameScope(c, expected) || active.generation !== expected.generation ||
        active.revision !== expected.accessRevision) return;
    // Election requires selected authority. Once elected, finish rotating
    // this exact pair even if it has since become the inactive candidate.
    if (electing && !matchesBinding(connectionView(store, c), expected)) return;
    const refresh = subscriptionPair(store, c)?.refresh;
    if (refresh) return { c, active, refresh };
  };
  const winner = store.db.transaction(() => {
    const record = live(true);
    if (!record) return 'stale';
    const { c, active, refresh } = record;
    const { generation, revision, lease, lastAttempt, expiresAt } = active;
    const now = Date.now();
    if (!expiresAt || mode === 'due' && expiresAt > now + 86_400_000) return 'current';
    if (lease) {
      if (lease.generation !== generation || lease.revision !== revision || !lastAttempt ||
          lease.deadline !== lastAttempt + lifetime) return 'stale';
      if (now < lease.deadline + 5000) return 'busy';
    }
    if (lastAttempt && now < lastAttempt + 60_000) return 'paced';
    const operation = { id: crypto.randomUUID(), generation, revision, deadline: now + lifetime };
    active.lease = operation;
    active.lastAttempt = now;
    saveConnection(store, c);
    return { operation, refresh, expiresAt };
  });
  if (typeof winner === 'string') return winner;
  const { operation, expiresAt, refresh } = winner;
  const { generation, revision, deadline } = operation;
  const owned = () => {
    const record = live(false);
    if (record?.active.lease?.id === operation.id && record.active.lease.deadline === deadline &&
        record.active.lease.generation === generation && record.active.lease.revision === revision &&
        digest(record.refresh.envelope) === digest(refresh.envelope)) return record;
  };
  const attempt = async () => {
    const ring = loadCredentialKeyring(store.env);
    const renewal = workspaceRing(ring, 'refresh', store.env);
    const fields = await decryptSlackSecretEnvelope(renewal,
      workspaceSealContext(expected, 'refresh', generation, revision), refresh.envelope);
    const { accountId, refreshToken } = fields;
    if (!accountId || !refreshToken || fields.expiresAt !== String(expiresAt) || Object.keys(fields).length !== 3 ||
        !/^[\w-]{1,128}$/.test(accountId) || accountId === 'synthetic-account' ||
        !store.db.transaction(owned) || Date.now() >= deadline) return { outcome: 'transient' } as const;
    const result = await refreshCodex(send, deadline, accountId, refreshToken);
    if ('outcome' in result) return result;
    const next = result.access ? crypto.randomUUID() : revision;
    const expiry = result.access?.expiresAt ?? expiresAt;
    const common = { accountId, expiresAt: String(expiry) };
    const access = result.access && await encryptSlackSecretEnvelope(workspaceRing(ring, 'access', store.env),
      workspaceSealContext(expected, 'access', generation, next), { ...common, accessToken: result.access.accessToken });
    const rotated = await encryptSlackSecretEnvelope(renewal, workspaceSealContext(expected, 'refresh', generation, next),
      { ...common, refreshToken: result.refreshToken });
    return { next, expiry, access, rotated };
  };
  const answer = await attempt().catch(() => ({ outcome: 'lost' } as const));
  const commit = (result: typeof answer) => store.db.transaction((): Outcome => {
    const record = owned();
    if (!record) return 'stale';
    const { c, active } = record;
    delete active.lease;
    if ('outcome' in result) {
      if (result.outcome === 'retired') retireSubscription(store, c);
      else saveConnection(store, c);
      return result.outcome;
    }
    const { next, expiry, access, rotated } = result;
    if (access) {
      putPart(store, 'openai', 'access', generation, next, access, revision);
      active.revision = next;
      active.expiresAt = expiry;
      active.accessProof = sealProof(c, 'access', generation, next, expiry, access);
    }
    putPart(store, 'openai', 'refresh', generation, next, rotated, revision);
    active.refreshProof = sealProof(c, 'refresh', generation, next, expiry, rotated);
    saveConnection(store, c);
    return 'renewed';
  });
  // Retry local transactions only, never the vendor request.
  for (let i = 0; i < 3; i++) {
    try { return commit(answer); } catch { /* rolled back */ }
  }
  return commit({ outcome: 'lost' });
}
