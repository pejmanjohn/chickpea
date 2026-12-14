import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';

import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { getAgentInstance, init } from '@flue/runtime';
import { sqlite, start } from '@flue/runtime/node';

import { ChickpeaTestTurn } from '../../../src/agents/test-turn.ts';
import { closeNodeStateStores, getConfigStore } from '../../../src/config/state-backend.ts';
import { AGENT } from '../../../tests/helpers/test-run-lane.ts';
import { readFlueTurn } from './private-flue.mjs';

// Each child owns its Flue runtime. Only the first receives a dispatch.
async function serve(root, mode) {
  const [{ id, submissionId, sent, answer }] = await once(process, 'message');
  const dispatch = mode === 'dispatch';
  const resume = mode === 'resume';
  const path = root + '/binding.json';
  let binding;
  if (!dispatch) {
    // Startup itself can resume an expired submission. Check the binding first.
    assert.equal(sent, undefined);
    binding = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(binding.id, id);
    assert.equal(binding.submissionId, submissionId);
  }
  const pi = fauxProvider({ models: [{ id: 'test-run' }], tokensPerSecond: 100_000 });
  const requested = Promise.withResolvers();
  const release = Promise.withResolvers();
  let retried;
  let retriedAt;
  if (dispatch || resume) await getConfigStore().createAgent(AGENT);
  if (dispatch) {
    pi.setResponses([async ({ messages }) => {
      requested.resolve(messages);
      await release.promise;
      return fauxAssistantMessage(answer);
    }]);
  } else if (resume) {
    // Flue's lease scan timer is unref'ed. Keep IPC alive while we await its result.
    process.channel.ref();
    pi.setResponses([({ messages }) => {
      retriedAt = Date.now();
      retried = structuredClone(messages);
      return fauxAssistantMessage(answer);
    }]);
  } else {
    assert.equal(mode, 'read');
    assert.equal(answer, undefined);
  }
  const db = sqlite(root + '/flue.db');
  const runtime = await start({ db, agents: [ChickpeaTestTurn], providers: [pi.provider] });
  const { submissionStore } = await db.connect();
  const handle = init(ChickpeaTestTurn, { id });
  if (dispatch) {
    const receipt = await handle.dispatch(sent);
    assert.notEqual(receipt.submissionId, submissionId);
    binding = { id, submissionId, flueSubmissionId: receipt.submissionId, uid: receipt.uid };
    writeFileSync(path, JSON.stringify(binding), { flag: 'wx', mode: 0o600, flush: true });
  }

  const { flueSubmissionId } = binding;
  const row = () => submissionStore.getSubmission(flueSubmissionId);
  const initial = await row();
  assert.equal(initial.input.id, id);
  assert.equal(initial.input.agent, ChickpeaTestTurn.agentName);
  if (dispatch) {
    process.send({ messages: await requested.promise });
    const [command] = await once(process, 'message');
    if (command === 'interrupt') {
      const running = await row();
      assert.equal(running.status, 'running');
      assert.equal(running.attemptCount, 1);
      assert.ok(running.inputAppliedAt && running.leaseExpiresAt > Date.now());
      assert.equal(running.settledAt, undefined);
      assert.equal(pi.state.callCount, 1);
      assert.equal(answer, undefined);
      process.send({ evidence: { binding, leaseExpiresAt: running.leaseExpiresAt } });
      await once(process, 'disconnect');
      return;
    }
    assert.equal(command, 'finish');
    release.resolve();
  } else if (resume) {
    assert.equal(initial.status, 'running');
    assert.equal(initial.attemptCount, 1);
    assert.ok(initial.leaseExpiresAt > Date.now());
    assert.equal(pi.state.callCount, 0);
  } else assert.equal(initial.status, 'settled');
  const signal = AbortSignal.timeout(resume ? 65_000 : 15_000);
  const result = await readFlueTurn(handle, flueSubmissionId, initial.input.initialData.runtimePlan, signal);
  assert.deepEqual(result.steps, []);
  assert.ok(binding.uid);
  assert.equal((await getAgentInstance(ChickpeaTestTurn, id)).uid, binding.uid);

  // Flue publishes the settlement on its stream before it finalizes the operational row.
  let saved = await row();
  while (saved.status !== 'settled') {
    await pause(10, undefined, { signal });
    saved = await row();
  }
  assert.ok(saved.settledAt);
  if (resume) {
    assert.equal(saved.attemptCount, 2);
    assert.ok(retriedAt >= initial.leaseExpiresAt);
    assert.equal(result.reply, answer);
  }
  assert.deepEqual(await submissionStore.listPendingSubmissionSettlements(), []);
  assert.equal(await submissionStore.hasUnsettledSubmissions(), false);
  const evidence = { binding, settledAt: saved.settledAt, attempts: saved.attemptCount };
  if (dispatch) {
    assert.equal(saved.attemptCount, 1);
    assert.equal(result.reply, answer);
    assert.equal(pi.state.callCount, 1);
    process.send({ evidence });
    await once(process, 'disconnect');
  } else {
    await runtime.stop();
    closeNodeStateStores();
    assert.equal(pi.state.callCount, Number(resume));
    process.send({ evidence, result: resume ? undefined : result, calls: pi.state.callCount, retried });
    process.disconnect();
  }
}

if (import.meta.main) await serve(...process.argv.slice(2));

export function persistentPi(root, interrupted) {
  const dir = mkdtempSync(root + '/pi-');
  let child;
  let exited;
  let original;
  let evidence;
  let recovery;

  function launch(mode) {
    child = fork(import.meta.filename, [dir, mode], {
      execArgv: ['--import', 'tsx'],
      timeout: mode === 'resume' ? 75_000 : 30_000, killSignal: 'SIGKILL',
      env: {
        PATH: process.env.PATH, HOME: dir, DO_NOT_TRACK: '1',
        TAG_DB_PATH: ':memory:', SLACK_STATE_DB_PATH: ':memory:', CHICKPEA_AUTH_DB_PATH: ':memory:',
        CHICKPEA_CREDENTIAL_KEYRING_PATH: dir + '/keyring.json',
      },
    });
    exited = once(child, 'exit');
  }
  async function exchange(request, timeout = 7000) {
    const reply = once(child, 'message', { signal: AbortSignal.timeout(timeout) });
    child.send(request);
    const [response] = await Promise.race([reply, exited]);
    assert.ok(response && typeof response === 'object', 'Pi adapter exited before replying');
    return response;
  }
  return {
    async dispatch(request) {
      launch('dispatch');
      original = child.pid;
      return (await exchange(request)).messages;
    },
    async checkpoint() {
      ({ evidence } = await exchange(interrupted ? 'interrupt' : 'finish'));
      assert.ok(evidence);
    },
    async kill() {
      assert.ok(child.kill('SIGKILL'));
      assert.deepEqual(await exited, [null, 'SIGKILL']);
    },
    async resume(id, submissionId, answer) {
      launch('resume');
      assert.notEqual(child.pid, original);
      const reply = await exchange({ id, submissionId, answer }, 70_000);
      assert.deepEqual(await exited, [0, null]);
      assert.deepEqual(reply.evidence.binding, evidence.binding);
      assert.ok(reply.evidence.settledAt >= evidence.leaseExpiresAt);
      evidence = reply.evidence;
      recovery = { attempts: evidence.attempts, replacementCalls: reply.calls };
      return reply.retried;
    },
    async read(id, submissionId) {
      launch('read');
      assert.notEqual(child.pid, original);
      const reply = await exchange({ id, submissionId });
      assert.deepEqual(await exited, [0, null]);
      assert.deepEqual(reply.evidence, evidence);
      recovery ??= { attempts: evidence.attempts, replacementCalls: reply.calls };
      return reply.result;
    },
    erase() {
      assert.deepEqual(recovery, interrupted ? { attempts: 2, replacementCalls: 1 } : { attempts: 1, replacementCalls: 0 });
      rmSync(dir, { recursive: true });
      assert.ok(!existsSync(dir));
      return recovery;
    },
    async close() {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    },
  };
}
