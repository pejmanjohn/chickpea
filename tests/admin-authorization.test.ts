import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createAdminRoutes } from '../src/admin/routes.ts';
import {
  canEditAgent,
  permissionForRole,
  requireAgentChannelPublication,
  requirePermission,
} from '../src/auth/permissions.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { provisionSlackInteractionMember } from '../src/auth/slack-admission.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { SqliteIdentityStore } from '../src/identity/store.ts';
import { agentRoutineDeletion, SqliteRoutineStore } from '../src/routines/store.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';
import { buildZip, skillMarkdown } from './helpers/zip.ts';

function principal(role: AuthPrincipal['role']): AuthPrincipal {
  return {
    userId: `user_${role}`, membershipId: `membership_${role}`, organizationId: 'org_oss',
    role, authenticatorKind: 'better_auth', credentialId: 'session_test',
    correlationId: 'request_test', machine: false,
  };
}

test('team authority is split so Admin can inspect but only Owner can mutate membership', () => {
  assert.equal(permissionForRole('member').has('agent.create'), true);
  assert.equal(permissionForRole('member').has('connection.create_personal'), true);
  assert.equal(permissionForRole('member').has('connection.create_team'), false);
  assert.equal(permissionForRole('member').has('team.view'), false);
  assert.equal(permissionForRole('owner').has('auth.manage'), true);
  assert.equal(permissionForRole('admin').has('admin.configure'), true);
  assert.equal(permissionForRole('admin').has('connection.create_team'), true);
  assert.equal(permissionForRole('admin').has('auth.manage'), false);
  assert.equal(permissionForRole('admin').has('team.view'), true);
  assert.equal(permissionForRole('admin').has('team.manage_members'), false);
  assert.equal(permissionForRole('admin').has('team.manage_owners'), false);
  assert.equal(permissionForRole('owner').has('team.manage_members'), true);
  assert.equal(permissionForRole('owner').has('team.manage_owners'), true);
  assert.doesNotThrow(() => requirePermission(principal('admin'), 'admin.configure'));
  assert.doesNotThrow(() => requirePermission(principal('admin'), 'team.view'));
  assert.throws(() => requirePermission(principal('admin'), 'auth.manage'), /forbidden/i);
});

test('Agent collaboration and Slack Channel membership are separate authority checks', () => {
  const creator = principal('member');
  const other = { ...principal('member'), membershipId: 'membership_other' };
  const admin = principal('admin');
  const agent = {
    creatorMembershipId: creator.membershipId,
    editPolicy: 'creator_and_admins' as const,
  };
  assert.equal(canEditAgent(creator, agent), true);
  assert.equal(canEditAgent(admin, agent), true);
  assert.equal(canEditAgent(other, agent), false);
  assert.equal(canEditAgent(other, { ...agent, editPolicy: 'all_workspace_members' }), true);
  assert.doesNotThrow(() => requireAgentChannelPublication(creator, agent, true));
  assert.throws(
    () => requireAgentChannelPublication(admin, agent, false),
    /forbidden/i,
    'Admin authority cannot publish into a Channel the actor does not belong to',
  );
});

test('deployment/shared token cannot become a product principal', async () => {
  const identity = new SqliteIdentityStore(':memory:');
  try {
    const app = createAdminRoutes({ identity });
    assert.equal((await app.request('https://app.example/admin', {
      headers: { authorization: 'Bearer deployment-token' },
    })).status, 503);
  } finally {
    identity.close();
  }
});

test('shared Slack reconnect is POST-only and requires Admin configuration authority', async () => {
  const member = principal('member');
  const app = createAdminRoutes(testAdminAuthority('member-token', undefined, undefined, member));

  const get = await app.request('http://localhost/admin/slack-gateway/reconnect', {
    headers: testAdminHeaders('member-token'),
  });
  assert.equal(get.status, 405);
  assert.deepEqual(await get.json(), { error: 'method_not_allowed' });

  const post = await app.request('http://localhost/admin/slack-gateway/reconnect', {
    method: 'POST',
    headers: testAdminHeaders('member-token'),
  });
  assert.equal(post.status, 403);
});

test('an Agent editor may take over Runs as but cannot grant another member authority', async () => {
  const identity = new SqliteIdentityStore(':memory:');
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const routines = new SqliteRoutineStore(':memory:');
  try {
    const owner = await createSlackOwner(identity, {
      teamId: 'T_TEST',
      userId: 'U_OWNER',
      suffix: 'admin-schedule-authority',
    });
    const other = await provisionSlackInteractionMember({
      identity,
      slackTeamId: 'T_TEST',
      botUserId: 'U_BOT',
      user: {
        id: 'U_OTHER',
        teamId: 'T_TEST',
        displayName: 'Other member',
        email: 'other@example.test',
        deleted: false,
        bot: false,
        appUser: false,
        restricted: false,
        ultraRestricted: false,
        stranger: false,
      },
    });
    assert.ok(other.resolution);
    const agent = await config.createAgent({
      id: 'agent_schedule',
      name: 'Schedule Agent',
      instructions: 'Run scheduled work.',
      enabled: true,
      lifecycle: 'active',
      creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins',
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    const unavailableConnection = await config.putConnectionAccount({
      id: 'connection_schedule_unavailable', workspaceId: 'T_TEST', ownerKind: 'team',
      createdByMembershipId: owner.membership.id, providerId: 'google', label: 'Shared Gmail',
      policy: {
        kind: 'managed', adapterId: 'composio', toolkit: 'gmail',
        principalRef: 'principal_schedule_unavailable',
        accountRef: 'account_schedule_unavailable',
        allowedCapabilities: ['gmail.messages.search'],
      },
      secretRefId: 'secret_schedule_unavailable', lifecycle: 'needs_attention',
    }, 0, 'system');
    await config.putAgentConnectionBinding({
      agentId: agent.id, connectionAccountId: unavailableConnection.id,
      providerId: unavailableConnection.providerId,
      allowedCapabilities: ['gmail.messages.search'], enabled: true,
    }, 'system');
    const reference = await config.putAgentScheduleReference({
      scheduleId: 'schedule_authority',
      agentId: agent.id,
      workspaceId: 'T_TEST',
      channelId: 'C_TEST',
      createdByMembershipId: other.resolution.membership.id,
      runsAsMembershipId: other.resolution.membership.id,
      authorityReceiptId: 'receipt_other',
      requiredConnectionAccountIds: [unavailableConnection.id],
      connectionPauseAccountIds: [unavailableConnection.id],
      state: 'needs_attention',
    }, undefined, 'system');
    const nextRunAt = Date.now() + 60 * 60_000;
    const savedRoutine = await routines.save({
      actorId: other.resolution.membership.id,
      actorClass: 'member',
      workspaceId: 'T_TEST',
      channelId: 'C_TEST',
      draft: {
        action: 'create',
        routineId: reference.scheduleId,
        definition: {
          name: 'Schedule authority', description: 'Test authority takeover.',
          taskText: 'Run scheduled work.', triggerKind: 'schedule',
          scheduleInput: '0 * * * *',
          scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 * * * *' }),
          timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1',
        },
        nextRunAt,
        projectedDailyStarts: 1,
        reservations: [{ windowStart: nextRunAt, count: 1 }],
      },
      idempotencyKey: 'create:schedule_authority',
    }, 'system');
    const pausedRoutine = await routines.control({
      routineId: savedRoutine.id,
      expectedVersion: savedRoutine.version,
      action: 'pause',
      actorId: other.resolution.membership.id,
      actorClass: 'member',
      reasonCode: 'connection_unavailable',
      idempotencyKey: 'pause:schedule_authority',
    }, 'system');
    assert.equal(pausedRoutine.state, 'paused');
    const ownerPrincipal: AuthPrincipal = {
      userId: owner.user.id,
      membershipId: owner.membership.id,
      organizationId: owner.membership.organizationId,
      role: 'owner',
      authenticatorKind: 'test_slack_session',
      credentialId: 'session_schedule_owner',
      correlationId: 'request_schedule_owner',
      machine: false,
    };
    const app = createAdminRoutes({
      store: config,
      routines,
      ...testAdminAuthority('owner-token', undefined, identity, ownerPrincipal),
    });
    const endpoint = `http://localhost/admin/api/agents/${agent.id}/schedules/${reference.scheduleId}/reassign`;
    const headers = testAdminHeaders('owner-token', { 'content-type': 'application/json' });

    const delegated = await app.request(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        expectedAuthorityRevision: reference.revision,
        runsAsMembershipId: other.resolution.membership.id,
      }),
    });
    assert.equal(delegated.status, 403);

    const takeover = await app.request(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        expectedAuthorityRevision: reference.revision,
        runsAsMembershipId: owner.membership.id,
      }),
    });
    assert.equal(takeover.status, 200, await takeover.clone().text());
    const takeoverBody = await takeover.json() as Record<string, any>;
    assert.equal(takeoverBody.reference.runsAsMembershipId, owner.membership.id);
    assert.equal(takeoverBody.reference.state, 'needs_attention');
    assert.deepEqual(takeoverBody.reference.connectionPauseAccountIds, [unavailableConnection.id]);
    assert.equal(takeoverBody.routine.state, 'paused');
    const latestUnavailableConnection = (await config.listConnectionAccounts('T_TEST'))
      .find(({ id }) => id === unavailableConnection.id)!;
    await config.putConnectionAccount({
      ...latestUnavailableConnection,
      lifecycle: 'ready',
    }, latestUnavailableConnection.revision, 'system');
    const activeAuthority = await app.request(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        expectedAuthorityRevision: takeoverBody.reference.revision,
        runsAsMembershipId: owner.membership.id,
      }),
    });
    assert.equal(activeAuthority.status, 200, await activeAuthority.clone().text());
    const activeAuthorityBody = await activeAuthority.json() as Record<string, any>;
    assert.equal(activeAuthorityBody.reference.state, 'active');
    assert.equal(
      activeAuthorityBody.routine.state,
      'paused',
      'Runs-as reassignment must not acknowledge a non-authority pause',
    );
    assert.equal(activeAuthorityBody.routine.pausedReason, 'connection_unavailable');
    const resumedForSystemPause = await routines.control({
      routineId: activeAuthorityBody.routine.id,
      expectedVersion: activeAuthorityBody.routine.version,
      action: 'resume',
      actorId: owner.membership.id,
      actorClass: 'operator',
      idempotencyKey: 'resume:before-credential-pause',
    }, 'system');
    const credentialPaused = await routines.control({
      routineId: resumedForSystemPause.id,
      expectedVersion: resumedForSystemPause.version,
      action: 'pause',
      actorId: owner.membership.id,
      actorClass: 'system',
      reasonCode: 'credential_unavailable',
      idempotencyKey: 'pause:credential-unavailable',
    }, 'system');
    assert.equal(credentialPaused.state, 'paused');
    const repairedCredentialPause = await app.request(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        expectedAuthorityRevision: activeAuthorityBody.reference.revision,
        runsAsMembershipId: owner.membership.id,
      }),
    });
    assert.equal(
      repairedCredentialPause.status,
      200,
      await repairedCredentialPause.clone().text(),
    );
    const repairedCredentialBody = await repairedCredentialPause.json() as Record<string, any>;
    assert.equal(repairedCredentialBody.reference.state, 'active');
    assert.equal(repairedCredentialBody.routine.state, 'active');
  } finally {
    routines.close();
    config.close();
    identity.close();
  }
});


test('Members can resolve public skills without gaining shared GitHub App access', async (t) => {
  const app = createAdminRoutes(testAdminAuthority('member-token', undefined, undefined, principal('member')));
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith('/repos/acme/public-skills')) {
      return Response.json({ default_branch: 'main' });
    }
    if (url.includes('/commits/main')) return new Response('1'.repeat(40));
    if (url.includes('/git/trees/' + '1'.repeat(40))) {
      return Response.json({ tree: [{ path: 'skills/example/SKILL.md', type: 'blob' }] });
    }
    if (url.includes('raw.githubusercontent.com/acme/public-skills/')) {
      return new Response('---\nname: example\ndescription: Public test skill.\n---\n# Instructions');
    }
    return new Response('', { status: 404 });
  });
  const resolve = (source: string) => app.request('http://localhost/admin/api/skills/resolve', {
    method: 'POST',
    headers: testAdminHeaders('member-token', { 'content-type': 'application/json' }),
    body: JSON.stringify({ source }),
  });
  const response = await resolve('acme/public-skills');
  assert.equal(response.status, 200);
  const body = await response.json() as { resolution: { skills: Array<{ name: string }> } };
  assert.deepEqual(body.resolution.skills.map((skill) => skill.name), ['example']);

  requests.length = 0;
  const inaccessible = await resolve('acme/private-skills');
  assert.equal(inaccessible.status, 404);
  assert.deepEqual(requests, ['https://api.github.com/repos/acme/private-skills']);

  const unauthenticated = await app.request('http://localhost/admin/api/skills/resolve', {
    method: 'POST', body: JSON.stringify({ source: 'acme/public-skills' }),
  });
  assert.equal(unauthenticated.status, 401);
});

test('Members can upload skill files; the upload route alone accepts bodies past 1 MiB', async () => {
  const app = createAdminRoutes(testAdminAuthority('member-token', undefined, undefined, principal('member')));
  const post = (path: string, body: string, token = 'member-token') => app.request(`http://localhost${path}`, {
    method: 'POST',
    headers: testAdminHeaders(token, {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
    }),
    body,
  });
  const upload = (files: Array<{ name: string; bytes: Uint8Array | string }>) => post('/admin/api/skills/upload', JSON.stringify({
    files: files.map(({ name, bytes }) => ({ name, base64: Buffer.from(bytes).toString('base64') })),
  }));

  const archive = buildZip([{ path: 'skills/triage/SKILL.md', content: skillMarkdown('triage', 'Sort requests.') }]);
  const accepted = await upload([{ name: 'skills.zip', bytes: archive }, { name: 'README.md', bytes: '# No header' }]);
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), {
    resolution: {
      skills: [{
        name: 'triage',
        description: 'Sort requests.',
        instructions: '# Steps\nDo the work.\n',
        path: 'skills.zip/skills/triage',
        hasScripts: false,
        inspection: { complete: true, scriptPaths: [], auxiliaryPaths: [], unknownPaths: [], warnings: [] },
      }],
      skipped: 1,
      issues: [{
        path: 'README.md',
        code: 'not_a_skill',
        message: 'Not a skill. To upload a markdown file as a skill, give it a YAML header with a name and a description.',
      }],
    },
  });

  // About 2.7 MiB of JSON: over every other Admin mutation's 1 MiB, under upload's 12 MiB.
  const filler = new Uint8Array(2 * 1024 * 1024);
  assert.equal((await upload([{ name: 'filler.bin', bytes: filler }])).status, 200);
  const resolveBody = JSON.stringify({ source: 'acme/skills', padding: 'x'.repeat(2 * 1024 * 1024) });
  const resolveTooLarge = await post('/admin/api/skills/resolve', resolveBody);
  assert.equal(resolveTooLarge.status, 413);
  assert.deepEqual(await resolveTooLarge.json(), { error: 'request_too_large' });

  const overCap = await upload([{ name: 'big.zip', bytes: new Uint8Array(9 * 1024 * 1024) }]);
  assert.equal(overCap.status, 413);
  assert.deepEqual(await overCap.json(), { error: 'request_too_large' });

  const tooMany = await upload(Array.from({ length: 51 }, (_, index) => ({ name: `s${index}.md`, bytes: '#' })));
  assert.equal(tooMany.status, 413);
  assert.deepEqual(await tooMany.json(), { error: 'too_many_files', message: 'Upload up to 50 files at a time.' });

  assert.equal((await post('/admin/api/skills/upload', '{"files":')).status, 400);
  assert.equal((await post('/admin/api/skills/upload', JSON.stringify({ files: [{ name: 'a.md', base64: '!!' }] }))).status, 400);

  const unauthenticated = await app.request('http://localhost/admin/api/skills/upload', {
    method: 'POST', body: JSON.stringify({ files: [] }),
  });
  assert.equal(unauthenticated.status, 401);
});

test('Admin reads auth control once per request and defers the success audit past the response on Cloudflare', async () => {
  const identity = new SqliteIdentityStore(':memory:');
  try {
    let controlReads = 0;
    const authority = testAdminAuthority('owner-token', undefined, identity);
    const counted = new Proxy(authority.identity, {
      get(target, property, receiver) {
        if (property === 'getAuthControl') {
          return async () => { controlReads += 1; return target.getAuthControl(); };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const app = createAdminRoutes({ ...authority, identity: counted });
    const deferred: Promise<unknown>[] = [];
    const executionContext = {
      waitUntil(promise: Promise<unknown>) { deferred.push(promise); },
      passThroughOnException() {},
    };
    const response = await app.request(
      'http://localhost/admin/api/models',
      { headers: testAdminHeaders('owner-token') },
      {},
      executionContext as never,
    );
    assert.equal(response.status, 200);
    assert.equal(controlReads, 1, 'the recovery gate, Better Auth context, and authentication share one read');
    assert.equal(deferred.length, 1, 'the authorization success audit is scheduled with waitUntil');
    await Promise.all(deferred);
    const events = await identity.listAuditEvents(10);
    assert.ok(events.some((event) => event.eventType === 'identity.authorization' && event.outcome === 'success'));

    // Without an execution context the audit is written inline.
    const inline = await app.request('http://localhost/admin/api/models', { headers: testAdminHeaders('owner-token') });
    assert.equal(inline.status, 200);
    assert.equal((await identity.listAuditEvents(10)).filter((event) => event.eventType === 'identity.authorization').length, 2);
  } finally {
    identity.close();
  }
});
