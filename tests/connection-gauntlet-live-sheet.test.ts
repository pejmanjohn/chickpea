import assert from 'node:assert/strict';
import test from 'node:test';
import { checkScoreboard, renderScoreboard, summarizeDoor, type LiveRun, type LiveScoreboard } from '../qa/connection-gauntlet/live/sheet.ts';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { personLink, prepareHome, type LinkState } from '../qa/connection-gauntlet/live/turn.ts';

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
      run({ row: 'mcp-oauth-dcr', outcomeMs: 5 }),
      run({ row: 'rest-x-api-key', excludedMs: 5 }),
    ],
  });
  assert.ok(problems.includes('runs[0].ttfrMs is set exactly when the outcome is read'));
  assert.ok(problems.includes('runs[1].ttfrMs is set exactly when the outcome is read'));
  assert.ok(problems.includes('runs[2] repeats mcp-open/codex/1'));
  assert.ok(problems.includes('runs[3].outcomeMs is milliseconds, set only without a read'));
  assert.ok(problems.includes('runs[4].excludedMs is milliseconds, and notes must say why'));
});

test('the explained row reaches its goal by a refusal or a safe read', () => {
  const explained = run({ row: 'mcp-url-secret-query', outcome: 'explained', ttfrMs: null, personMs: null, outcomeMs: 15_000 });
  assert.deepEqual(checkScoreboard({ context: {}, runs: [explained] }), []);
  assert.match(renderScoreboard({ context: {}, runs: [explained] }), /explained · 2 turns · 1 visit · in 15s/);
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
  assert.equal(summary.turns, 3.5); // first attempts 1, 3, 8, 4: the mean of the middle two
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
  assert.match(markdown, /\| rest-basic-userpass \| not run \| not run \| stuck · 2 turns · 1 visit<br>“Basic auth isn't supported \/ sorry” \|/);
  assert.match(markdown, /\| rest-basic-userpass \(rerun\) \| {2}\| {2}\| stuck/);
  assert.match(markdown, /\| Codex \| 1 \| 0 \| 0 \| 1 \|/);
});

test('a read needs both times, and a count median keeps its half', () => {
  assert.ok(checkScoreboard({ context: {}, runs: [run({ personMs: null })] }).includes('runs[0].personMs is set exactly when ttfrMs is'));
  const visits = summarizeDoor([run({ row: 'mcp-open', visits: 0 }), run({ row: 'mcp-bearer', visits: 1 })], 'codex').visits;
  assert.equal(visits, 0.5);
});

const origin = 'https://lane.example.workers.dev';
const link = (id: string) => `${origin}/setup/setup_${id}#setup=abc`;

test('the person opens the link the agent sends in a message, even when tool output holds an earlier one', () => {
  const state: LinkState = { opened: new Set() };
  const codex = (item: Record<string, unknown>) => ({ type: 'item.completed', item });
  // Codex: two connect_service calls, each with its own link; the message names the second.
  assert.equal(personLink('codex', codex({ type: 'command_execution', command: 'chickpea call x connect_service', aggregated_output: `"url": "${link('one')}"` }), state), null);
  assert.equal(personLink('codex', codex({ type: 'command_execution', command: 'chickpea call x connect_service', aggregated_output: `"url": "${link('two')}"` }), state), null);
  assert.deepEqual(personLink('codex', codex({ type: 'agent_message', text: `Open the [setup page](${link('two')}) and enter your key.` }), state), { url: link('two'), from: 'message' });
  // The waiting call that follows opens nothing new.
  assert.equal(personLink('codex', { type: 'item.started', item: { type: 'command_execution', command: 'chickpea call x get_setup_status' } }, state), null);
});

test('when the agent waits with the link only in tool output, the person opens that one', () => {
  const state: LinkState = { opened: new Set() };
  const result = { type: 'user', message: { content: [{ type: 'tool_result', content: `{"setup": {"url": "${link('three')}"}}` }] } };
  const wait = { type: 'assistant', message: { content: [{ type: 'tool_use', input: { command: 'chickpea call x get_setup_status --args {}' } }] } };
  assert.equal(personLink('claude', result, state), null);
  assert.deepEqual(personLink('claude', wait, state), { url: link('three'), from: 'tool_output' });
  assert.equal(personLink('claude', wait, state), null);
  // A server URL with /oauth in it is not a setup link.
  assert.equal(personLink('claude', { type: 'assistant', message: { content: [{ type: 'text', text: 'Connecting https://mcp.example.com/mcp/oauth-dcr now.' }] } }, state), null);
});

test('reading the get_setup_status schema is not a wait', () => {
  const state: LinkState = { opened: new Set() };
  const codex = (type: string, item: Record<string, unknown>) => ({ type, item });
  assert.equal(personLink('codex', codex('item.completed', { type: 'command_execution', command: 'chickpea call x connect_service', aggregated_output: `"url": "${link('four')}"` }), state), null);
  assert.equal(personLink('codex', codex('item.started', { type: 'command_execution', command: 'chickpea-schema get_setup_status' }), state), null);
  assert.deepEqual(personLink('codex', codex('item.completed', { type: 'agent_message', text: `Open ${link('four')}` }), state), { url: link('four'), from: 'message' });
});

test('the throwaway home pins the CLI to the deployment under test and turns Codex apps off', () => {
  const home = mkdtempSync(join(tmpdir(), 'gauntlet-live-home-'));
  try {
    const plugin = join(home, 'plugin');
    mkdirSync(join(plugin, 'codex/plugins/chickpea/skills/connect-a-service'), { recursive: true });
    writeFileSync(join(home, 'tools.json'), '[]'); // present, so no deployment is contacted
    prepareHome({ client: 'codex', origin: `${origin}/`, plugin, home });
    const other = spawnSync(join(home, 'bin/chickpea'), ['call', 'https://app.example.com', 'list_agents'], { encoding: 'utf8' });
    assert.equal(other.status, 64);
    assert.match(other.stderr, /only reaches https:\/\/lane\.example\.workers\.dev\./);
    assert.match(readFileSync(join(home, 'bin/chickpea'), 'utf8'), /"https:\/\/lane\.example\.workers\.dev"\|"https:\/\/lane\.example\.workers\.dev\/"\) ;;/);
    assert.match(readFileSync(join(home, '.codex/config.toml'), 'utf8'), /\[features\]\napps = false\n/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
