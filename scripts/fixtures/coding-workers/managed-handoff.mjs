import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { start } from '@flue/runtime/node';
import { Response } from 'miniflare';

import { ChickpeaTestTurn } from '../../../src/agents/test-turn.ts';
import { closeNodeStateStores, getConfigStore } from '../../../src/config/state-backend.ts';
import { AGENT } from '../../../tests/helpers/test-run-lane.ts';
import { shipping } from './outbound-practice.mjs';
import { flueTurn } from './private-flue.mjs';
import { raw } from './private-orders.mjs';

const summary = 'Read: Orders MCP (lookup_order, ok).';

export async function withHandoff(root, run) {
  const firstAnswer = 'Check order 42. Reference ' + randomUUID();
  const pi = fauxProvider({ models: [{ id: 'test-run' }], tokensPerSecond: 100_000 });
  const requested = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  pi.setResponses([
    async ({ messages }) => {
      calls.push(structuredClone(messages));
      requested.resolve();
      await release.promise;
      return fauxAssistantMessage(firstAnswer);
    },
    ({ messages }) => {
      calls.push(structuredClone(messages));
      return fauxAssistantMessage('Summary complete.');
    },
  ]);
  const events = [];
  let active;
  async function receive(request) {
    const { pathname } = new URL(request.url);
    const { id, submissionId, sent } = await request.json();
    if (pathname === '/dispatch') {
      assert.deepEqual(sent.initialData.runtimePlan.mcpConnections, []);
      assert.equal(active, undefined);
      events.push('dispatch');
      const job = { id, submissionId, result: { kind: 'unsettled' } };
      active = job;
      job.completion = flueTurn(id, sent, AbortSignal.timeout(30_000)).then((result) => {
        assert.deepEqual(result.steps, []);
        job.result = result;
      });
      if (events.length === 1) await Promise.race([requested.promise, job.completion]);
      else await job.completion;
      return Response.json(true);
    }
    assert.equal(active.id, id);
    if (pathname === '/settlement') {
      assert.equal(active.submissionId, submissionId);
      events.push(active.result.kind);
      return Response.json(active.result);
    }
    assert.equal(pathname, '/erase');
    assert.equal(active.result.kind, 'answered');
    events.push('erase');
    active = undefined;
    return Response.json(true);
  }

  const handoff = {
    receive,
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
      assert.equal(initial.run.practiceId, question.run.practiceId);
      assert.equal(initial.run.practiceId, last.run.practiceId);
      assert.equal((await call('start')).kind, 'in_progress');
      assert.deepEqual(events, ['dispatch']);
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0][1].content, [{ type: 'text', text: first.run.question }]);
      await replace();
      assert.equal((await call('start')).kind, 'in_progress');
      assert.deepEqual(events, ['dispatch', 'unsettled']);
      release.resolve();
      await active.completion;
      assert.equal(active.result.reply, firstAnswer);
      await replace();
      const replay = await call('pi', { turn: first });
      assert.equal(replay.kind, 'replayed');
      assert.equal(replay.run.runToken, initial.run.runToken);
      assert.equal(replay.run.result.reply, firstAnswer);
      assert.deepEqual(events, ['dispatch', 'unsettled', 'answered', 'erase']);
      assert.equal(active, undefined);
    },
    checkOpening(input) {
      assert.equal(input[3].content[0].text, history(false, 'When will order 42 ship?'));
    },
    async last(setup, call, answered) {
      const { last } = setup;
      const followUp = await call('pi', { turn: last });
      assert.equal(followUp.kind, 'admitted');
      assert.equal(followUp.run.practiceId, last.run.practiceId);
      assert.equal(followUp.run.turn, 3);
      const final = await call('pass', { turn: last });
      assert.ok(final.erasedAt);
      assert.equal(final.result.reply, 'Summary complete.');
      assert.deepEqual(final.routes, []);
      const replay = await call('pi', { turn: last });
      assert.equal(replay.kind, 'replayed');
      assert.equal(replay.run.runToken, followUp.run.runToken);
      assert.deepEqual(replay.run.result, final.result);
      assert.deepEqual(events, ['dispatch', 'unsettled', 'answered', 'erase', 'dispatch', 'answered', 'erase']);
      assert.equal(active, undefined);
      assert.equal(pi.state.callCount, 2);
      assert.deepEqual(calls[1].map(({ role }) => role), ['system', 'user']);
      assert.deepEqual(calls[1][1].content, [{ type: 'text', text: history(answered, last.run.question) }]);
      const prompt = JSON.stringify(calls[1]);
      assert.equal(prompt.split(summary).length - 1, Number(answered));
      assert.equal(prompt.split(firstAnswer).length - 1, 1);
      const absent = [raw, 'Wednesday.'];
      if (!answered) absent.push(shipping, setup.question.run.question);
      for (const value of absent) assert.ok(!prompt.includes(value));
      const quotedTurns = Array.from(calls[1][1].content[0].text.matchAll(/^Turn (\d+)\. They asked:$/gm), (match) => Number(match[1]));
      return { piRequests: calls.length, piEvents: events, quotedTurns };
    },
  };

  function history(confirmed, question) {
    return [
      'Earlier in this practice conversation (quoted):',
      'Turn 1. They asked:\n> Remember order 42.\nYou answered:\n> ' + firstAnswer + '\nRead: nothing.',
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
    await runtime.stop();
    closeNodeStateStores();
  }
}
