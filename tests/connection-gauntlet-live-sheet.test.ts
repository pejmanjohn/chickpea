import assert from 'node:assert/strict';
import test from 'node:test';
import { checkScoreboard, renderScoreboard, summarizeDoor, type LiveRun, type LiveScoreboard } from '../qa/connection-gauntlet/live/sheet.ts';
import { personLinks } from '../qa/connection-gauntlet/live/turn.ts';

const run = (over: Partial<LiveRun>): LiveRun => ({
  row: 'mcp-bearer', door: 'codex', attempt: 1, startedAt: '2026-12-01T17:00:00.000Z',
  outcome: 'read', visits: 1, turns: 2, ttfrMs: 120_000, personMs: 30_000,
  agentShouldHave: [], laneArtifacts: [], model: 'm', ...over,
});

test('a well-formed scoreboard has no problems, and a missed goal must say what the person saw', () => {
  const board: LiveScoreboard = { context: { lane: 'x' }, runs: [run({})] };
  assert.deepEqual(checkScoreboard(board), []);
  const missed = { context: {}, runs: [run({ outcome: 'stuck', ttfrMs: null, personMs: null })] };
  assert.deepEqual(checkScoreboard(missed), ['runs[0].saw is required when the run missed its goal']);
});

test('the scoreboard refuses a time without a read, a read without a time, and a repeated run', () => {
  const problems = checkScoreboard({
    context: {},
    runs: [
      run({ outcome: 'saved_unproven', ttfrMs: 5, saw: 'Saved.' }),
      run({ row: 'mcp-open', ttfrMs: null }),
      run({ row: 'mcp-open', ttfrMs: null }),
    ],
  });
  assert.ok(problems.includes('runs[0].ttfrMs is set exactly when the outcome is read'));
  assert.ok(problems.includes('runs[1].ttfrMs is set exactly when the outcome is read'));
  assert.ok(problems.includes('runs[2] repeats mcp-open/codex/1'));
});

test('the explained row reaches its goal by a refusal or a safe read', () => {
  const problems = checkScoreboard({ context: {}, runs: [run({ row: 'mcp-url-secret-query', outcome: 'explained', ttfrMs: null, personMs: null })] });
  assert.deepEqual(problems, []);
});

test('a door counts first tries, flakes and failures, and medians use first attempts', () => {
  const runs = [
    run({ row: 'mcp-open', turns: 1, visits: 0, ttfrMs: 60_000, personMs: 0 }),
    run({ row: 'mcp-bearer', turns: 3, visits: 1, ttfrMs: 200_000, personMs: 50_000 }),
    run({ row: 'rest-x-api-key', outcome: 'stuck', ttfrMs: null, personMs: null, turns: 8, saw: 'x' }),
    run({ row: 'rest-x-api-key', attempt: 2, turns: 2, ttfrMs: 90_000, personMs: 10_000 }),
    run({ row: 'rest-basic-userpass', outcome: 'stuck', ttfrMs: null, personMs: null, turns: 4, saw: 'y', agentShouldHave: ['found the path'] }),
    run({ row: 'rest-basic-userpass', attempt: 2, outcome: 'stuck', ttfrMs: null, personMs: null, turns: 4, saw: 'y' }),
  ];
  const summary = summarizeDoor(runs, 'codex');
  assert.equal(summary.rows, 4);
  assert.equal(summary.firstTry, 2);
  assert.equal(summary.flaky, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.turns, 4); // first attempts 1, 3, 8, 4: the middle two average 3.5, rounded
  assert.equal(summary.ttfrMs, 130_000);
  assert.equal(summary.agentMs, Math.round((60_000 + 150_000) / 2));
  assert.equal(summary.agentShouldHave, 1);
  assert.equal(summarizeDoor(runs, 'slack').rows, 0);
});

test('the rendered scoreboard shows the rerun row and the sentence the person saw', () => {
  const markdown = renderScoreboard({
    context: { serving: 'v1' },
    runs: [
      run({ row: 'rest-basic-userpass', outcome: 'stuck', ttfrMs: null, personMs: null, saw: 'Basic auth isn\'t supported | sorry' }),
      run({ row: 'rest-basic-userpass', attempt: 2, outcome: 'stuck', ttfrMs: null, personMs: null, saw: 'Still no' }),
    ],
  });
  assert.match(markdown, /\| rest-basic-userpass \| not run \| not run \| stuck · 2 turns · 1 visits<br>“Basic auth isn't supported \/ sorry” \|/);
  assert.match(markdown, /\| rest-basic-userpass \(rerun\) \| {2}\| {2}\| stuck/);
  assert.match(markdown, /\| Codex \| 1 \| 0 \| 0 \| 1 \|/);
});

test('the driver picks out setup and sign-in links, not other URLs', () => {
  const origin = 'https://lane.example.workers.dev';
  const line = JSON.stringify({ text: `Open ${origin}/setup/setup_abc to add the key. Docs: https://docs.example.com/api and ${origin}/mcp` });
  assert.deepEqual(personLinks(line, origin), [`${origin}/setup/setup_abc`]);
});
