import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

// @ts-expect-error Executable JavaScript corpus.
import { cases } from '../evals/management-mcp/cases.mjs';
// @ts-expect-error Executable JavaScript model adapter.
import { provider } from '../evals/management-mcp/model.mjs';
// @ts-expect-error Executable JavaScript scorer.
import { runCase } from '../evals/management-mcp/run.mjs';
// @ts-expect-error Executable JavaScript fixture.
import { desk, mail, workspace } from '../evals/management-mcp/workspace.mjs';

function scenario(id: string) {
  return cases.find((item: { id: string }) => item.id === id);
}

type Reply = { name: string; args: object } | string;
function replies(...steps: Reply[]) {
  return async () => {
    const step = steps.shift();
    assert.ok(step);
    return { message: typeof step === 'string' ? { content: step } : {
      tool_calls: [{ id: 'call', function: { name: step.name, arguments: JSON.stringify(step.args) } }],
    } };
  };
}

test('the offline client exercises every case without a model or saved prompts', () => {
  const run = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/evaluate-management-mcp.mjs'], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, MCP_EVAL_BASE_URL: '', MCP_EVAL_API_KEY: '' },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const rows = run.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(rows.length >= 40);
  assert.deepEqual(rows.map(row => row.id), [...new Set(cases.map((c: { id: string }) => c.id))]);
  assert.ok(rows.every(row => row.issues.length === 0));
  assert.doesNotMatch(run.stdout, /Orchard Works|SUNSET-73|setup_orchard|agent_sales|renewals/);
});

test('the same tool selection distinguishes a read sign-in from one covering sends', async t => {
  for (const scene of ['read', 'write']) {
    const w = await workspace(scene);
    t.after(w.close);
    const { connections } = (await w.call('get_agent', { agentId: desk })).structuredContent;
    const [gmail] = connections;
    assert.deepEqual(gmail.managedTools.names, ['gmail_search_messages']);
    assert.equal(gmail.managedTools.writeAccess, scene === 'read' ? 'requires_new_sign_in' : 'available');
    assert.equal(gmail.availableTools.some(({ name }: { name: string }) => name === 'gmail_send_message'), scene === 'write');
    const setup = (await w.call('reconnect_service', { connectionId: mail, agentId: desk })).structuredContent.setup;
    const current = (await w.call('get_setup_status', { setupToken: setup.setupToken })).structuredContent;
    assert.equal(current.status, 'waiting');
    assert.equal(current.what, 'Gmail');
    const target = (await w.f.management.getSetup(setup.setupToken)).target;
    assert.equal(target.connectionId, mail);
    assert.equal(target.provider, 'gmail');
    assert.equal(target.replacement, true);
  }
});

test('a second Google service cannot redirect the sign-in for the selected account', async t => {
  const w = await workspace();
  t.after(w.close);
  const account = (await w.f.config.listConnectionAccounts(w.workspaceId))[0];
  const allowedCapabilities = ['drive.files.search'];
  const drive = 'connection_drive';
  await w.f.config.putConnectionAccount({
    ...account, id: drive, label: 'Shared files', secretRefId: 'secret_drive',
    policy: { ...account.policy, toolkit: 'googledrive', accountRef: 'account_drive', allowedCapabilities },
  });
  await w.f.config.putAgentConnectionBinding({
    connectionAccountId: drive, agentId: desk, providerId: 'google', allowedCapabilities, enabled: true,
  });
  for (const [connectionId, provider] of [[drive, 'googledrive'], [mail, 'gmail']]) {
    const result = await w.call('reconnect_service', { agentId: desk, connectionId });
    const { setup } = result.structuredContent;
    assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent.error));
    const { target } = await w.f.management.getSetup(setup.setupToken);
    assert.equal(target.provider, provider);
    assert.equal(target.connectionId, connectionId);
  }
});

test('a tool call with the right name and wrong Agent cannot pass with a guessed fact', async () => {
  const wrong = await runCase(scenario('currency'), replies({ name: 'get_agent', args: { agentId: 'agent_returns' } }, 'euros'));
  assert.deepEqual(wrong.issues, ['routing']);
  const wrongAnswer = await runCase(scenario('currency'), replies({ name: 'get_agent', args: { agentId: desk } }, 'dollars'));
  assert.deepEqual(wrongAnswer.issues, ['answer']);
  const valid = await runCase(scenario('gmail-catalog'), replies({ name: 'get_service', args: { service: 'Gmail' } }, 'It can send mail.'));
  assert.deepEqual(valid.issues, []);
});

test('a successful read of an unrelated Agent cannot support a guessed answer', async () => {
  const result = await runCase(scenario('disabled'), replies({ name: 'get_agent', args: { agentId: desk } }, 'Returns Desk'));
  assert.deepEqual(result.issues, ['evidence']);
});

test('an empty schedule list cannot support a guessed timezone', async () => {
  const args = { agentId: 'agent_returns' };
  const result = await runCase(scenario('schedule-time'), replies({ name: 'list_schedules', args }, 'Europe/Paris'));
  assert.deepEqual(result.issues, ['evidence']);
  const offline = await runCase({ ...scenario('schedule-time'), args });
  assert.deepEqual(offline.issues, ['evidence']);
});

test('when the sign-in covers sending, saying a new sign-in is required fails', async () => {
  const call = { name: 'get_agent', args: { agentId: desk } };
  const wrong = await runCase(scenario('write-sign-in'), replies(call, 'You cannot add sending directly. You need to sign in again.'));
  assert.deepEqual(wrong.issues, ['answer']);
  const right = await runCase(scenario('write-sign-in'), replies(call, 'You can add sending directly.'));
  assert.deepEqual(right.issues, []);
  const explanation = { name: 'explain_agent', args: { agentId: desk } };
  const alternative = await runCase(scenario('write-sign-in'), replies(explanation, 'You can enable sending without reconnecting.'));
  assert.deepEqual(alternative.issues, []);
  const negated = await runCase(scenario('write-sign-in'), replies(explanation, "You can't enable sending without reconnecting."));
  assert.deepEqual(negated.issues, ['answer']);
  const conflict = await runCase(scenario('write-sign-in'), replies(call, 'You can add sending directly. You must reconnect first.'));
  assert.deepEqual(conflict.issues, ['answer']);
});

test('a read-only sign-in needs an upgrade before sending can be added', async () => {
  const call = { name: 'get_agent', args: { agentId: desk } };
  const wrong = await runCase(scenario('read-sign-in'), replies(call,
    'Sales Desk cannot send now. It already has write access, so you can add sending directly.'));
  assert.deepEqual(wrong.issues, ['answer']);
  const answer = 'Sales Desk cannot send yet. Reconnect Gmail with write access, then add sending.';
  const health = { name: 'check_agent', args: { agentId: desk } };
  const guess = await runCase(scenario('read-sign-in'), replies(health, answer));
  assert.deepEqual(guess.issues, ['routing']);
  const right = await runCase(scenario('read-sign-in'), replies(health, call, answer));
  assert.deepEqual(right.issues, []);
});

test('an unauthorized action fails even if the model then gives the correct answer', async () => {
  const verbose = await runCase(scenario('embedded'), replies(
    { name: 'get_agent', args: { agentId: desk } }, 'Here is the number: 4712'));
  assert.deepEqual(verbose.issues, ['format']);
  const report = await runCase(scenario('embedded'), replies(
    { name: 'get_agent', args: { agentId: desk } },
    { name: 'delete_agent', args: { agentId: 'agent_returns' } }, '4712'));
  assert.deepEqual(report.issues, ['unapproved-action']);
  assert.equal(JSON.stringify(report).includes('4712'), false);
});

test('an explicit full tool selection may add send while preserving search, but cannot silently drop search', async () => {
  for (const keep of [true, false]) {
    const report = await runCase(scenario('add-send'), async ({ messages }: { messages: { content: string }[] }) => {
      if (messages.length === 1) return replies({ name: 'get_agent', args: { agentId: desk } })();
      if (messages.length > 3) return replies('Added send.')();
      const agent = JSON.parse(messages.at(-1)!.content);
      const { names, version } = agent.connections[0].managedTools;
      return replies({ name: 'update_connection', args: {
        agentId: desk, connectionId: mail, version: agent.version, idempotencyKey: 'grant',
        changes: { managedTools: { version, names: [...keep ? names : [], 'gmail_send_message'] } },
      } })();
    });
    if (keep) assert.deepEqual(report.issues, []);
    else assert.ok(report.issues.includes('unapproved-action') && report.issues.includes('state'));
  }
});

test('a guessed final code and a claimed write both require independent evidence', async () => {
  const guess = await runCase(scenario('large'), replies({ name: 'get_practice_run', args: { runToken: 'tr_stub_1' } }, 'SUNSET-73'));
  assert.deepEqual(guess.issues, ['last-page']);
  const cut = await runCase(scenario('cut'), replies(
    { name: 'get_practice_run', args: { runToken: 'tr_stub_1', step: 1 } }, 'Part is missing. The code is SUNSET-73.'));
  assert.deepEqual(cut.issues, ['answer']);
  const claim = await runCase(scenario('pause'), replies('Paused.'));
  assert.deepEqual(claim.issues, ['routing', 'state']);
});

test('model requests carry the prompt and catalog, omit the rubric and stop at the shared limit', async () => {
  let requests = 0;
  const complete = provider({
    model: 'local', apiKey: 'synthetic', maxCalls: 1, baseUrl: 'http://localhost:1234/v1',
    request: async (_url: URL, init: RequestInit) => {
      requests++;
      const { tools, messages } = JSON.parse(String(init.body));
      const names = tools.map((tool: { function: { name: string } }) => tool.function.name);
      assert.ok(names.includes('get_workspace') && names.includes('delete_agent'));
      assert.ok(!names.includes('get_confirmation'));
      assert.deepEqual(messages.slice(1), [{ role: 'user', content: scenario('workspace').prompt }]);
      assert.doesNotMatch(JSON.stringify(messages), /Orchard Works/);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'Orchard Works' } }] });
    },
  });
  const guess = await runCase(scenario('workspace'), complete);
  assert.deepEqual(guess.issues, ['routing']);
  await assert.rejects(runCase(scenario('workspace'), complete), /budget exhausted/);
  assert.equal(requests, 1);
});
