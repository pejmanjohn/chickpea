import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { createAdminRoutes } from '../src/admin/routes.ts';
import { AuthorizationError } from '../src/auth/permissions.ts';
import { createManagementSetupRoutes } from '../src/management/setup-routes.ts';
import { FIVE_ZERO_TOOLS } from '../src/management/mcp-v5/tools.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';
import { AGENT, recipeAgent, recipeKit } from './helpers/agent-recipe-setup.ts';

const source = (file: string) => readFileSync(new URL('../src/' + file + '.ts', import.meta.url), 'utf8');

// Walk the actual Hono table, including generated routes. Every new mutation
// must reach the fence or have a documented reason why it should not.
test('all Agent mutations pass the session editor through the Admin gate', async t => {
  const { config, configLogic, db } = recipeKit();
  t.after(() => db.close());
  await config.createAgent(recipeAgent());
  const visits: string[][] = [];
  t.mock.method(configLogic, 'suspendAgentFunding', (id: string, member: string) => {
    visits.push([id, member]);
    throw new AuthorizationError(); // Never run a real mutation in this enumeration.
  });
  const app = createAdminRoutes({ store: config, ...testAdminAuthority('fixture') });
  const exceptions = new Map<string, string>([
    ['PUT funding', 'creator-only comparison and write'],
    ['POST mcp/test', 'discovery only'],
    ['POST connections/:connectionAccountId/files/search', 'file search only'],
    ...['upload', 'messages', 'press', 'stop', 'new'].map(route =>
      ['POST chat/' + route, 'conversation only, approved edits execute through management'] as const),
  ] as const);
  t.mock.method(configLogic, 'getAgentScheduleReference', () => ({ agentId: AGENT }));
  const missed: string[] = [];
  for (const { method, path } of app.routes) {
    const match = /^\/admin\/api\/agents\/:[^/]+(.*)$/.exec(path);
    const schedule = path.startsWith('/admin/api/audit/scheduled_work/routines/');
    if ((!match && !schedule) || ['GET', 'HEAD', 'OPTIONS', 'ALL'].includes(method)) continue;
    const label = method + ' ' + (match ? match[1]!.slice(1) : path);
    if (exceptions.delete(label)) continue;
    const url = path.replace(/^\/admin\/api\/agents\/:[^/]+/, '/admin/api/agents/' + AGENT).replace(/:\w+/g, 'fixture');
    visits.length = 0;
    await app.request('http://localhost' + url, {
      method, body: '{}', headers: testAdminHeaders('fixture', { 'content-type': 'application/json' }),
    });
    if (visits.length !== 1 || visits[0]![0] !== AGENT || visits[0]![1] !== 'membership_test_owner') missed.push(label);
  }
  assert.deepEqual([...exceptions.keys()], []);
  assert.deepEqual(missed, []);
  assert.ok(app.routes.some(route => route.path.endsWith('/credential')));
});

test('indirect edits resolve the affected Agent before writing', () => {
  const admin = createAdminRoutes();
  const other = admin.routes.filter(({ method, path }) =>
    !['ALL', 'GET', 'HEAD', 'OPTIONS'].includes(method) &&
    /^\/admin\/api\/(?:slack-apps\/agents\/|connections\/|agents$)/.test(path));
  assert.deepEqual(other.map(({ method, path }) => method + ' ' + path).sort(), [
    'POST /admin/api/agents', // A fresh Agent has no existing choice.
    'POST /admin/api/connections/:connectionAccountId/revoke',
    'POST /admin/api/connections/managed/recover', // Only unbound malformed attempts.
    'POST /admin/api/slack-apps/agents/:agentId/cancel',
    'POST /admin/api/slack-apps/agents/:agentId/start',
  ]);
  assert.match(source('admin/routes'), /withAgentEdit\(store\(c\), principal.membershipId, \[binding\?\.agentId\], \(\) => service.revoke/);
  assert.match(source('slack/agent-apps/service'), /updateAgent\(agent.id, \{ slackPresence \}, agent.revision, editor\)/);
  const setup = source('management/setup-routes');
  for (const { method, path } of createManagementSetupRoutes().routes) {
    if (method === 'ALL' || path === '/setup/:setupOperationId' && method === 'GET' ||
        path === '/setup/:setupOperationId/exchange' && method === 'POST') continue; // Display and session exchange.
    const body = setup.split("app." + method.toLowerCase() + "('" + path + "',")[1]?.split('\n  });')[0];
    assert.match(body ?? '', /requireBrowserSetup\(|completeManagementMcpOAuthCallback\(|completeAuthorizationCodeCallback\(/, path);
  }
  for (const callback of ['completeManagementMcpOAuthCallback', 'completeAuthorizationCodeCallback']) {
    assert.match(setup.split('async function ' + callback + '(')[1]!.split('\n}')[0]!, /requireBrowserSetup\(/);
  }
  assert.match(setup, /setupEdits.run\(c, next\)/);
  assert.match(source('routines/commands'), /withAgentEdit\(config, turn.actorMembershipId/);
});

// Follow the tool's registered handler and its local helpers to the service.
// Keep the list closed even for a new tool that happens to reuse a handler.
test('management writes reach the shared executor, setup gate or an explicit exception', () => {
  const changes = [
    'create_agent', 'update_agent', 'update_agent_memory', 'archive_agent', 'restore_agent', 'delete_agent',
    'add_agent_to_channel', 'remove_agent_from_channel', 'import_skill_from_github', 'upload_skill_files',
    'set_agent_skill', 'connect_service', 'reconnect_service', 'update_connection', 'remove_connection',
    'remove_website_login', 'set_agent_repositories', 'save_schedule', 'pause_schedule', 'resume_schedule',
    'run_schedule_now', 'take_over_schedule', 'delete_schedule', 'confirm_change', 'undo_change',
  ];
  const exceptions = [
    // Work items and hosted previews have no effect on the Agent definition.
    'create_board_task', 'claim_board_task', 'update_board_task', 'ask_board_task', 'complete_board_task',
    'practice_agent', 'preview_schedule',
    // Installation, membership and client settings.
    'save_channel_settings', 'set_workspace_model', 'connect_model_provider', 'remove_model_provider_key',
    'update_member', 'disconnect_app',
    // Retire a proposal or a link without applying its change.
    'decline_change', 'cancel_setup_link',
  ];
  const writes = Object.entries(FIVE_ZERO_TOOLS).filter(([, tool]) => 'write' in tool && tool.write);
  assert.deepEqual(writes.map(([name]) => name).sort(), [...changes, ...exceptions].sort());
  const tools = source('management/mcp-v5/tools');
  const functions = new Map<string, string>();
  for (const file of ['writes', 'connections', 'removals', 'changes']) {
    const body = source('management/mcp-v5/' + file);
    for (const match of body.matchAll(/^(?:export )?(?:async )?function (\w+)\b[\s\S]*?^}/gm)) {
      functions.set(match[1]!, match[0]);
    }
  }
  function reachesService(body: string, seen = new Set<string>()): boolean {
    if (/\.service\.(applyWorkspaceChanges|confirmWorkspaceChange|undoWorkspaceChange|importSkill|uploadSkills|manageAgentSkill|prepareConnectorSetup)\(/.test(body)) return true;
    for (const [, name] of body.matchAll(/\b(\w+)\(/g)) {
      if (!name || seen.has(name) || !functions.has(name)) continue;
      seen.add(name);
      if (reachesService(functions.get(name)!, seen)) return true;
    }
    return false;
  }
  for (const name of changes) {
    const handler = tools.split('  ' + name + ': tool({')[1]!.split('\n  }),')[0]!.split('run:')[1]!;
    assert.ok(reachesService(handler), name);
  }
  const service = source('management/service');
  for (const executor of ['applyImmediate', 'applyConfirmed']) {
    const calls = service.split('\n').filter(line => line.includes('this.' + executor + '('));
    assert.ok(calls.some(line => line.includes('this.agentWrite(actor, operation,')), executor);
    assert.ok(calls.every(line => line.includes('this.agentWrite(') ||
      line.includes('this.applyImmediate(actor, proposalId, operation, immediatePrepared)')));
  }
  assert.match(service, /withAgentEdit\(this.stores.config, actor.membershipId, ids, write\)/);
  for (const method of ['saveConnectionKey', 'saveMcpOAuthAppClientId', 'saveApiOAuthAppClientId']) {
    assert.ok(service.split('  async ' + method + '(')[1]!.split('\n  }')[0]!.includes('this.agentWrite('), method);
  }
  assert.match(source('management/setup-routes'), /setupEdits.begin\(c, dependencies.config, agent.id, principal.membershipId\)/);
  assert.match(source('admin/routes'), /oauthEdits.begin\(c, store\(c\), authority.agentId, authority.membershipId\)/);
  assert.match(source('config/agent-recipe-store'), /carryFunding\(/);
});

test('only creator reads load the comparison module, and old credential saves have an unverified editor', () => {
  const worker = source('cloudflare');
  const read = worker.split('async configGetAgentFunding(')[1]!.split('\n  }')[0]!;
  assert.match(read, /creator === undefined\) return .*replyFunding.*\n.*import\('\.\/config\/agent-funding.ts'\)/);
  assert.match(worker, /markApiCredentialReady\(target, editor \?\? 'unverified'\)/);
});

test('candidate promotion tests the refreshed payer before restoring credential attribution', () => {
  const admission = source('channels/slack-admission');
  assert.match(admission, /payer = turnPayer\([^;]+;\s+assignment = funding.kind === 'engine' [^:]+: payer \? assignment : await withAdmittedModelCredential/);
});
