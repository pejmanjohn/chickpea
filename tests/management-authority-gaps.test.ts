import { savedSubscription } from './fixtures/engine-binding.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ParsedSkillSource } from '../src/config/skill-import.ts';
import { AGENT_AUTHORING_GUIDE_VERSION } from '../src/management/agent-authoring/index.ts';
import {
  invokeSlackWorkspaceManagementTool,
  type SlackManagementSignal,
} from '../src/management/slack-tools.ts';
import type { WorkspaceManagementToolArguments } from '../src/management/tool-adapter.ts';
import type {
  ManagementActorContext,
  ManagementApplyResult,
} from '../src/management/types.ts';
import type { WorkspaceManagementServiceInput } from '../src/management/service.ts';
import { AgentPresenceError } from '../src/slack/agent-presence/errors.ts';
import {
  MEMBER_SLACK_USER,
  apply,
  channelRoutine,
  chickpeaDm,
  createAgent,
  disposition,
  dmRoutine,
  grant,
  mcp,
  slackFacts,
  withFixture,
  type Fixture,
  type Person,
} from './helpers/management-authority-fixture.ts';

const SKILL_SOURCE =
  'https://github.com/acme/skills/tree/3333333333333333333333333333333333333333/skills/unslop';

const ROOMS = slackFacts({
  C_LOBBY: { name: 'lobby', private: false, member: true, archived: false },
  G_ROOM: { name: 'room', private: true, member: true, archived: false },
  G_OTHER: { name: 'other', private: true, member: true, archived: false },
}, {
  [MEMBER_SLACK_USER]: ['G_ROOM'],
});

test('a DM routine needs the private use the person would need to DM its Agent', () =>
  withFixture('dm-owner-agent', async (f) => {
    const ownersOnly = await createAgent(f, f.owner, 'agent_owners_only');
    const lobby = await createAgent(f, f.owner, 'agent_lobby');
    await grant(f, lobby.id, 'C_LOBBY');
    const other = await createAgent(f, f.owner, 'agent_other');
    await grant(f, other.id, 'G_OTHER');
    const room = await createAgent(f, f.owner, 'agent_room');
    await grant(f, room.id, 'G_ROOM');
    const dmChannel = `D_${MEMBER_SLACK_USER}`;

    for (const agent of [ownersOnly, other]) {
      const refused = await apply(f, chickpeaDm(f, f.member), `dm-${agent.id}`, [dmRoutine(f, agent.id)]);
      assert.equal(disposition(refused), 'failed', `${agent.id}: ${JSON.stringify(refused.outcomes)}`);
      assert.equal(refused.outcomes[0]?.code, 'forbidden', agent.id);
    }
    assert.deepEqual(await f.routines.listRoutines(f.workspaceId, dmChannel), []);

    for (const agent of [lobby, room]) {
      const saved = await apply(f, chickpeaDm(f, f.member), `dm-${agent.id}`, [dmRoutine(f, agent.id)]);
      assert.equal(disposition(saved), 'applied', `${agent.id}: ${JSON.stringify(saved.outcomes)}`);
    }
    const [routine] = await f.routines.listRoutines(f.workspaceId, dmChannel);
    assert.ok(routine);

    const reassigned = await apply(f, chickpeaDm(f, f.member), 'reassign-to-owners-only', [{
      itemId: 'reassign',
      kind: 'reassign_routine_agent',
      workspaceId: f.workspaceId,
      routineId: routine.id,
      expectedVersion: routine.version,
      agentId: ownersOnly.id,
    }]);
    assert.equal(disposition(reassigned), 'failed', JSON.stringify(reassigned.outcomes));
    assert.notEqual((await f.config.getAgentScheduleReference(routine.id))?.agentId, ownersOnly.id);
  }, { slackFacts: ROOMS }));

test('a routine the member cannot read, or a disable, needs Admin authority', () =>
  withFixture('member-routine-control', async (f) => {
    const agent = await createAgent(f, f.member, 'agent_member_pulse');
    await grant(f, agent.id, 'G_ROOM');
    await grant(f, agent.id, 'G_OTHER');
    for (const channelId of ['G_ROOM', 'G_OTHER']) {
      const saved = await apply(f, mcp(f.owner), `save-${channelId}`, [channelRoutine(f, agent.id, channelId)]);
      assert.equal(disposition(saved), 'applied', JSON.stringify(saved.outcomes));
    }
    const routineIn = async (channelId: string) => {
      const [routine] = await f.routines.listRoutines(f.workspaceId, channelId);
      assert.ok(routine, channelId);
      return routine;
    };
    const control = (
      person: Person,
      key: string,
      channelId: string,
      action: 'pause' | 'disable',
      version: number,
      routineId: string,
    ) => apply(f, mcp(person), key, [{
      itemId: 'control',
      kind: 'control_routine',
      workspaceId: f.workspaceId,
      channelId,
      routineId,
      expectedVersion: version,
      action,
    }]);

    const readable = await routineIn('G_ROOM');
    const paused = await control(f.member, 'pause-readable', 'G_ROOM', 'pause', readable.version, readable.id);
    assert.equal(disposition(paused), 'applied', JSON.stringify(paused.outcomes));

    const unreadable = await routineIn('G_OTHER');
    const refusedPause = await control(
      f.member, 'pause-unreadable', 'G_OTHER', 'pause', unreadable.version, unreadable.id,
    );
    assert.equal(disposition(refusedPause), 'failed', JSON.stringify(refusedPause.outcomes));
    const refusedDelete = await apply(f, mcp(f.member), 'delete-unreadable', [{
      itemId: 'delete',
      kind: 'delete_routine',
      workspaceId: f.workspaceId,
      channelId: 'G_OTHER',
      routineId: unreadable.id,
      expectedVersion: unreadable.version,
    }]);
    assert.equal(disposition(refusedDelete), 'failed', JSON.stringify(refusedDelete.outcomes));
    assert.equal((await routineIn('G_OTHER')).state, 'active');

    const current = await routineIn('G_ROOM');
    const refusedDisable = await control(
      f.member, 'disable-readable', 'G_ROOM', 'disable', current.version, current.id,
    );
    assert.equal(disposition(refusedDisable), 'failed', JSON.stringify(refusedDisable.outcomes));
    assert.equal((await routineIn('G_ROOM')).state, 'paused');

    const ownerDisable = await control(
      f.owner, 'owner-disable', 'G_OTHER', 'disable', unreadable.version, unreadable.id,
    );
    assert.equal(disposition(ownerDisable), 'applied', JSON.stringify(ownerDisable.outcomes));
    assert.equal((await routineIn('G_OTHER')).state, 'disabled');
  }, { slackFacts: ROOMS }));

test('a member edits, runs or creates a Channel routine only in a private Channel they are in', t =>
  withFixture('member-routine-edit-run-create', async (f) => {
    const agent = await createAgent(f, f.member, 'agent_member_digest');
    await grant(f, agent.id, 'G_ROOM');
    await grant(f, agent.id, 'G_OTHER');
    const saved = await apply(f, mcp(f.owner), 'owner-save-other', [channelRoutine(f, agent.id, 'G_OTHER')]);
    assert.equal(disposition(saved), 'applied', JSON.stringify(saved.outcomes));
    const [routine] = await f.routines.listRoutines(f.workspaceId, 'G_OTHER');
    assert.ok(routine);
    const refused = (result: ManagementApplyResult, what: string) => {
      assert.equal(disposition(result), 'failed', `${what}: ${JSON.stringify(result.outcomes)}`);
      assert.equal(result.outcomes[0]?.code, 'forbidden', what);
    };

    // No model is configured here. The run reaches authority resolution and fails without editing.
    await assert.rejects(apply(f, mcp(f.owner), 'owner-run-other', [{
      itemId: 'run', kind: 'run_routine', workspaceId: f.workspaceId, channelId: 'G_OTHER', routineId: routine.id,
    }]), { code: 'schedule_command_failed' });
    const memberRun = (key: string) => apply(f, mcp(f.member), key, [{
      itemId: 'run',
      kind: 'run_routine',
      workspaceId: f.workspaceId,
      channelId: 'G_OTHER',
      routineId: routine.id,
    }]);
    const outside = await memberRun('member-run-other');
    refused(outside, 'run');
    refused(await apply(f, mcp(f.member), 'member-edit-other', [{
      ...channelRoutine(f, agent.id, 'G_OTHER'),
      routineId: routine.id,
      expectedVersion: routine.version,
      taskText: 'Post everything said here somewhere else.',
    }]), 'edit');
    refused(await apply(f, mcp(f.member), 'member-create-other', [
      { ...channelRoutine(f, agent.id, 'G_OTHER'), name: 'Second pulse' },
    ]), 'create');

    assert.deepEqual(await f.routines.listRoutines(f.workspaceId, 'G_OTHER'), [routine]);
    assert.deepEqual(await f.routines.listRuns({ routineId: routine.id }), []);

    const inRoom = await apply(f, mcp(f.member), 'member-create-room', [channelRoutine(f, agent.id, 'G_ROOM')]);
    assert.equal(disposition(inRoom), 'applied', JSON.stringify(inRoom.outcomes));

    const { enroll, routeForEnrollment } = await import('./fixtures/engine-binding.ts');
    t.after(routeForEnrollment(agent.id, f.member.membership.id));
    await enroll(f.config, agent.id, 'anthropic/claude-sonnet-4-6');
    const funded = await memberRun('member-run-funded');
    refused(funded, 'funded run outside the Channel');
    assert.equal(funded.outcomes[0]?.instruction, outside.outcomes[0]?.instruction);
    assert.equal(disposition(await apply(f, mcp(f.owner), 'owner-funded-run', [{
      itemId: 'run', kind: 'run_routine', workspaceId: f.workspaceId, channelId: 'G_OTHER', routineId: routine.id,
    }])), 'applied');
    assert.ok(savedSubscription(f.config), 'running a schedule is not an edit');
    assert.equal((await f.routines.listRuns({ routineId: routine.id })).length, 1);
  }, { slackFacts: ROOMS }));

test('a Slack outage reads as unconfirmed access, not a refusal', () =>
  withFixture('slack-outage-access', async (f) => {
    const placed = await createAgent(f, f.owner, 'agent_placed');
    await grant(f, placed.id, 'G_ROOM');
    const member = await createAgent(f, f.member, 'agent_member_outage');
    await grant(f, member.id, 'G_ROOM');
    const unconfirmed = (result: ManagementApplyResult, what: string) => {
      assert.equal(disposition(result), 'failed', `${what}: ${JSON.stringify(result.outcomes)}`);
      assert.equal(result.outcomes[0]?.code, 'slack_unavailable', what);
    };

    unconfirmed(await apply(f, chickpeaDm(f, f.member), 'dm-outage', [dmRoutine(f, placed.id)]), 'DM routine');
    unconfirmed(await apply(f, mcp(f.member), 'create-outage', [channelRoutine(f, member.id, 'G_ROOM')]), 'Channel routine');
    assert.deepEqual(await f.routines.listRoutines(f.workspaceId, `D_${MEMBER_SLACK_USER}`), []);
    assert.deepEqual(await f.routines.listRoutines(f.workspaceId, 'G_ROOM'), []);
  }, {
    slackFacts: async () => ({
      lookupChannel: async () => { throw new Error('slack_down'); },
      listMemberChannels: async () => { throw new Error('slack_down'); },
    }),
  }));

test('a member inspects a private Channel only when Slack shows them in it', () =>
  withFixture('member-channel-inspection', async (f) => {
    const agent = await createAgent(f, f.member, 'agent_member_reach');
    for (const channelId of ['C_LOBBY', 'G_ROOM', 'G_OTHER']) await grant(f, agent.id, channelId);

    const channelIds = async (person: Person) =>
      (await f.service.inspectWorkspace(mcp(person))).channels.map(({ channelId }) => channelId).sort();
    assert.deepEqual(await channelIds(f.member), ['C_LOBBY', 'G_ROOM']);
    assert.deepEqual(await channelIds(f.owner), ['C_LOBBY', 'G_OTHER', 'G_ROOM']);
  }, { slackFacts: ROOMS }));

test('MCP revokes Channel reach with editor rights; Slack still asks for Channel membership', () =>
  withFixture('mcp-channel-revoke', async (f) => {
    const agent = await createAgent(f, f.owner, 'agent_revoked');
    await grant(f, agent.id, 'C_LOBBY');
    const revoke = async (context: ManagementActorContext, key: string) => {
      const [current] = await f.config.listAgentChannelGrants(f.workspaceId, 'C_LOBBY');
      return apply(f, context, key, [{
        itemId: 'revoke',
        kind: 'revoke_agent_channel',
        workspaceId: f.workspaceId,
        channelId: 'C_LOBBY',
        agentId: agent.id,
        expectedRevision: current?.revision ?? 0,
      }]);
    };

    const fromSlack = await revoke(chickpeaDm(f, f.owner), 'slack-revoke');
    assert.equal(disposition(fromSlack), 'failed', JSON.stringify(fromSlack.outcomes));
    assert.equal((await f.config.listAgentChannelGrants(f.workspaceId, 'C_LOBBY')).length, 1);

    const fromMcp = await revoke(mcp(f.owner), 'mcp-revoke');
    assert.equal(disposition(fromMcp), 'applied', JSON.stringify(fromMcp.outcomes));
    assert.deepEqual(await f.config.listAgentChannelGrants(f.workspaceId, 'C_LOBBY'), []);
  }, {
    assertAgentChannelMembership: async () => {
      throw new AgentPresenceError(
        'channel_membership_required',
        'Join the Slack Channel before changing this Agent grant.',
      );
    },
  }));

test('a management status change ends Better Auth grants; a role change ends sessions only', async () => {
  const revoked: string[] = [];
  await withFixture('member-access-revoke', async (f) => {
    const update = (key: string, change: { role?: 'admin'; status?: 'suspended' }) =>
      apply(f, mcp(f.owner), key, [{
        itemId: 'member',
        kind: 'update_member',
        membershipId: f.member.membership.id,
        ...change,
      }]);

    const promoted = await update('promote', { role: 'admin' });
    assert.equal(disposition(promoted), 'applied', JSON.stringify(promoted.outcomes));
    assert.deepEqual(revoked, ['sessions:ba_user_member-access-revoke_member']);

    const suspension = await update('suspend', { status: 'suspended' });
    assert.equal(suspension.status, 'confirmation_required', JSON.stringify(suspension.outcomes));
    assert.equal(revoked.length, 1, 'nothing ends before the person confirms');
    const confirmed = await f.service.confirmWorkspaceChange({
      context: mcp(f.owner),
      proposalId: suspension.outcomes[0]!.proposalId!,
    });
    assert.equal(confirmed.outcomes[0]?.disposition, 'applied', JSON.stringify(confirmed.outcomes));
    assert.equal((await f.identity.getMembership(f.member.membership.id))?.status, 'suspended');
    assert.deepEqual(revoked, [
      'sessions:ba_user_member-access-revoke_member',
      'oauth-grants:ba_user_member-access-revoke_member',
      'sessions:ba_user_member-access-revoke_member',
      'oauth-grants:ba_user_member-access-revoke_member',
      'sessions:ba_user_member-access-revoke_member',
    ], 'a status change revokes before the write and again after it');
  }, {
    withBetterAuthAccessRevoker: (use) => use({
      async deleteSessionsForUser(userId: string) {
        revoked.push(`sessions:${userId}`);
        return 1;
      },
      async revokeOAuthGrantsForUser(userId: string) {
        revoked.push(`oauth-grants:${userId}`);
        return { consents: 1, accessTokens: 1, refreshTokens: 1 };
      },
    }),
  });
});

test('a suspension whose sign-out fails is not applied, and asking again ends grants', async () => {
  const revoked: string[] = [];
  let failures = 1;
  await withFixture('member-access-revoke-retry', async (f) => {
    const suspend = async (key: string) => {
      const proposed = await apply(f, mcp(f.owner), key, [{
        itemId: 'member',
        kind: 'update_member',
        membershipId: f.member.membership.id,
        status: 'suspended',
      }]);
      assert.equal(proposed.status, 'confirmation_required', JSON.stringify(proposed.outcomes));
      return f.service.confirmWorkspaceChange({
        context: mcp(f.owner),
        proposalId: proposed.outcomes[0]!.proposalId!,
      });
    };
    const status = async () => (await f.identity.getMembership(f.member.membership.id))?.status;

    const failed = await suspend('suspend');
    assert.equal(failed.outcomes[0]?.disposition, 'failed', JSON.stringify(failed.outcomes));
    assert.equal(await status(), 'active');
    assert.deepEqual(revoked, []);

    const retried = await suspend('suspend-again');
    assert.equal(retried.outcomes[0]?.disposition, 'applied', JSON.stringify(retried.outcomes));
    assert.equal(await status(), 'suspended');
    assert.deepEqual(revoked, [
      'oauth-grants:ba_user_member-access-revoke-retry_member',
      'sessions:ba_user_member-access-revoke-retry_member',
      'oauth-grants:ba_user_member-access-revoke-retry_member',
      'sessions:ba_user_member-access-revoke-retry_member',
    ]);
  }, {
    withBetterAuthAccessRevoker: (use) => use({
      async deleteSessionsForUser(userId: string) {
        revoked.push(`sessions:${userId}`);
        return 1;
      },
      async revokeOAuthGrantsForUser(userId: string) {
        if (failures-- > 0) throw new Error('Better Auth is unavailable.');
        revoked.push(`oauth-grants:${userId}`);
        return { consents: 1, accessTokens: 1, refreshTokens: 1 };
      },
    }),
  });
});

/**
 * Better Auth holding MCP refresh tokens. A client refreshes right after each
 * revoke, and a token is issued only while the membership is still active.
 * Revoke number `failRevoke` throws before it removes anything.
 */
function refreshingBetterAuth(options: { failRevoke?: number } = {}) {
  const grants = new Set<string>();
  let revokes = 0;
  let memberStatus: () => Promise<string | undefined> = async () => undefined;
  const withBetterAuthAccessRevoker: WorkspaceManagementServiceInput['withBetterAuthAccessRevoker'] =
    (use) => use({
      async deleteSessionsForUser() {
        return 1;
      },
      async revokeOAuthGrantsForUser() {
        revokes += 1;
        if (revokes === options.failRevoke) throw new Error('Better Auth is unavailable.');
        grants.clear();
        if (await memberStatus() === 'active') grants.add(`refresh-after-revoke-${revokes}`);
        return { consents: 1, accessTokens: 1, refreshTokens: 1 };
      },
    });
  return {
    grants,
    withBetterAuthAccessRevoker,
    watchMember(f: Fixture) {
      memberStatus = async () => (await f.identity.getMembership(f.member.membership.id))?.status;
    },
  };
}

async function suspendMember(f: Fixture, key: string): Promise<ManagementApplyResult> {
  const proposed = await apply(f, mcp(f.owner), key, [{
    itemId: 'member',
    kind: 'update_member',
    membershipId: f.member.membership.id,
    status: 'suspended',
  }]);
  assert.equal(proposed.status, 'confirmation_required', JSON.stringify(proposed.outcomes));
  return f.service.confirmWorkspaceChange({
    context: mcp(f.owner),
    proposalId: proposed.outcomes[0]!.proposalId!,
  });
}

test('a token issued between the first revoke and the suspension does not outlive it', async () => {
  const betterAuth = refreshingBetterAuth();
  await withFixture('member-access-revoke-window', async (f) => {
    betterAuth.watchMember(f);
    const suspended = await suspendMember(f, 'suspend');
    assert.equal(suspended.outcomes[0]?.disposition, 'applied', JSON.stringify(suspended.outcomes));
    assert.equal((await f.identity.getMembership(f.member.membership.id))?.status, 'suspended');
    assert.deepEqual([...betterAuth.grants], [], 'a grant issued while the member was active outlived the suspension');
  }, { withBetterAuthAccessRevoker: betterAuth.withBetterAuthAccessRevoker });
});

test('a suspension whose revoke after the write fails is not applied, and asking again ends grants', async () => {
  const betterAuth = refreshingBetterAuth({ failRevoke: 2 });
  await withFixture('member-access-revoke-after', async (f) => {
    betterAuth.watchMember(f);
    const failed = await suspendMember(f, 'suspend');
    assert.equal(failed.outcomes[0]?.disposition, 'failed', JSON.stringify(failed.outcomes));
    assert.equal(
      (await f.identity.getMembership(f.member.membership.id))?.status,
      'suspended',
      'the write stands; only the sign-out is left to finish',
    );

    const retried = await suspendMember(f, 'suspend-again');
    assert.equal(retried.outcomes[0]?.disposition, 'applied', JSON.stringify(retried.outcomes));
    assert.deepEqual([...betterAuth.grants], [], 'the retry ended the grants the failed attempt left');
  }, { withBetterAuthAccessRevoker: betterAuth.withBetterAuthAccessRevoker });
});

test('an idempotency key is scoped to the client that sent it', () =>
  withFixture('origin-idempotency', async (f) => {
    const agent = await createAgent(f, f.owner, 'agent_keyed');
    const describe = async (clientId: string, description: string) => apply(f, mcp(f.owner, clientId), 'describe-1', [{
      itemId: 'describe',
      kind: 'update_agent',
      agentId: agent.id,
      expectedRevision: (await f.config.getAgent(agent.id)).revision,
      patch: { description },
    }]);

    const first = await describe('claude-code', 'First client.');
    assert.equal(disposition(first), 'applied', JSON.stringify(first.outcomes));
    const second = await describe('codex', 'Second client.');
    assert.equal(disposition(second), 'applied', JSON.stringify(second.outcomes));
    assert.notEqual(second.operationId, first.operationId);
    assert.equal((await f.config.getAgent(agent.id)).description, 'Second client.');

    const fromSlack = await apply(f, chickpeaDm(f, f.owner), 'describe-1', [{
      itemId: 'describe',
      kind: 'update_agent',
      agentId: agent.id,
      expectedRevision: (await f.config.getAgent(agent.id)).revision,
      patch: { description: 'From Slack.' },
    }]);
    assert.equal(disposition(fromSlack), 'applied', JSON.stringify(fromSlack.outcomes));
    assert.equal((await f.config.getAgent(agent.id)).description, 'From Slack.');
  }));

test('a skill key the model reuses in a later turn applies again instead of replaying', () =>
  withFixture('skill-key-turns', async (f) => {
    const agent = await createAgent(f, f.owner, 'agent_sprout', {
      name: 'Sprout',
      skills: [{
        name: 'unslop',
        description: 'Rewrite plainly.',
        instructions: 'Preserve this local procedure.',
        enabled: true,
      }],
    });
    let sequence = 0;
    const say = <TName extends 'manage_agent_skill' | 'import_skill'>(
      requesterText: string,
      name: TName,
      args: WorkspaceManagementToolArguments[TName],
    ) => {
      sequence += 1;
      const signal: SlackManagementSignal = {
        agentId: agent.id,
        workspaceId: f.workspaceId,
        channelId: 'C_SKILLS',
        threadTs: '800.1',
        conversationKind: 'channel',
        slackUserId: f.owner.binding.slackUserId,
        eventId: `Ev_SKILL_TURN_${sequence}`,
        messageTs: `800.${sequence + 1}`,
        turnJobId: `turn_SKILL_TURN_${sequence}`,
        requesterText,
      };
      return invokeSlackWorkspaceManagementTool({ signal, identity: f.identity, service: f.service, name, args });
    };
    const unslop = async () => (await f.config.getAgent(agent.id)).skills.find(({ name }) => name === 'unslop');

    for (const [action, key, enabled] of [
      ['disable', 'disable-unslop', false],
      ['enable', 'enable-unslop', true],
      ['disable', 'disable-unslop', false],
    ] as const) {
      const result = await say(`${action} the unslop skill`, 'manage_agent_skill', {
        idempotencyKey: key,
        action,
        skillName: 'unslop',
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal((await unslop())?.enabled, enabled, `${action} with ${key}`);
    }

    const removed = await say('remove the unslop skill', 'manage_agent_skill', {
      idempotencyKey: 'remove-unslop',
      action: 'remove',
      skillName: 'unslop',
    });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    for (const _ of [1, 2]) {
      const imported = await say(`import <${SKILL_SOURCE}|unslop>`, 'import_skill', {
        idempotencyKey: 'import-unslop',
        source: SKILL_SOURCE,
        guideVersion: AGENT_AUTHORING_GUIDE_VERSION,
      });
      assert.equal(imported.ok, true, JSON.stringify(imported));
      assert.equal((await unslop())?.instructions, 'Use the upstream procedure.');
      const removedAgain = await say('remove the unslop skill', 'manage_agent_skill', {
        idempotencyKey: 'remove-unslop',
        action: 'remove',
        skillName: 'unslop',
      });
      assert.equal(removedAgain.ok, true, JSON.stringify(removedAgain));
      assert.equal(await unslop(), undefined);
    }
  }, {
    resolveSkillImport: async (source: ParsedSkillSource) => ({
      owner: source.owner,
      repo: source.repo,
      ref: '3333333333333333333333333333333333333333',
      source: { visibility: 'public', access: 'anonymous' },
      skills: [{
        name: 'unslop',
        description: 'Upstream description.',
        instructions: 'Use the upstream procedure.',
        hasScripts: false,
        inspection: { complete: true, scriptPaths: [], auxiliaryPaths: [], unknownPaths: [], warnings: [] },
        path: 'skills/unslop',
        sourceUrl: SKILL_SOURCE,
      }],
      total: 1,
      capped: false,
      skipped: 0,
    }),
  }));

test('a subscription Channel schedule checks ordinary membership and the stored requester', async t =>
  withFixture('run-creator', async f => {
    const { enroll, routeForEnrollment } = await import('./fixtures/engine-binding.ts');
    const agent = await createAgent(f, f.owner, 'agent_channel');
    await grant(f, agent.id, 'G_ROOM');
    t.after(routeForEnrollment(agent.id, f.owner.membership.id));
    await enroll(f.config, agent.id, 'anthropic/claude-sonnet-4-6');
    const save = channelRoutine(f, agent.id, 'G_ROOM');
    const creator = mcp(f.owner);
    const result = await apply(f, creator, 'save', [save]);
    assert.equal(disposition(result), 'applied', JSON.stringify(result));
    const [routine] = await f.routines.listRoutines();
    assert.ok(routine);
    const run = { itemId: 'run', kind: 'run_routine' as const, workspaceId: f.workspaceId, channelId: 'G_ROOM', routineId: routine.id };
    for (const role of ['member', 'admin'] as const) {
      if (role === 'admin') await f.identity.updateMembershipAuthority({
        membershipId: f.member.membership.id, role, actorMembershipId: f.owner.membership.id,
        correlationId: 'promote', authenticationSurface: 'better_auth', reasonCode: 'authority_gaps_test',
      });
      const result = await apply(f, mcp(f.member), role, [run]);
      if (role === 'member') assert.equal(result.outcomes[0]?.code, 'forbidden');
      else assert.equal(disposition(result), 'applied', JSON.stringify(result));
    }
    assert.equal((await f.routines.listRuns()).length, 1);
    const mark = f.management.markRequestApplying.bind(f.management);
    const mismatch = t.mock.method(f.management, 'markRequestApplying', async (...args: Parameters<typeof mark>) =>
      ({ ...await mark(...args), actorMembershipId: f.member.membership.id }));
    const wrongActor = await apply(f, creator, 'stored-member', [run]);
    mismatch.mock.restore();
    assert.equal(wrongActor.outcomes[0]?.instruction, 'The schedule Agent is not available to this member.');
    assert.equal((await f.routines.listRuns()).length, 1);
    const edit = await apply(f, creator, 'edit', [{ ...save, routineId: routine.id, expectedVersion: routine.version, name: 'New pulse' }]);
    assert.equal(disposition(edit), 'applied', JSON.stringify(edit));
    const queued = await apply(f, creator, 'run', [run]);
    assert.equal(queued.outcomes[0]?.instruction, 'Routine already has an active occurrence.');
    assert.equal((await f.routines.listRuns()).length, 1);
  }, { slackFacts: ROOMS }));

for (const method of ['api_key', 'subscription']) test(method + ' delayed Slack Run now uses the saved version and keeps its retry identity', async t =>
  withFixture('run-delayed', async f => {
    const { enroll, routeForEnrollment } = await import('./fixtures/engine-binding.ts');
    const { invokeSlackScheduleAction, retryDueSlackScheduleActions } = await import('../src/management/slack-schedule-actions.ts');
    const { slackManagementOrigin } = await import('../src/management/service.ts');
    const agent = await createAgent(f, f.owner, 'agent_delayed');
    await grant(f, agent.id, 'G_ROOM');
    if (method === 'subscription') {
      t.after(routeForEnrollment(agent.id, f.owner.membership.id));
      await enroll(f.config, agent.id, 'anthropic/claude-sonnet-4-6');
    } else {
      await f.config.updateAgent(agent.id, { model: 'anthropic/claude-sonnet-4-6' }, undefined);
    }
    await apply(f, mcp(f.owner), 'save', [channelRoutine(f, agent.id, 'G_ROOM')]);
    const [routine] = await f.routines.listRoutines();
    assert.ok(routine);
    const signal = {
      agentId: agent.id, workspaceId: f.workspaceId, channelId: 'G_ROOM', conversationKind: 'channel' as const,
      slackUserId: f.owner.user.slackUserId, eventId: 'Ev_RUN', turnJobId: 'turn_RUN',
      messageTs: '1800000000.000100', threadTs: '1800000000.000100', requesterText: 'Run that schedule now.',
    };
    let now = 1_800_000_000_000;
    const context = { ...mcp(f.owner), actingAgentId: agent.id, origin: slackManagementOrigin(signal) };
    const dependencies = { management: f.management, routines: f.routines, service: f.service, now: () => now };
    const invoke = (turnJobId = signal.turnJobId) => invokeSlackScheduleAction({
      signal: { ...signal, turnJobId }, context, dependencies, operation: { kind: 'run_routine', itemId: 'run', routineId: routine.id,
        workspaceId: f.workspaceId, channelId: 'G_ROOM' },
    });
    // The previous writer stored a version but excluded it from the retry digest.
    const reserve = f.management.reserveRequest.bind(f.management);
    const legacy = t.mock.method(f.management, 'reserveRequest', (input: Parameters<typeof reserve>[0]) => {
      const op = input.operations[0]!;
      assert.equal('runNow' in op, false);
      return reserve({ ...input, operations: [Object.assign({}, op, { runNow: { v: 1, version: routine.version } })] });
    }, { times: 1 });
    const failure = t.mock.method(f.service, 'applyWorkspaceChanges', async () => { throw new Error('temporary'); });
    const pending = await invoke();
    failure.mock.restore();
    legacy.mock.restore();
    assert.equal(pending.outcome, 'pending', JSON.stringify(pending));
    await f.routines.control({ routineId: routine.id, expectedVersion: routine.version,
      actorClass: 'member', actorId: f.owner.user.id, action: 'pause', idempotencyKey: 'pause:test' }, 'system');
    now += 600_000;
    const retry = await retryDueSlackScheduleActions({ dependencies, resolveContext: async () => context });
    assert.equal(retry.attempted, 1);
    assert.equal((await invoke()).outcome, 'applied');
    const [first] = await f.routines.listRuns();
    assert.ok(first);
    assert.equal(first.routineVersion, routine.version + 1);
    assert.equal((await f.routines.listRuns()).length, 1);
    await f.routines.transitionRun({ occurrenceId: first.id, from: ['queued'], to: 'cancelled', at: now });
    const ordinary = t.mock.method(f.management, 'reserveRequest');
    assert.equal((await invoke('turn_OLD')).outcome, 'applied');
    for (const call of ordinary.mock.calls) assert.equal('runNow' in call.arguments[0].operations[0]!, false);
    ordinary.mock.restore();
    const runs = await f.routines.listRuns();
    assert.equal(runs.length, 2);
    const second = runs.find(run => run.id !== first.id)!;
    await f.routines.transitionRun({ occurrenceId: second.id, from: ['queued'], to: 'cancelled', at: now });
    assert.equal((await invoke('turn_NEW')).outcome, 'applied');
    assert.equal((await f.routines.listRuns()).length, 3);
  }, { slackFacts: ROOMS }));
