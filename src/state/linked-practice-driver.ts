import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import * as v from 'valibot';

import type { PracticeAccess, PrivateTurn } from '../agents/native-practice.ts';
import { canonicalJson } from '../management/contracts.ts';
import { readProgress, type LinkRequest } from '../sandbox/native/practice-worker.ts';
import type { PracticeDriver, PracticeJob } from './native-practice-port.ts';
import type { PracticeModelProxy } from './practice-model-proxy.ts';
import type { StateDb } from './state-db.ts';

type Command = LinkRequest['command'];
type Link = Pick<PracticeDriver, 'route' | 'authorize' | 'creditBack' | 'waitUntil'> & {
  /** A bounded exchange. Undefined means the connection dropped, including after receipt. */
  exchange(request: LinkRequest): Promise<unknown>;
  managedModel?: PracticeModelProxy;
  /** Independent evidence from the original supervisor after the worker and all its resources are gone. */
  removed?(job: PracticeJob): Promise<boolean>;
};

function tools({ reads }: PracticeAccess) {
  return reads.map(({ name, description, inputSchema }) => ({
    name, description, inputSchema: v.parse(v.record(v.string(), v.unknown()), inputSchema),
  }));
}

export function practiceToolsDigest(definitions: ReturnType<typeof tools>) {
  return createHash('sha256').update(canonicalJson(definitions)).digest('hex');
}

function identity({ hostId, harness, model, fundingId, instanceId, submissionId, generation, expiresAt }: PracticeJob) {
  return { hostId, harness, model, fundingId, instanceId, submissionId, generation, expiresAt };
}

export function linkedPracticeDriver(db: StateDb, link: Link): PracticeDriver {
  const exited = new WeakSet<PracticeJob>();
  db.exec(`CREATE TABLE IF NOT EXISTS native_practice_links (
    submissionId TEXT PRIMARY KEY, tools TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS native_practice_reads (
    submissionId TEXT NOT NULL, seq INTEGER NOT NULL, name TEXT NOT NULL, PRIMARY KEY (submissionId, seq)
  )`);

  async function send(job: PracticeJob, command: Command) {
    if (command.kind === 'permit') link.managedModel?.permit(job, command.seq);
    const raw = await link.exchange({ job: identity(job), command });
    return raw === undefined ? undefined : readProgress(job, raw);
  }

  function claimReadOnce(job: PracticeJob, seq: number, name: string) {
    const claimed = db.run(`INSERT INTO native_practice_reads (submissionId, seq, name)
      SELECT submissionId, ?, ? FROM native_practice_jobs
      WHERE submissionId = ? AND generation = ? AND state = 'running'
      ON CONFLICT DO NOTHING`, seq, name, job.submissionId, job.generation);
    if (!claimed.changes) throw new Error('Practice read already claimed.');
  }

  async function removed(job: PracticeJob) {
    if (!db.get('SELECT 1 FROM native_practice_links WHERE submissionId = ?', job.submissionId)) return true;
    try {
      return await link.removed?.(identity(job)) === true;
    } catch {
      return false;
    }
  }

  async function follow(job: PracticeJob, access: PracticeAccess, authorize: () => Promise<boolean>, first: Command) {
    const { signal, reads } = access;
    let command = first;
    let pending: { seq: number; read: string; output: string } | undefined;
    let delay = 25;
    for (;;) {
      signal.throwIfAborted();
      if (!await authorize()) throw new Error('Practice access revoked.');
      const progress = await send(job, command);
      command = { kind: 'poll' };
      if (!progress && await removed(job)) {
        exited.add(job);
        throw new Error('Practice worker removed.');
      }
      if (!progress || progress.kind === 'running' || progress.kind === 'stopping') {
        await pause(delay, undefined, { signal });
        delay = Math.min(1000, delay * 2);
        continue;
      }
      delay = 25;
      if (progress.kind === 'answer') {
        link.managedModel?.verifyAnswer(job, progress.text);
        exited.add(job);
        return progress.text;
      }
      if (progress.kind === 'model') {
        pending = undefined;
        command = { kind: 'permit', seq: progress.seq };
        continue;
      }
      if (progress.kind !== 'read') throw new Error('Practice worker ended.');
      const { seq, name, args } = progress;
      const key = canonicalJson([progress.callId, name, args]);
      if (pending?.seq === seq) {
        if (pending.read !== key) throw new Error('Conflicting practice read.');
      } else {
        const read = reads.find((tool) => tool.name === name);
        if (!read || !await authorize()) throw new Error('Practice read unavailable.');
        const record = db.transaction(() => {
          const bind = link.managedModel?.bindRead(job, progress);
          claimReadOnce(job, seq, name);
          return bind;
        });
        const output = await read.call(args);
        record?.(output);
        pending = { seq, read: key, output };
      }
      command = { kind: 'result', seq, output: pending.output };
    }
  }

  return {
    ...link,
    async execute(job, turn: PrivateTurn, authorize) {
      const reads = tools(turn);
      db.transaction(() => {
        db.run('INSERT INTO native_practice_links VALUES (?, ?)', job.submissionId, practiceToolsDigest(reads));
        link.managedModel?.bindOpening(job, turn);
      });
      const { message, instructions, effort } = turn;
      return follow(job, turn, authorize, {
        kind: 'start',
        turn: { message, instructions, ...(effort ? { effort } : {}), reads, ...(link.managedModel ? { exactReadHistory: true } : {}) },
      });
    },
    connection: {
      async attach(job, signal, current) {
        let delay = 25;
        while (current()) {
          signal.throwIfAborted();
          const progress = await send(job, { kind: 'attach' });
          if (progress?.kind === 'attached') return;
          if (progress || await removed(job)) break;
          await pause(delay, undefined, { signal });
          delay = Math.min(1000, delay * 2);
        }
        throw new Error('Practice attachment refused.');
      },
      async resume(job, access, authorize) {
        const saved = db.get(`SELECT tools, readHistory FROM native_practice_links
          JOIN native_practice_jobs USING (submissionId) WHERE submissionId = ?`, job.submissionId);
        if ((saved?.readHistory != null) !== !!link.managedModel) throw new Error('Practice verification changed.');
        if (saved?.tools !== practiceToolsDigest(tools(access))) throw new Error('Practice read definitions changed.');
        const earlier = db.all('SELECT name FROM native_practice_reads WHERE submissionId = ? ORDER BY seq', job.submissionId)
          .map(({ name }) => v.parse(v.string(), name));
        const text = await follow(job, access, authorize, { kind: 'poll' });
        return { text, earlier };
      },
    },
    async endExecution(job) {
      if (exited.has(job) || await removed(job)) return true;
      const progress = await send(job, { kind: 'stop' });
      return progress?.kind === 'stopped' || progress?.kind === 'erased';
    },
    async erase(job) {
      if (!await removed(job) && (await send(job, { kind: 'erase' }))?.kind !== 'erased') {
        throw new Error('Practice worker cleanup pending.');
      }
      db.transaction(() => {
        db.run('DELETE FROM native_practice_reads WHERE submissionId = ?', job.submissionId);
        db.run('DELETE FROM native_practice_links WHERE submissionId = ?', job.submissionId);
      });
    },
  };
}
