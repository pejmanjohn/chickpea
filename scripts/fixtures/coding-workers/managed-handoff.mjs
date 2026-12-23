import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { start } from '@flue/runtime/node';
import { Response } from 'miniflare';

import { ChickpeaTestTurn } from '../../../src/agents/test-turn.ts';
import { closeNodeStateStores, getConfigStore } from '../../../src/config/state-backend.ts';
import { AGENT } from '../../../tests/helpers/test-run-lane.ts';
import { shipping } from './outbound-practice.mjs';
import { persistentPi } from './managed-pi.mjs';
import { flueTurn } from './private-flue.mjs';
import { raw } from './private-orders.mjs';

const summary = 'Read: Orders MCP (lookup_order, ok).';

export async function withHandoff(root, scenario, run) {
  const independent = scenario === 'independent';
  const cancelled = scenario === 'ready-pi-cancel';
  const interrupted = cancelled || scenario === 'ready-pi-interrupted';
  const adapter = interrupted || scenario === 'ready-pi-restart' ? persistentPi(root, interrupted, cancelled) : undefined;
  let recovery;
  const order = independent ? '17' : '42';
  const firstAnswer = 'Check order ' + order + '. Reference ' + randomUUID();
  const pi = fauxProvider({ models: [{ id: 'test-run' }], tokensPerSecond: 100_000 });
  const requested = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const firstResponse = async ({ messages }) => {
    calls.push(structuredClone(messages));
    requested.resolve();
    await release.promise;
    return fauxAssistantMessage(firstAnswer);
  };
  const lastResponse = ({ messages }) => {
    calls.push(structuredClone(messages));
    return fauxAssistantMessage('Summary complete.');
  };
  pi.setResponses(adapter ? [lastResponse] : [firstResponse, lastResponse]);
  const events = [];
  const waiting = independent ? ['dispatch', 'unsettled', 'unsettled'] : ['dispatch', 'unsettled'];
  if (cancelled) waiting.push('abort', 'unsettled', 'unsettled');
  const firstEvents = [...waiting, cancelled ? 'aborted' : 'answered', 'erase'];
  let active;
  let savedPi;
  async function receive(request) {
    const { pathname } = new URL(request.url);
    const { id, submissionId, sent, mode } = await request.json();
    if (pathname === '/dispatch') {
      assert.deepEqual(sent.initialData.runtimePlan.mcpConnections, []);
      assert.equal(active, undefined);
      events.push('dispatch');
      const job = { id, submissionId, result: { kind: 'unsettled' } };
      active = job;
      if (adapter && events.length === 1) {
        calls.push(await adapter.dispatch({ id, submissionId, sent, answer: interrupted ? undefined : firstAnswer }));
        return Response.json(true);
      }
      job.completion = flueTurn(id, sent, AbortSignal.timeout(30_000)).then((result) => {
        assert.deepEqual(result.steps, []);
        job.result = result;
      });
      if (events.length === 1) await Promise.race([requested.promise, job.completion]);
      else await job.completion;
      return Response.json(true);
    }
    if (adapter && !active && pathname === '/settlement') {
      assert.deepEqual(events, waiting);
      active = { id, submissionId, result: await adapter.read(id, submissionId) };
    }
    assert.equal(active.id, id);
    if (pathname === '/abort') {
      assert.ok(cancelled);
      assert.equal(mode, 'cancel');
      await adapter.abort(id, active.submissionId);
      events.push('abort');
      return Response.json(true);
    }
    if (pathname === '/settlement') {
      assert.equal(active.submissionId, submissionId);
      events.push(active.result.kind);
      return Response.json(active.result);
    }
    assert.equal(pathname, '/erase');
    assert.equal(active.result.kind, cancelled && !recovery ? 'aborted' : 'answered');
    if (adapter && !recovery) recovery = adapter.erase();
    events.push('erase');
    active = undefined;
    return Response.json(true);
  }

  async function finishFirst(first, call, replace) {
    const { id, submissionId } = active;
    let stopped;
    if (adapter) {
      await adapter.checkpoint();
      const pending = await call('run', { turn: first });
      assert.equal(pending.status, 'running');
      assert.equal(pending.result?.reply, undefined);
      assert.equal(pending.submissionId, submissionId);
      assert.equal(pending.instanceId, id);
      if (cancelled) {
        await adapter.kill();
        stopped = await call('cancel-pi', { turn: first });
        assert.equal(stopped.failure, 'cancelled');
        assert.equal(stopped.erasedAt, null);
        assert.deepEqual(events, waiting);
      }
      await replace(async () => {
        await adapter.kill();
        active = undefined;
        if (interrupted) {
          const retried = await adapter.resume(id, submissionId, firstAnswer);
          if (cancelled) assert.equal(retried, undefined);
          else {
            const input = (messages) => messages.map(({ role, content }) => ({ role, content }));
            assert.deepEqual(input(retried), input(calls[0]));
            calls.push(retried);
          }
        }
      });
    } else {
      release.resolve();
      await active.completion;
      assert.equal(active.result.reply, firstAnswer);
      await replace?.();
    }
    const replay = await call('pi', { turn: first });
    assert.equal(replay.kind, 'replayed');
    assert.equal(replay.run.runToken, first.run.runToken);
    assert.equal(replay.run.result?.reply, cancelled ? undefined : firstAnswer);
    assert.deepEqual(events, firstEvents);
    assert.equal(active, undefined);
    if (independent || adapter) {
      savedPi = await call(adapter ? 'run' : 'status', { turn: first });
      assert.ok(savedPi.erasedAt);
      if (stopped) assert.deepEqual(savedPi, { ...stopped, erasedAt: savedPi.erasedAt });
      assert.equal(savedPi.instanceId, id);
      assert.equal(savedPi.submissionId, submissionId);
      assert.equal(savedPi.measurements.length, 1);
      const [usage] = savedPi.measurements;
      assert.equal(usage.billingRunId, submissionId);
      assert.equal(usage.operationStatus, cancelled ? 'interrupted' : 'completed');
      assert.equal(usage.usageCompleteness, 'not_reported');
      assert.equal(usage.totalTokens, null);
    }
  }

  const handoff = {
    receive, independent,
    async first(setup, call, replace) {
      const { first, question, last } = setup;
      for (const request of [first, question, last]) {
        assert.equal(request.message, undefined);
        assert.equal(request.initialData.quotesEarlierTurns, undefined);
      }
      const initial = await call('pi', { turn: first });
      assert.equal(initial.kind, 'admitted');
      assert.equal(initial.run.turn, 1);
      assert.equal(initial.run.status, 'running');
      assert.equal(initial.run.result?.reply, undefined);
      assert.equal(initial.run.runToken, first.run.runToken);
      assert.equal(initial.run.practiceId, last.run.practiceId);
      assert.deepEqual(events, ['dispatch']);
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0][1].content, [{ type: 'text', text: first.run.question }]);
      if (independent) {
        for (const key of ['agentId', 'organizationId', 'actorMembershipId']) assert.equal(first.run[key], question.run[key]);
        assert.equal(question.run.practiceId, null);
        assert.notEqual(initial.run.practiceId, question.run.newPracticeId);
        assert.notEqual(first.run.testRunId, question.run.testRunId);
        assert.equal((await call('pi', { turn: last })).kind, 'in_progress');
        return;
      }
      assert.equal(initial.run.practiceId, question.run.practiceId);
      assert.equal((await call('start')).kind, 'in_progress');
      await replace();
      assert.equal((await call('start')).kind, 'in_progress');
      assert.deepEqual(events, ['dispatch', 'unsettled']);
      await finishFirst(first, call, replace);
    },
    async overlap({ first }, call, codex) {
      const pending = await call('status', { turn: first });
      assert.equal(pending.status, 'running');
      assert.equal(pending.instanceId, active.id);
      assert.equal(pending.submissionId, active.submissionId);
      assert.notEqual(pending.instanceId, codex.instanceId);
      assert.notEqual(pending.submissionId, codex.submissionId);
      assert.deepEqual(pending.routes.map((r) => r.kind).sort(), ['flue', 'managed']);
      assert.deepEqual(pending.jobs.map((job) => job.submissionId), [codex.submissionId]);
      assert.deepEqual(pending.attempts, []);
      assert.deepEqual(events, ['dispatch']);
    },
    async afterCodex({ first, last }, call, erased) {
      assert.deepEqual(erased.routes, [{ kind: 'flue' }]);
      for (const key of ['jobs', 'links', 'reads']) assert.deepEqual(erased[key], []);
      assert.equal((await call('pi', { turn: last })).kind, 'in_progress');
      assert.deepEqual(events, waiting);
      await finishFirst(first, call);
      assert.deepEqual(savedPi.routes, []);
      assert.deepEqual(savedPi.attempts, []);
    },
    checkOpening(input) {
      const question = 'When will order 42 ship?';
      assert.equal(input[3].content[0].text, independent || cancelled ? question : history(false, question));
      if (independent) assert.ok(!JSON.stringify(input).includes('Remember order 17.'));
    },
    async last(setup, call, codexAnswered) {
      const { first, last } = setup;
      const includeCodex = codexAnswered && !independent;
      if (independent || adapter) {
        const original = await call('pi', { turn: first });
        assert.equal(original.kind, 'replayed');
        assert.equal(original.run.runToken, first.run.runToken);
        assert.deepEqual(original.run.result, savedPi.result);
        assert.deepEqual(await call(adapter ? 'run' : 'status', { turn: first }), savedPi);
      }
      const followUp = await call('pi', { turn: last });
      assert.equal(followUp.kind, 'admitted');
      assert.equal(followUp.run.practiceId, last.run.practiceId);
      assert.equal(followUp.run.turn, independent ? 2 : 3);
      const final = await call('pass', { turn: last });
      assert.ok(final.erasedAt);
      assert.equal(final.result.reply, 'Summary complete.');
      assert.deepEqual(final.routes, []);
      const replay = await call('pi', { turn: last });
      assert.equal(replay.kind, 'replayed');
      assert.equal(replay.run.runToken, followUp.run.runToken);
      assert.deepEqual(replay.run.result, final.result);
      assert.deepEqual(events, [...firstEvents, 'dispatch', 'answered', 'erase']);
      assert.equal(active, undefined);
      assert.equal(pi.state.callCount, adapter ? 1 : 2);
      assert.equal(calls.length, interrupted && !cancelled ? 3 : 2);
      const lastCall = calls.at(-1);
      assert.deepEqual(lastCall.map(({ role }) => role), ['system', 'user']);
      assert.deepEqual(lastCall[1].content, [{ type: 'text', text: history(includeCodex, last.run.question) }]);
      const prompt = JSON.stringify(lastCall);
      assert.equal(prompt.split(summary).length - 1, Number(includeCodex));
      assert.equal(prompt.split(firstAnswer).length - 1, Number(!cancelled));
      const absent = [raw, 'Wednesday.'];
      if (!includeCodex) absent.push(shipping, setup.question.run.question);
      for (const value of absent) assert.ok(!prompt.includes(value));
      const quotedTurns = Array.from(lastCall[1].content[0].text.matchAll(/^Turn (\d+)\. They asked:$/gm), (match) => Number(match[1]));
      return { piRequests: calls.length, piEvents: events, quotedTurns, piUsage: savedPi?.measurements[0].usageCompleteness, recovery };
    },
  };

  function history(confirmed, question) {
    return [
      'Earlier in this practice conversation (quoted):',
      ...cancelled ? [] : ['Turn 1. They asked:\n> Remember order ' + order + '.\nYou answered:\n> ' + firstAnswer + '\nRead: nothing.'],
      ...(confirmed ? ['Turn 2. They asked:\n> When will order 42 ship?\nYou answered:\n> ' + shipping + '\n' + summary] : []),
      'New question:\n' + question,
    ].join('\n\n');
  }

  delete process.env.CHICKPEA_TENANCY;
  Object.assign(process.env, {
    TAG_DB_PATH: ':memory:', SLACK_STATE_DB_PATH: ':memory:', CHICKPEA_AUTH_DB_PATH: ':memory:',
    CHICKPEA_CREDENTIAL_KEYRING_PATH: root + '/keyring.json',
  });
  await getConfigStore().createAgent(AGENT);
  const runtime = await start({ agents: [{ agent: ChickpeaTestTurn, name: ChickpeaTestTurn.agentName }], providers: [pi.provider] });
  try { await run(handoff); } finally {
    release.resolve();
    await adapter?.close();
    await runtime.stop();
    closeNodeStateStores();
  }
}
