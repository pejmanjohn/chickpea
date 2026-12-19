import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import type { ConnectionAccount } from '../src/config/types.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import {
  authorityFixture,
  createAgent,
  grant,
  MEMBER_SLACK_USER,
  slackFacts,
  type Fixture,
  type Person,
} from './helpers/management-authority-fixture.ts';

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, unknown> };
  isError?: boolean;
};
type Call = (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;
type Row = {
  scheduleId: string;
  version: string;
  description?: string;
  requiredConnections: string[];
  runsAs: { you: boolean; name?: string };
};

/**
 * One workspace where Maya, a member, created the Ops Agent and is in both
 * Channels; the Owner is in #ops only. Ops has a team Tickets API, a team
 * CRM and Maya's own CRM. The two CRMs share a provider, so get_agent names
 * each by its account, as it would any two connections that share one.
 */
async function harness(t: TestContext, suffix: string) {
  let owner: Person | undefined;
  const f = await authorityFixture(suffix, {
    slackFacts: async (workspaceId) => slackFacts(
      {
        C_OPS: { name: 'ops', private: false, member: true, archived: false },
        C_PRIVATE: { name: 'leads', private: true, member: true, archived: false },
      },
      { [owner!.user.slackUserId]: ['C_OPS'], [MEMBER_SLACK_USER]: ['C_OPS', 'C_PRIVATE'] },
    )(workspaceId),
  });
  owner = f.owner;
  t.after(() => f.close());
  await createAgent(f, f.member, 'agent_ops', { name: 'Ops' });
  await grant(f, 'agent_ops', 'C_OPS');
  await grant(f, 'agent_ops', 'C_PRIVATE');
  const api = (host: string) => ({
    kind: 'api' as const, allowedHosts: [host], pathPrefixes: ['/v1/'], headerName: 'Authorization',
    allowedMethods: ['GET' as const], authMode: 'credential' as const,
  });
  for (const account of [
    { id: 'connection_tickets', providerId: 'tickets', label: 'Tickets', ownerKind: 'team', policy: api('api.tickets.example') },
    { id: 'connection_crm_team', providerId: 'crm', label: 'CRM', ownerKind: 'team', policy: api('api.crm.example') },
    {
      id: 'connection_crm_maya', providerId: 'crm', label: 'Maya\'s CRM', ownerKind: 'member',
      ownerMembershipId: f.member.membership.id, policy: api('api.crm.example'),
    },
  ]) {
    await f.config.putConnectionAccount({
      ...account, workspaceId: f.workspaceId, createdByMembershipId: f.member.membership.id,
      secretRefId: `secret_${account.id}`, lifecycle: 'ready',
    } as never, 0, 'system');
    await f.config.putAgentConnectionBinding({
      agentId: 'agent_ops', connectionAccountId: account.id, providerId: account.providerId, allowedCapabilities: [], enabled: true,
    }, 'system');
  }
  return { f, maya: caller(f, f.member, 'member', suffix), owner: caller(f, f.owner, 'owner', suffix) };
}

function caller(f: Fixture, person: Person, role: 'owner' | 'member', suffix: string): Call {
  const principal: McpAuthenticatedPrincipal = {
    betterAuthUserId: person.binding.betterAuthUserId ?? `ba_${role}`,
    userId: person.user.id,
    membershipId: person.membership.id,
    organizationId: person.membership.organizationId,
    role,
    clientId: `client_${suffix}`,
  };
  const handler = createMcpHandler(
    () => createWorkspaceManagementMcpServer({ principal, service: f.service, baseUrl: 'https://chickpea.example.test' }),
    { legacy: 'stateless' },
  );
  return async (name, args = {}) => {
    const response = await handler.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }));
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const json = body.trimStart().startsWith('{')
      ? body
      : body.split('\n').find((line) => line.startsWith('data: '))!.slice('data: '.length);
    return (JSON.parse(json) as { result: ToolResult }).result;
  };
}

function structured(result: ToolResult): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(result.structuredContent, JSON.stringify(result));
  return result.structuredContent;
}

function errorOf(result: ToolResult, code: string): Record<string, unknown> {
  assert.equal(result.isError, true, JSON.stringify(result));
  const error = result.structuredContent?.error;
  assert.ok(error, JSON.stringify(result));
  assert.equal(error.code, code, JSON.stringify(error));
  return error;
}

const DIGEST = {
  agentId: 'agent_ops',
  channelId: 'C_OPS',
  name: 'Morning digest',
  description: 'What the ops team needs before standup.',
  task: 'Summarize new tickets and the deals they mention.',
  when: { cron: '0 9 * * 1-5' },
  timezone: 'UTC',
  post: 'always',
};

async function row(call: Call): Promise<Row> {
  const [listed, ...others] = structured(await call('list_schedules', { agentId: 'agent_ops' })).schedules as Row[];
  assert.deepEqual(others, []);
  return listed!;
}

async function saved(f: Fixture) {
  const [routine] = await f.routines.listRoutines(f.workspaceId);
  return { description: routine!.description, required: (await f.config.getAgentScheduleReference(routine!.id))!.requiredConnectionAccountIds };
}

async function connectionIds(call: Call): Promise<string[]> {
  return (structured(await call('get_agent', { agentId: 'agent_ops' })).connections as Array<{ connectionId: string }>)
    .map(({ connectionId }) => connectionId);
}

// Defect caught: list_schedules returning neither a schedule's connections nor its description, so a task change had nothing to resend
// and a save that left the description out cleared it; or a connectionId that maps back to another account that shares its provider.
test('list_schedules returns the connections a schedule uses as get_agent names them, and a task change that sends them back keeps them', async (t) => {
  const { f, maya } = await harness(t, 'resend');
  structured(await maya('save_schedule', { ...DIGEST, requiredConnections: ['tickets', 'connection_crm_maya'], idempotencyKey: 'create' }));
  const created = await row(maya);
  assert.deepEqual(created.requiredConnections, ['connection_crm_maya', 'tickets']);
  assert.equal(created.description, DIGEST.description);
  const listedOnAgent = await connectionIds(maya);
  assert.ok(created.requiredConnections.every((id) => listedOnAgent.includes(id)), `get_agent lists each: ${listedOnAgent.join(', ')}`);

  structured(await maya('save_schedule', {
    ...DIGEST, description: undefined, scheduleId: created.scheduleId, version: created.version,
    task: 'Summarize new tickets, newest first.', when: { keep: true }, requiredConnections: created.requiredConnections,
    idempotencyKey: 'task-change',
  }));
  assert.deepEqual(await saved(f), {
    description: DIGEST.description,
    required: ['connection_crm_maya', 'connection_tickets'],
  }, 'the same accounts, never the team CRM in place of Maya\'s, and the description kept');
  const changed = await row(maya);
  assert.deepEqual([changed.description, changed.requiredConnections], [DIGEST.description, created.requiredConnections]);

  structured(await maya('save_schedule', {
    ...DIGEST, description: '', scheduleId: changed.scheduleId, version: changed.version, when: { keep: true },
    task: 'Summarize new tickets, newest first.', idempotencyKey: 'clear',
  }));
  assert.equal((await saved(f)).description, '', 'an explicit empty description clears it');
  assert.equal((await row(maya)).description, undefined);
});

// Defect caught: a resent set with a connection that needs attention refused with the save's generic "A required account is unavailable."
test('a task change that sends back a connection that isn\'t ready says which one and why', async (t) => {
  const { f, maya } = await harness(t, 'not-ready');
  structured(await maya('save_schedule', { ...DIGEST, requiredConnections: ['tickets'], idempotencyKey: 'create' }));
  const created = await row(maya);
  const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === 'connection_tickets')!;
  await f.config.putConnectionAccount({ ...account, lifecycle: 'needs_attention' } as ConnectionAccount as never, account.revision, 'system');

  const refused = errorOf(await maya('save_schedule', {
    ...DIGEST, scheduleId: created.scheduleId, version: created.version, task: 'Summarize urgent tickets.',
    when: { keep: true }, requiredConnections: created.requiredConnections, idempotencyKey: 'task-change',
  }), 'invalid_input');
  assert.deepEqual([refused.message, refused.nextStep], [
    'Tickets needs attention, so a schedule can\'t use it yet.',
    'check_agent gives the fix. Or send requiredConnections without it.',
  ]);
});

// Defect caught: the Owner resending a list with Maya's own CRM, or taking the schedule over, refused with the save's generic
// "A required account is unavailable." that names neither the connection nor who can change the schedule.
test('a schedule that uses another person\'s own connection says who can change its task, and taking it over lets you', async (t) => {
  const { f, maya, owner } = await harness(t, 'not-yours');
  structured(await maya('save_schedule', { ...DIGEST, requiredConnections: ['tickets', 'connection_crm_maya'], idempotencyKey: 'create' }));
  const listed = await row(owner);
  assert.deepEqual(listed.requiredConnections, ['connection_crm_maya', 'tickets'], 'Maya\'s CRM keeps its saved id');
  assert.equal((await connectionIds(owner)).includes('connection_crm_maya'), false, 'the Owner\'s get_agent doesn\'t list it');

  const change = {
    ...DIGEST, scheduleId: listed.scheduleId, version: listed.version, task: 'Summarize urgent tickets.', when: { keep: true },
  };
  const refused = errorOf(await owner('save_schedule', { ...change, requiredConnections: listed.requiredConnections, idempotencyKey: 'owner-edit' }), 'invalid_input');
  assert.deepEqual([refused.message, refused.nextStep], [
    'requiredConnections names a connection you can\'t use: connection_crm_maya. A schedule is saved only with connections the person ' +
      'saving it can use, and that is another person\'s own connection or one not on this Agent.',
    'If it is another person\'s own connection, they can make the change, or take_over_schedule with your own connectionIds from ' +
      'get_agent makes the schedule run as you and then you can. If it is not on the Agent, send the connectionIds from get_agent the task uses instead.',
  ]);
  const kept = errorOf(await owner('take_over_schedule', { scheduleId: listed.scheduleId, version: listed.version, idempotencyKey: 'keep' }), 'invalid_input');
  assert.deepEqual([kept.message, kept.nextStep], [
    'This schedule uses a connection you can\'t use: connection_crm_maya. A schedule you take over runs with your own connections, ' +
      'and that is another person\'s own connection or one not on this Agent.',
    'Send requiredConnections: the connectionIds from get_agent the task uses, yours in place of that one.',
  ]);
  assert.deepEqual((await saved(f)).required, ['connection_crm_maya', 'connection_tickets'], 'nothing changed');

  structured(await owner('take_over_schedule', {
    scheduleId: listed.scheduleId, version: listed.version, requiredConnections: ['crm', 'tickets'], idempotencyKey: 'take-over',
  }));
  const taken = await row(owner);
  assert.deepEqual(taken.requiredConnections, ['crm', 'tickets']);
  structured(await owner('save_schedule', {
    ...change, version: taken.version, requiredConnections: taken.requiredConnections, idempotencyKey: 'owner-edit-after',
  }));
  assert.deepEqual(await saved(f), { description: DIGEST.description, required: ['connection_crm_team', 'connection_tickets'] });
});

// Defect caught: list_schedules naming whom a schedule runs as by who created it, so after a take-over its creator still read
// runsAs as themselves and the person it now runs as read it as someone else.
test('after a take-over, list_schedules names the person a schedule runs as now, not who created it', async (t) => {
  const { owner, maya } = await harness(t, 'runs-as');
  structured(await owner('save_schedule', { ...DIGEST, requiredConnections: ['tickets'], idempotencyKey: 'create' }));
  const created = await row(owner);
  assert.deepEqual(created.runsAs, { you: true, name: 'Owner' });
  assert.deepEqual((await row(maya)).runsAs, { you: false }, 'a member doesn\'t see the team, so no name');

  structured(await maya('take_over_schedule', {
    scheduleId: created.scheduleId, version: created.version, requiredConnections: ['tickets'], idempotencyKey: 'take-over',
  }));
  assert.deepEqual((await row(owner)).runsAs, { you: false, name: 'Maya Member' });
  assert.deepEqual((await row(maya)).runsAs, { you: true, name: 'Maya Member' });
});

// Defect caught: a save by someone Chickpea shows no description to clearing the description they never saw.
test('a save that leaves out a description the caller can\'t read asks for one instead of clearing it', async (t) => {
  const { f, owner } = await harness(t, 'unreadable');
  // An Owner may schedule an Agent in a private Channel they aren't in, and then can't read what they saved.
  structured(await owner('save_schedule', { ...DIGEST, channelId: 'C_PRIVATE', requiredConnections: ['tickets'], idempotencyKey: 'create' }));
  const listed = await row(owner);
  assert.equal(listed.description, undefined);
  const change = {
    ...DIGEST, description: undefined, channelId: undefined, scheduleId: listed.scheduleId, version: listed.version,
    when: { keep: true }, requiredConnections: listed.requiredConnections,
  };
  const refused = errorOf(await owner('save_schedule', { ...change, idempotencyKey: 'blind' }), 'invalid_input');
  assert.equal(refused.message, 'Chickpea can\'t show you this schedule\'s description, so saving it would clear it. Send description, or "" for none.');
  assert.equal((await saved(f)).description, DIGEST.description);
  structured(await owner('save_schedule', { ...change, description: 'Leads for the week.', idempotencyKey: 'described' }));
  assert.equal((await saved(f)).description, 'Leads for the week.');
});
