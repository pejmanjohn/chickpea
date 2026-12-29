import assert from 'node:assert/strict';
import type { StateDb } from '../../src/state/state-db.ts';
import { encodeCredentialKey, type CredentialKeyring } from '../../src/slack/secret-envelope.ts';
import {
  protectedWholeTurnHost, stopProtectedTurn, type ProtectedTurnOwner, type ProtectedTurnSlot,
} from '../../src/slack/protected-whole-turn.ts';
import { createWholeTurnDriver, wholeTurnTarget, type WholeTurnInput, type WholeTurnRunner } from '../../src/slack/whole-turn-driver.ts';

// One synthetic slot, independent of Work. Tests reopen it without admitting again.
export function protectedFixture(db: StateDb) {
  const input: WholeTurnInput = {
    route: {
      version: 1, executor: 'antigravity-acp', payer: 'member-subscription', surface: 'direct_message',
      installationId: 'install', workspaceId: 'workspace', memberId: 'member', agentId: 'agent', agentRevision: 'a1',
      profileRef: 'profile', profileGeneration: 'g1', runnerId: 'runner', policyRevision: 'p1', catalogRevision: 'c1',
      model: 'gemini-4-neon', effort: 'low',
    },
    execution: { runId: 'run', executionId: 'execution', fence: 1 },
    message: 'synthetic question', conversationKey: 'dm', turnId: 'turn', requestedModel: 'gemini-4-neon',
  };
  const target = wholeTurnTarget(input);
  const { fence: _fence, ...address } = target;
  const receipt = { ...address, receiptId: 'receipt' };
  const key = () => encodeCredentialKey(crypto.getRandomValues(new Uint8Array(32)));
  const flags = {
    now: 10_000, memberId: 'member', owner: true, active: true, fence: target.fence, answer: 'a private reply',
    ring: { currentKeyId: 'first', keys: { first: key() } } as CredentialKeyring | undefined,
    generation: 1, keyReads: 0, duringKeyRead: () => {}, afterWrite: () => {},
  };
  db.exec('CREATE TABLE IF NOT EXISTS private_fixture (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  const row = () => db.get('SELECT body FROM private_fixture WHERE id = ?', target.key)?.body;
  const read = () => JSON.parse(String(row()));
  const write = (slot: ProtectedTurnSlot) => {
    assert.equal(db.run('UPDATE private_fixture SET body = ? WHERE id = ?', JSON.stringify(slot), target.key).changes, 1);
  };
  function admit() {
    db.run('INSERT INTO private_fixture VALUES (?, ?)', target.key, JSON.stringify({
      target, installationId: input.route.installationId, deadline: flags.now + 60_000,
      updatedAt: flags.now, revision: 1, checkpoint: { kind: 'fresh' }, keyGeneration: 1,
    }));
  }
  const owner: ProtectedTurnOwner = {
    transaction(subject, operation, change) {
      return db.transaction(() => {
        if (!row() || !flags.owner) throw new Error('private authority failure');
        const slot = read();
        // The original admission, independent of the potentially damaged slot.
        assert.deepEqual(subject, target);
        if (operation !== 'owner_stop') assert.deepEqual(slot.target, subject);
        if (operation === 'execute') assert(flags.active);
        if (operation === 'execute' || operation === 'observer_stop') assert.equal(flags.fence, subject.fence);
        const { result, checkpoint } = change(slot, flags.now);
        assert.equal(result, true, 'only the commit marker crosses the owner return path');
        if (checkpoint) {
          write({ ...slot, revision: slot.revision + 1, updatedAt: Math.max(slot.updatedAt, flags.now), checkpoint });
          flags.afterWrite();
        }
        return result;
      });
    },
    keys(generation) {
      flags.keyReads++;
      const ring = flags.generation === generation ? flags.ring : undefined;
      flags.duringKeyRead();
      return ring;
    },
  };
  const rotate = (retain: boolean) => {
    const slot = read();
    flags.generation++;
    flags.ring = { currentKeyId: 'second', keys: { ...(retain && flags.ring?.keys), second: key() } };
    write({ ...slot, keyGeneration: flags.generation });
  };
  const events: string[] = [];
  const runner: WholeTurnRunner = {
    async start() { events.push('start'); return receipt; },
    async lookup() { events.push('lookup'); return receipt; },
    async observe() {
      events.push('observe');
      return { text: flags.answer, returnedModel: null, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } };
    },
    async stop() { events.push('stop'); },
  };
  const host = () => protectedWholeTurnHost(owner, async () => ({
    target, actorId: flags.memberId, ownerId: 'member', conversationKey: 'dm', turnId: 'turn', route: input.route,
  }), 15_000);
  const driver = () => createWholeTurnDriver(host(), runner);
  const execute = () => driver().execute(input);
  const stop = () => stopProtectedTurn(owner, target);
  return { owner, target, input, receipt, read, write, row, admit, events, flags, runner, host, driver, execute, stop, rotate };
}
