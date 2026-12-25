import { engineLog, submissionFields } from '../observability/engine-log.ts';
import { opaqueTurnRef } from '../observability/runtime-latency.ts';
import { sourceGeneration } from '../sandbox/native/engine-source-contract.ts';
import { loadCredentialKeyring } from '../slack/credential-keyring.ts';
import { decryptSlackSecretEnvelope, encryptSlackSecretEnvelope } from '../slack/secret-envelope.ts';
import { refreshCodex } from './codex-protocol.ts';
import { digest } from './codex-record.ts';
import {
  readWorkspaceConnection, sameConnectionGeneration, type ConnectionView,
  connectionView, loadConnection, matchesBinding, putPart, retireSubscription, sameScope, saveConnection, sealProof, subscriptionPair,
  workspaceRing, workspaceScope, workspaceSealContext, type ConnectionBinding, type ConnectionStore,
} from './workspace-connection-record.ts';

export type RenewalOptions = { fetch?: typeof fetch; waitUntil?(task: Promise<void>): void };
type RenewalOutcome = Awaited<ReturnType<typeof renewWorkspaceSubscription>>;
const running = new Map<string, Promise<RenewalOutcome>>();

export function identity(view: ConnectionView) {
  return { installationId: view.installationId, workspaceId: view.workspaceId, ref: view.ref!, provider: view.vendor,
    generation: view.generation!, selectionRevision: view.revision!, revision: view.accessRevision! };
}

function logRenewal(outcome: RenewalOutcome | 'waited' | 'proceeded_on_current', turnJobId?: string, submissionId?: string) {
  engineLog('info', { ...submissionFields(submissionId), event: 'chickpea.native_engine.renewal', outcome, ...(turnJobId && { turnRef: opaqueTurnRef(turnJobId) }) });
}

export function renew(store: ConnectionStore, initial: ConnectionView, options: RenewalOptions, live: () => boolean,
  gate?: { by: number; turnJobId: string; submissionId?: string }) {
  const key = sourceGeneration(identity(initial));
  const ms = gate ? Math.min(45_000, gate.by - 2000 - Date.now()) : 0;
  if (gate && ms <= 0) return logRenewal('proceeded_on_current', gate.turnJobId, gate.submissionId);
  const inFlight = running.get(key);
  const comfortable = initial.expiresAt! > Date.now() + 165 * 60_000;
  if (inFlight && (!gate || comfortable)) return logRenewal('proceeded_on_current', gate?.turnJobId, gate?.submissionId);
  const send: typeof fetch = (input, init) => {
    if (!live()) throw new Error('invalid_engine_authority');
    return (options.fetch ?? fetch)(input, init);
  };
  const task = inFlight ?? renewWorkspaceSubscription(store, initial, send, gate ? 'due' : 'forced')
    .catch(() => 'lost' as const).finally(() => running.delete(key));
  if (!inFlight) running.set(key, task);
  const observed = task.then(async outcome => {
    logRenewal(inFlight ? 'waited' : outcome, gate?.turnJobId, gate?.submissionId);
    if (!gate || outcome !== 'busy' || comfortable) return;
    // Another isolate owns the lease. Never replay a refresh on its behalf.
    for (let remaining = ms; remaining > 0 && Date.now() < gate.by - 2000 && live(); remaining -= 250) {
      const current = readWorkspaceConnection(store, initial.vendor);
      if (!sameConnectionGeneration(current, initial) || current.accessRevision !== initial.accessRevision) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  });
  options.waitUntil?.(observed);
  if (!gate) return;
  const timeout = Promise.withResolvers<void>();
  const timer = setTimeout(timeout.resolve, ms);
  return Promise.race([observed, timeout.promise]).finally(() => clearTimeout(timer));
}

const lifetime = 45_000;
type Outcome = 'renewed' | 'retired' | 'stale' | 'paced' | 'transient' | 'lost' | 'busy' | 'current';

// Renewal is maintenance, never admission. Re-read the live binding after
// waiting and again before a send, including when another caller won.
export async function renewWorkspaceSubscription(store: ConnectionStore, expected: ConnectionBinding,
  send: typeof fetch = fetch, mode: 'due' | 'forced' = 'due'): Promise<Outcome> {
  if (expected.vendor !== 'openai' || expected.method !== 'subscription') return 'stale';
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
