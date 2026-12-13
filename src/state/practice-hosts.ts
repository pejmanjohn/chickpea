import { createPublicKey, randomUUID, verify, type KeyObject } from 'node:crypto';

import type { LinkRequest } from '../sandbox/native/practice-worker.ts';
import type { StateDb } from './state-db.ts';

interface Owner {
  installationId: string;
  workspaceId: string;
  actorMembershipId: string;
}

type Exchange = (request: LinkRequest) => Promise<unknown>;
const unavailable = () => new Error('Practice host unavailable.');

/** Experimental one-use pairings. Only a live connection holds the transport. */
export class PracticeHosts {
  private readonly connections = new Map<string, { epoch: number; send: Exchange; close: () => void }>();

  constructor(private readonly db: StateDb, private readonly now: () => number) {
    db.exec(`CREATE TABLE IF NOT EXISTS practice_hosts (
      hostId TEXT PRIMARY KEY, installationId TEXT NOT NULL, workspaceId TEXT NOT NULL,
      actorMembershipId TEXT NOT NULL, publicKey TEXT UNIQUE NOT NULL, expiresAt INTEGER NOT NULL,
      epoch INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0, instanceId TEXT UNIQUE
    )`);
  }

  /** Expiry limits admission. A reserved turn has its own execution deadline. */
  pair(owner: Owner, key: KeyObject, expiresAt: number) {
    this.prune();
    if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519' ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= this.now() || expiresAt > this.now() + 300_000) {
      throw unavailable();
    }
    const publicKey = key.export({ format: 'pem', type: 'spki' }).toString();
    const hostId = randomUUID();
    const scope = [owner.installationId, owner.workspaceId, owner.actorMembershipId];
    this.db.transaction(() => {
      const prior = this.db.get(`SELECT hostId FROM practice_hosts WHERE installationId = ? AND workspaceId = ?
        AND actorMembershipId = ? AND revoked = 0`, ...scope);
      const inserted = this.db.run(`INSERT INTO practice_hosts
        (hostId, installationId, workspaceId, actorMembershipId, publicKey, expiresAt)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(publicKey) DO NOTHING`, hostId, ...scope, publicKey, expiresAt);
      if (!inserted.changes) throw unavailable();
      if (typeof prior?.hostId === 'string') this.revoke(owner, prior.hostId);
    });
    return hostId;
  }

  prune() {
    for (const { hostId } of this.db.all('SELECT hostId FROM practice_hosts WHERE instanceId IS NULL AND expiresAt <= ?', this.now())) {
      if (typeof hostId === 'string') this.forgetUnused(hostId);
    }
  }

  revoke(owner: Owner, hostId: string) {
    const updated = this.db.run(`UPDATE practice_hosts SET revoked = 1
      WHERE hostId = ? AND installationId = ? AND workspaceId = ? AND actorMembershipId = ?`,
    hostId, owner.installationId, owner.workspaceId, owner.actorMembershipId);
    if (updated.changes) this.forgetUnused(hostId);
    return updated.changes > 0;
  }

  private forgetUnused(hostId: string) {
    if (this.db.run('DELETE FROM practice_hosts WHERE hostId = ? AND instanceId IS NULL', hostId).changes) {
      this.close(hostId);
    }
  }

  private close(hostId: string) {
    const previous = this.connections.get(hostId);
    this.connections.delete(hostId);
    previous?.close();
  }

  /** A bound host may reconnect after revocation solely to acknowledge stop and erase. */
  async connect(hostId: string, prove: (challenge: string) => Promise<Buffer>, send: Exchange, close = () => {}) {
    const host = this.db.get('SELECT publicKey, epoch FROM practice_hosts WHERE hostId = ?', hostId);
    if (typeof host?.publicKey !== 'string' || typeof host.epoch !== 'number') throw unavailable();
    const challenge = JSON.stringify(['practice-host-v1', hostId, host.epoch, randomUUID()]);
    const signature = await prove(challenge);
    if (!verify(null, Buffer.from(challenge), createPublicKey(host.publicKey), signature)) throw unavailable();
    const claimed = this.db.run(`UPDATE practice_hosts SET epoch = epoch + 1 WHERE hostId = ? AND epoch = ?
      AND (instanceId IS NOT NULL OR (revoked = 0 AND expiresAt > ?))`, hostId, host.epoch, this.now());
    if (!claimed.changes) throw unavailable();
    this.close(hostId);
    const connection = { epoch: host.epoch + 1, send, close };
    this.connections.set(hostId, connection);
    return () => {
      if (this.connections.get(hostId) !== connection) return;
      this.connections.delete(hostId);
      const closed = this.db.run('UPDATE practice_hosts SET revoked = 1 WHERE hostId = ? AND epoch = ?',
        hostId, connection.epoch);
      if (closed.changes) this.forgetUnused(hostId);
    };
  }

  requireAvailable(hostId: string, owner: Owner) {
    const connection = this.connections.get(hostId);
    if (!connection || !this.db.get(`SELECT 1 FROM practice_hosts WHERE hostId = ? AND epoch = ?
      AND installationId = ? AND workspaceId = ? AND actorMembershipId = ?
      AND instanceId IS NULL AND revoked = 0 AND expiresAt > ?`,
    hostId, connection.epoch, owner.installationId, owner.workspaceId, owner.actorMembershipId, this.now())) {
      throw unavailable();
    }
  }

  reserve(hostId: string, owner: Owner, instanceId: string) {
    this.requireAvailable(hostId, owner);
    this.db.run('UPDATE practice_hosts SET instanceId = ? WHERE hostId = ?', instanceId, hostId);
  }

  active(hostId: string, instanceId: string) {
    return !!this.db.get(`SELECT 1 FROM practice_hosts WHERE hostId = ? AND instanceId = ?
      AND revoked = 0`, hostId, instanceId);
  }

  withdrawIfOffline(hostId: string, instanceId: string) {
    const epoch = this.connections.get(hostId)?.epoch ?? -1;
    this.db.run(`UPDATE practice_hosts SET revoked = 1
      WHERE hostId = ? AND instanceId = ? AND epoch != ?`, hostId, instanceId, epoch);
  }

  async exchange(request: LinkRequest) {
    const { hostId, instanceId } = request.job;
    const cleanup = request.command.kind === 'stop' || request.command.kind === 'erase';
    const connection = this.connections.get(hostId);
    const current = () => connection && this.db.get(`SELECT 1 FROM practice_hosts
      WHERE hostId = ? AND instanceId = ? AND epoch = ?`, hostId, instanceId, connection.epoch);
    if (!connection || !current()) return undefined;
    if (!cleanup && !this.active(hostId, instanceId)) throw unavailable();
    const response = await connection.send(request);
    if (!current()) return undefined;
    if (!cleanup && !this.active(hostId, instanceId)) throw unavailable();
    return response;
  }

  erase(hostId: string, instanceId: string) {
    if (this.db.run('DELETE FROM practice_hosts WHERE hostId = ? AND instanceId = ?', hostId, instanceId).changes) {
      this.close(hostId);
    }
  }
}
