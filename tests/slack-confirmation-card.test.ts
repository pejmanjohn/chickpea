import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CHICKPEA_AGENT_ID } from '../src/config/agent-id.ts';
import { AGENT_AUTHORING_GUIDE_VERSION } from '../src/management/agent-authoring/index.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import {
  executeHostSlackManagementApproval,
  resolveHostSlackManagementApproval,
} from '../src/management/slack-approval.ts';
import {
  invokeSlackWorkspaceManagementTool,
  type SlackManagementSignal,
} from '../src/management/slack-tools.ts';
import type {
  WorkspaceManagementToolArguments,
  WorkspaceManagementToolResult,
} from '../src/management/tool-adapter.ts';
import { SqliteSlackStateStore } from '../src/slack/claim-store.ts';
import { shouldResolveSlackManagementApproval } from '../src/slack/interaction-intent.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { authorizeUiResponse } from '../src/slack/ui/authorize.ts';
import { deliverHostApprovalSurfaces, type UiSurfaceMessenger } from '../src/slack/ui/host-surfaces.ts';
import type { RenderedUiSurface } from '../src/slack/ui/render.ts';
import type { UiSurfaceRecord } from '../src/slack/ui/surface.ts';
import { createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';
import { asUserGroup } from './helpers/user-group-presence.ts';

const BOT_USER_ID = 'UCHICKPEA1';
const SPROUT_GROUP_ID = 'SSPROUT1';
const PERSON_USER_ID = 'UPERSON1';
const CHANNEL_ID = 'C_CONFIRM_CARD';
const THREAD_TS = '1799999990.000100';
/** The fixture clock is 1_800_000_000_000 ms; a card belongs to a turn that started by then. */
const TURN_TS = '1800000000.000000';

const ORIGINAL_SKILLS = [
  { name: 'unslop', enabled: true },
  { name: 'keep-me', enabled: true },
];

async function confirmationFixture(
  suffix: string,
  overrides: Parameters<typeof createManagementAdapterFixture>[1] = {},
) {
  const f = await createManagementAdapterFixture(suffix, overrides);
  const createAgent = async (id: string, name: string, userGroupId: string) => {
    const created = await f.config.createAgent({
      id,
      name,
      creatorMembershipId: f.admin.membership.id,
      editPolicy: 'creator_and_admins',
      lifecycle: 'active',
      configurationGeneration: 1,
      instructions: `Help with ${name}.`,
      enabled: true,
      skills: [{
        name: 'unslop',
        description: 'Rewrite plainly.',
        instructions: 'Preserve this local procedure.',
        enabled: true,
      }, {
        name: 'keep-me',
        description: 'Keep this skill.',
        instructions: 'Remain installed.',
        enabled: true,
      }],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    return await f.config.updateAgent(created.id, {
      slackPresence: {
        ...asUserGroup(created.slackPresence),
        kind: 'user_group',
        desiredState: 'active',
        health: 'healthy',
        userGroupId,
      },
    }, created.revision, 'system');
  };
  const sprout = await createAgent('agent_confirm_sprout', 'Sprout', SPROUT_GROUP_ID);
  await f.config.ensureWorkspaceInstallation({
    workspaceId: f.admin.user.slackTeamId,
    transportMode: 'direct',
    teamId: f.admin.user.slackTeamId,
    appId: 'ACHICKPEA1',
    botUserId: BOT_USER_ID,
    runtimeContract: 'chickpea-v1',
  });
  const state = new SqliteSlackStateStore(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  const posts: RenderedUiSurface[] = [];
  const messenger: UiSurfaceMessenger = {
    async post(rendered) {
      posts.push(rendered);
      return `1800000001.00000${posts.length}`;
    },
    async update() {},
  };
  const requester = {
    slackUserId: f.admin.binding.slackUserId,
    membershipId: f.admin.membership.id,
  };
  const otherPerson = {
    slackUserId: f.owner.binding.slackUserId,
    membershipId: f.owner.membership.id,
  };

  let sequence = 0;
  const send = <TName extends 'manage_agent_skill' | 'undo_workspace_change' | 'apply_workspace_changes' |
    'propose_workspace_changes'>(
    agentId: string,
    requesterText: string,
    name: TName,
    args: Omit<WorkspaceManagementToolArguments[TName], 'idempotencyKey'> & { idempotencyKey?: string },
  ): Promise<WorkspaceManagementToolResult> => {
    sequence += 1;
    const signal: SlackManagementSignal = {
      agentId,
      workspaceId: f.admin.user.slackTeamId,
      channelId: CHANNEL_ID,
      threadTs: THREAD_TS,
      conversationKind: 'channel',
      slackUserId: requester.slackUserId,
      eventId: `Ev_CONFIRM_${sequence}`,
      messageTs: `1799999991.00000${sequence}`,
      turnJobId: `turn_CONFIRM_${sequence}`,
      requesterText,
    };
    return invokeSlackWorkspaceManagementTool({
      signal,
      identity: f.identity,
      service: f.service,
      name,
      args: {
        idempotencyKey: `confirm-card-${sequence}`,
        ...args,
      } as WorkspaceManagementToolArguments[TName],
    });
  };

  const assignment = (agentId: string) => ({
    agent: { id: agentId },
    agentId,
    runtimeContract: 'chickpea-v1',
  }) as unknown as ResolvedAssignment;
  const turn = (
    person: { slackUserId: string; membershipId: string },
    text: string,
    patch: Partial<NormalizedSlackTurn> = {},
  ): NormalizedSlackTurn => ({
    workspaceId: f.admin.user.slackTeamId,
    channelId: CHANNEL_ID,
    userId: person.slackUserId,
    text,
    eventId: `Ev_TURN_${++sequence}`,
    messageTs: TURN_TS,
    threadTs: THREAD_TS,
    source: 'implicit_thread_reply',
    channelType: 'channel',
    contextMode: 'thread',
    actorMembershipId: person.membershipId,
    ...patch,
  });
  /** The host's after-reply step: post the Approve card this turn's proposal needs. */
  const deliverCard = async (agentId: string, text: string): Promise<UiSurfaceRecord | undefined> => {
    await deliverHostApprovalSurfaces({
      turn: turn(requester, text),
      assignment: assignment(agentId),
      turnJobId: `job_card_${++sequence}`,
      state,
      identity: f.identity,
      management: f.management,
      messenger,
    });
    const open = await state.executeUiSurface!({
      kind: 'list_open_surfaces',
      scope: { workspaceId: f.admin.user.slackTeamId, channelId: CHANNEL_ID, threadTs: THREAD_TS, agentId },
    });
    return open.kind === 'surfaces' ? open.surfaces.at(-1) : undefined;
  };
  /** A click on the card, through the same authorization a real click passes. */
  const click = async (
    agentId: string,
    surface: UiSurfaceRecord,
    person: { slackUserId: string; membershipId: string },
    choice: 0 | 1,
  ) => {
    const clicked = turn(person, choice === 0
      ? 'Approved the proposed workspace changes with the Approve button.'
      : 'Cancelled the proposed workspace changes with the Cancel button. Do not apply them.');
    const refusal = await authorizeUiResponse({
      admission: { surface, choice, outcome: 'unavailable' },
      turn: clicked,
      assignment: assignment(agentId),
      actorMembershipId: person.membershipId,
      stores: { identity: f.identity, management: f.management, settings },
    });
    return { refusal, clicked };
  };
  /** The approval turn the host runs once a click or typed reply carries a proposal. */
  const approve = (agentId: string, approvalTurn: NormalizedSlackTurn, proposalId: string) =>
    executeHostSlackManagementApproval({
      turn: approvalTurn,
      assignment: assignment(agentId),
      turnJobId: `job_approve_${++sequence}`,
      proposalId,
      dependencies: { identity: f.identity, config: f.config, management: f.management, service: f.service },
    });
  const typedApproval = (agentId: string, person: { slackUserId: string; membershipId: string }) => {
    const typed = turn(person, 'approve');
    return resolveHostSlackManagementApproval({
      turn: typed,
      assignment: assignment(agentId),
      actorMembershipId: person.membershipId,
      identity: f.identity,
      management: f.management,
    }).then((proposalId) => ({ proposalId, typed }));
  };
  const skills = async (agentId = sprout.id) =>
    (await f.config.getAgent(agentId)).skills.map(({ name, enabled }) => ({ name, enabled }));

  return {
    f, sprout, send, posts, deliverCard, click, approve, typedApproval, skills, requester, otherPerson,
    createAgent,
    close() {
      state.close();
      settings.close();
      f.close();
    },
  };
}

function pendingConfirmation(result: WorkspaceManagementToolResult, status = 'confirmation_required') {
  assert.equal(result.ok, true);
  const value = (result as { ok: true; result: Record<string, unknown> }).result;
  assert.equal(value.status, status);
  const outcome = (value.outcomes as Array<{ disposition: string; proposalId?: string }>)
    .find(({ disposition }) => disposition === 'confirmation_required');
  assert.ok(outcome?.proposalId, 'the confirmation names its proposal');
  const presentation = value.presentation as { slack?: unknown } | undefined;
  assert.equal(typeof presentation?.slack, 'string', 'the person gets a preview to read before the card');
  assert.match(String(value.instruction), /pressing Approve or saying in their own words that they approve it/);
  return { proposalId: outcome.proposalId, preview: presentation!.slack as string };
}

test('"<@PERSON>, undo" in an Agent\'s thread gets an Approve card that applies the undo, and only the requester can approve it', async () => {
  const fixture = await confirmationFixture('confirm-card-undo');
  const { sprout, send, posts, deliverCard, click, approve, typedApproval, skills, requester, otherPerson } = fixture;
  try {
    const removed = await send(sprout.id, 'remove the unslop skill',
      'manage_agent_skill', { action: 'remove', skillName: 'unslop' });
    assert.equal(removed.ok, true);
    const operationId = (removed as { ok: true; result: { operationId: string } }).result.operationId;
    const removedSkills = await skills();
    assert.deepEqual(removedSkills, [{ name: 'keep-me', enabled: true }]);

    const undoText = `<@${PERSON_USER_ID}>, undo`;
    const undo = await send(sprout.id, undoText, 'undo_workspace_change', { operationId });
    const { proposalId, preview } = pendingConfirmation(undo);
    assert.match(preview, /unslop/);
    assert.deepEqual(await skills(), removedSkills);

    const card = await deliverCard(sprout.id, undoText);
    assert.equal(posts.length, 1, 'one Approve card is posted');
    assert.match(JSON.stringify(posts[0]!.blocks), /"Approve".*"Cancel"/);
    assert.deepEqual(card?.spec, { kind: 'approval', approval: 'workspace_change', proposalId });

    // Another person can neither press the requester's card nor approve by typing.
    assert.equal((await click(sprout.id, card!, otherPerson, 0)).refusal, 'wrong_user');
    assert.equal((await typedApproval(sprout.id, otherPerson)).proposalId, undefined);
    // Even a forged approval turn from them is refused by the service.
    const forged = await approve(sprout.id, (await typedApproval(sprout.id, otherPerson)).typed, proposalId);
    assert.deepEqual(forged, {
      kind: 'message',
      text: 'I couldn’t apply that proposal from this requester or conversation.',
    });
    assert.deepEqual(await skills(), removedSkills);

    const pressed = await click(sprout.id, card!, requester, 0);
    assert.equal(pressed.refusal, undefined);
    assert.equal(pressed.clicked.managementApprovalProposalId, proposalId);
    assert.deepEqual(await approve(sprout.id, pressed.clicked, proposalId),
      { kind: 'message', text: 'Applied the approved changes.' });
    assert.deepEqual(await skills(), ORIGINAL_SKILLS);
    // The applied card is no longer current, so nothing applies twice.
    assert.equal((await click(sprout.id, card!, requester, 0)).refusal, 'not_current');
  } finally {
    fixture.close();
  }
});

test('a typed "approve" from the requester finds the confirmation, and Cancel leaves it unapplied', async () => {
  const fixture = await confirmationFixture('confirm-card-typed');
  const { f, sprout, send, deliverCard, click, approve, typedApproval, skills, requester } = fixture;
  try {
    const removeAndAskUndo = async () => {
      const removed = await send(sprout.id, 'remove the unslop skill',
        'manage_agent_skill', { action: 'remove', skillName: 'unslop' });
      const operationId = (removed as { ok: true; result: { operationId: string } }).result.operationId;
      const undo = () => send(sprout.id, `<@${PERSON_USER_ID}>, undo`, 'undo_workspace_change', {
        operationId, idempotencyKey: `undo-${operationId}`,
      });
      return { proposalId: pendingConfirmation(await undo()).proposalId, undo };
    };

    const declined = await removeAndAskUndo();
    // A retried call shows the same preview while it is pending.
    assert.equal(pendingConfirmation(await declined.undo()).proposalId, declined.proposalId);
    const card = await deliverCard(sprout.id, `<@${PERSON_USER_ID}>, undo`);
    const cancelled = await click(sprout.id, card!, requester, 1);
    assert.equal(cancelled.refusal, undefined);
    assert.equal(cancelled.clicked.managementApprovalProposalId, undefined);
    // The Cancel click retires the proposal it names (channels/slack.ts does this on admission).
    await f.management.markChangeSetProposalStale(declined.proposalId, 1_800_000_000_000);
    assert.equal((await typedApproval(sprout.id, requester)).proposalId, undefined);
    assert.deepEqual(await skills(), [{ name: 'keep-me', enabled: true }]);
    // A retried call settles as not applied, with nothing left to approve.
    const retried = (await declined.undo() as { ok: true; result: Record<string, unknown> }).result;
    assert.equal(retried.presentation, undefined, 'a cancelled change is not previewed again');
    assert.equal(retried.instruction, undefined);
    assert.deepEqual(retried.outcomes, [{
      itemId: 'undo_skill-remove',
      operationKind: 'update_agent',
      disposition: 'failed',
      code: 'proposal_stale',
      instruction: 'This reviewed change went out of date, so nothing in it applied. Inspect again and send a new change.',
    }]);
    assert.equal((await f.management.getRequest(retried.operationId as string))?.status, 'completed');

    const current = await f.config.getAgent(sprout.id);
    await f.config.updateAgent(sprout.id, {
      skills: [{
        name: 'unslop', description: 'Rewrite plainly.', instructions: 'Preserve this local procedure.', enabled: true,
      }, ...current.skills],
    }, current.revision, 'system');
    const { proposalId } = await removeAndAskUndo();
    assert.equal(shouldResolveSlackManagementApproval('approve'), true);
    const typed = await typedApproval(sprout.id, requester);
    assert.equal(typed.proposalId, proposalId);
    assert.deepEqual(await approve(sprout.id, typed.typed, proposalId),
      { kind: 'message', text: 'Applied the approved changes.' });
    assert.deepEqual(await skills(), ORIGINAL_SKILLS);
  } finally {
    fixture.close();
  }
});

test('an inline apply_workspace_changes confirmation in an Agent\'s thread gets an Approve card that applies exactly it', async () => {
  const fixture = await confirmationFixture('confirm-card-apply');
  const { f, sprout, send, posts, deliverCard, click, approve, typedApproval, requester, otherPerson } = fixture;
  try {
    const text = 'change your description to Rewrites drafts and your instructions to Rewrite drafts plainly.';
    const apply = () => send(sprout.id, text, 'apply_workspace_changes', {
      idempotencyKey: 'inline-profile',
      operations: [{
        itemId: 'profile',
        kind: 'update_agent',
        agentId: sprout.id,
        expectedRevision: sprout.revision,
        patch: { description: 'Rewrites drafts', instructions: 'Rewrite drafts plainly.' },
      }],
    });
    const applied = await apply();
    const { proposalId, preview } = pendingConfirmation(applied);
    assert.match(preview, /Rewrites drafts/);
    const before = await f.config.getAgent(sprout.id);
    assert.equal(before.instructions, 'Help with Sprout.');

    const card = await deliverCard(sprout.id, text);
    assert.equal(posts.length, 1);
    assert.equal(card?.spec.kind === 'approval' && card.spec.approval === 'workspace_change'
      ? card.spec.proposalId
      : undefined, proposalId);
    assert.equal((await click(sprout.id, card!, otherPerson, 0)).refusal, 'wrong_user');
    assert.equal((await typedApproval(sprout.id, otherPerson)).proposalId, undefined);

    const pressed = await click(sprout.id, card!, requester, 0);
    assert.equal(pressed.clicked.managementApprovalProposalId, proposalId);
    assert.deepEqual(await approve(sprout.id, pressed.clicked, proposalId),
      { kind: 'message', text: 'Applied the approved changes.' });
    const after = await f.config.getAgent(sprout.id);
    assert.equal(after.description, 'Rewrites drafts');
    assert.equal(after.instructions, 'Rewrite drafts plainly.');
    assert.equal(after.revision, before.revision + 1, 'approval applies the frozen change once');

    // The approval completes the call it came from, so a retried call reports the change applied.
    const operationId = (applied as { ok: true; result: { operationId: string } }).result.operationId;
    assert.equal((await f.management.getRequest(operationId))?.status, 'completed');
    const retried = (await apply() as { ok: true; result: Record<string, unknown> }).result;
    assert.equal(retried.status, 'completed');
    assert.deepEqual((retried.outcomes as Array<{ disposition: string }>).map(({ disposition }) => disposition),
      ['applied']);
    assert.equal(retried.instruction, undefined);
    assert.equal((await f.config.getAgent(sprout.id)).revision, after.revision);
  } finally {
    fixture.close();
  }
});

test('a confirmation mid-call holds the rest of the call, and approval applies exactly what the preview lists', async () => {
  const fixture = await confirmationFixture('confirm-card-batch');
  const { f, send, deliverCard, click, approve, requester, createAgent } = fixture;
  try {
    const alpha = await createAgent('agent_confirm_alpha', 'Alpha', 'SALPHA1');
    const beta = await createAgent('agent_confirm_beta', 'Beta', 'SBETA1');
    const gamma = await createAgent('agent_confirm_gamma', 'Gamma', 'SGAMMA1');
    const text = `<@${BOT_USER_ID}> update Alpha, Beta and Gamma`;
    const applied = await send(CHICKPEA_AGENT_ID, text, 'apply_workspace_changes', {
      operations: [{
        itemId: 'alpha-description',
        kind: 'update_agent',
        agentId: alpha.id,
        expectedRevision: alpha.revision,
        patch: { description: 'Alpha, now described' },
      }, {
        itemId: 'beta-profile',
        kind: 'update_agent',
        agentId: beta.id,
        expectedRevision: beta.revision,
        patch: { description: 'Beta, now described', instructions: 'Help with Beta, carefully.' },
      }, {
        itemId: 'gamma-description',
        kind: 'update_agent',
        agentId: gamma.id,
        expectedRevision: gamma.revision,
        patch: { description: 'Gamma, now described' },
        dependsOn: ['alpha-description'],
      }],
    });
    const { proposalId, preview } = pendingConfirmation(applied);
    const outcomes = (applied as { ok: true; result: { outcomes: Array<{ itemId: string; disposition: string }> } })
      .result.outcomes.map(({ itemId, disposition }) => ({ itemId, disposition }));
    assert.deepEqual(outcomes, [
      { itemId: 'alpha-description', disposition: 'applied' },
      { itemId: 'beta-profile', disposition: 'confirmation_required' },
    ]);
    assert.match(preview, /Beta, now described/);
    assert.match(preview, /Gamma, now described/);
    assert.doesNotMatch(preview, /Alpha, now described/);
    assert.equal((await f.config.getAgent(gamma.id)).description, gamma.description);

    const card = await deliverCard(CHICKPEA_AGENT_ID, text);
    const pressed = await click(CHICKPEA_AGENT_ID, card!, requester, 0);
    assert.equal(pressed.clicked.managementApprovalProposalId, proposalId);
    assert.deepEqual(await approve(CHICKPEA_AGENT_ID, pressed.clicked, proposalId),
      { kind: 'message', text: 'Applied the approved changes.' });
    const [alphaAfter, betaAfter, gammaAfter] = await Promise.all([
      f.config.getAgent(alpha.id), f.config.getAgent(beta.id), f.config.getAgent(gamma.id),
    ]);
    assert.equal(alphaAfter.revision, alpha.revision + 1, 'the change applied before the confirmation is not applied again');
    assert.equal(betaAfter.instructions, 'Help with Beta, carefully.');
    assert.equal(gammaAfter.description, 'Gamma, now described');
  } finally {
    fixture.close();
  }
});

test('after approval, a held operation whose dependency failed earlier in the call is still skipped', async () => {
  const fixture = await confirmationFixture('confirm-card-failed-dependency');
  const { f, send, deliverCard, click, approve, requester, createAgent } = fixture;
  try {
    const alpha = await createAgent('agent_confirm_alpha', 'Alpha', 'SALPHA1');
    const beta = await createAgent('agent_confirm_beta', 'Beta', 'SBETA1');
    const gamma = await createAgent('agent_confirm_gamma', 'Gamma', 'SGAMMA1');
    const text = `<@${BOT_USER_ID}> update Alpha, Beta and Gamma`;
    const applied = await send(CHICKPEA_AGENT_ID, text, 'apply_workspace_changes', {
      operations: [{
        itemId: 'alpha-stale',
        kind: 'update_agent',
        agentId: alpha.id,
        expectedRevision: alpha.revision + 5,
        patch: { description: 'Alpha, now described' },
      }, {
        itemId: 'beta-profile',
        kind: 'update_agent',
        agentId: beta.id,
        expectedRevision: beta.revision,
        patch: { description: 'Beta, now described', instructions: 'Help with Beta, carefully.' },
      }, {
        itemId: 'gamma-after-alpha',
        kind: 'update_agent',
        agentId: gamma.id,
        expectedRevision: gamma.revision,
        patch: { description: 'Gamma, now described' },
        dependsOn: ['alpha-stale'],
      }],
    });
    assert.equal(applied.ok, true);
    const value = (applied as {
      ok: true;
      result: {
        status: string;
        outcomes: Array<{ disposition: string; proposalId?: string }>;
        presentation?: { slack: string };
        instruction?: string;
      };
    }).result;
    assert.equal(value.status, 'partial');
    assert.deepEqual(value.outcomes.map(({ disposition }) => disposition), ['failed', 'confirmation_required']);
    assert.match(value.presentation?.slack ?? '', /Beta, now described/);
    assert.match(value.instruction ?? '', /pressing Approve or saying in their own words that they approve it/);
    const proposalId = value.outcomes[1]!.proposalId!;

    const card = await deliverCard(CHICKPEA_AGENT_ID, text);
    const pressed = await click(CHICKPEA_AGENT_ID, card!, requester, 0);
    assert.deepEqual(await approve(CHICKPEA_AGENT_ID, pressed.clicked, proposalId), {
      kind: 'message',
      // A code is never shown; one with no sentence leaves the reply's own sentence to speak for it.
      text: 'Applied some approved changes, but 1 item needs attention.',
    });
    assert.equal((await f.config.getAgent(beta.id)).instructions, 'Help with Beta, carefully.');
    assert.equal((await f.config.getAgent(gamma.id)).revision, gamma.revision);
  } finally {
    fixture.close();
  }
});

test('a later operation the requester can\'t make fails on its own, and the confirmation still gets its card', async () => {
  const fixture = await confirmationFixture('confirm-card-refused');
  const { f, sprout, send, deliverCard, click, approve, requester, createAgent } = fixture;
  try {
    const beta = await createAgent('agent_confirm_beta', 'Beta', 'SBETA1');
    const gamma = await createAgent('agent_confirm_gamma', 'Gamma', 'SGAMMA1');
    const outcomesOf = (result: WorkspaceManagementToolResult) =>
      (result as { ok: true; result: { outcomes: Array<{ itemId: string; disposition: string; code?: string }> } })
        .result.outcomes.map(({ itemId, disposition, code }) => ({ itemId, disposition, ...(code ? { code } : {}) }));
    const approveCard = async (
      agentId: string,
      text: string,
      result: WorkspaceManagementToolResult,
      status?: string,
    ) => {
      const proposalId = pendingConfirmation(result, status).proposalId;
      const card = await deliverCard(agentId, text);
      const pressed = await click(agentId, card!, requester, 0);
      assert.equal(pressed.clicked.managementApprovalProposalId, proposalId);
      return approve(agentId, pressed.clicked, proposalId);
    };

    // Only an Owner changes a role; the requester is an Admin.
    const fromChickpea = `<@${BOT_USER_ID}> update Beta and Gamma, and make the Owner a member`;
    const forbidden = await send(CHICKPEA_AGENT_ID, fromChickpea, 'apply_workspace_changes', {
      operations: [{
        itemId: 'beta-profile',
        kind: 'update_agent',
        agentId: beta.id,
        expectedRevision: beta.revision,
        patch: { description: 'Beta, now described', instructions: 'Help with Beta, carefully.' },
      }, {
        itemId: 'owner-role',
        kind: 'update_member',
        membershipId: f.owner.membership.id,
        role: 'member',
      }, {
        itemId: 'gamma-description',
        kind: 'update_agent',
        agentId: gamma.id,
        expectedRevision: gamma.revision,
        patch: { description: 'Gamma, now described' },
      }],
    });
    assert.deepEqual(outcomesOf(forbidden), [
      { itemId: 'beta-profile', disposition: 'confirmation_required' },
      { itemId: 'owner-role', disposition: 'failed', code: 'owner_required' },
    ]);
    assert.doesNotMatch(pendingConfirmation(forbidden, 'partial').preview, /member/i);
    assert.deepEqual(await approveCard(CHICKPEA_AGENT_ID, fromChickpea, forbidden, 'partial'),
      { kind: 'message', text: 'Applied the approved changes.' });
    assert.equal((await f.config.getAgent(beta.id)).instructions, 'Help with Beta, carefully.');
    assert.equal((await f.config.getAgent(gamma.id)).description, 'Gamma, now described');
    assert.equal((await f.identity.getMembership(f.owner.membership.id))?.role, 'owner');

    // An Agent changing another Agent hands that change to Chickpea.
    const fromSprout = 'update your profile and Gamma\'s description';
    const handedOff = await send(sprout.id, fromSprout, 'apply_workspace_changes', {
      operations: [{
        itemId: 'profile',
        kind: 'update_agent',
        agentId: sprout.id,
        expectedRevision: sprout.revision,
        patch: { description: 'Rewrites drafts', instructions: 'Rewrite drafts plainly.' },
      }, {
        itemId: 'gamma-again',
        kind: 'update_agent',
        agentId: gamma.id,
        expectedRevision: gamma.revision + 1,
        patch: { description: 'Gamma, described by Sprout' },
      }],
    });
    assert.deepEqual(outcomesOf(handedOff), [
      { itemId: 'profile', disposition: 'confirmation_required' },
      { itemId: 'gamma-again', disposition: 'chickpea_handoff' },
    ]);
    assert.deepEqual(await approveCard(sprout.id, fromSprout, handedOff, 'partial'),
      { kind: 'message', text: 'Applied the approved changes.' });
    assert.equal((await f.config.getAgent(sprout.id)).instructions, 'Rewrite drafts plainly.');
    assert.equal((await f.config.getAgent(gamma.id)).description, 'Gamma, now described');
  } finally {
    fixture.close();
  }
});

test('an Agent anyone may edit, created from a Channel, waits on one card for itself and its Channel', async () => {
  const fixture = await confirmationFixture('confirm-card-create');
  const { f, send, posts, deliverCard, click, approve, requester } = fixture;
  try {
    const workspaceId = f.admin.user.slackTeamId;
    await f.config.putChannel({ workspaceId, channelId: CHANNEL_ID, label: 'confirm-card', lifecycle: 'active' }, 0);
    const text = `<@${BOT_USER_ID}> create a Desk Agent that anyone here can edit`;
    const applied = await send(CHICKPEA_AGENT_ID, text, 'apply_workspace_changes', {
      operations: [{
        itemId: 'create-desk',
        kind: 'create_agent',
        agent: {
          id: 'agent_confirm_desk',
          name: 'Desk',
          instructions: 'Operate as Desk.',
          editPolicy: 'all_workspace_members',
          enabled: true,
          skills: [],
          mcpServers: [],
          apiConnections: [],
          repositories: [],
        },
      }],
    });
    const { proposalId } = pendingConfirmation(applied);
    assert.equal((await f.config.listUserAgents()).some(({ id }) => id === 'agent_confirm_desk'), false);

    const card = await deliverCard(CHICKPEA_AGENT_ID, text);
    assert.equal(posts.length, 1);
    const pressed = await click(CHICKPEA_AGENT_ID, card!, requester, 0);
    assert.equal(pressed.clicked.managementApprovalProposalId, proposalId);
    assert.equal((await approve(CHICKPEA_AGENT_ID, pressed.clicked, proposalId)).kind, 'message');
    assert.equal((await f.config.getAgent('agent_confirm_desk')).editPolicy, 'all_workspace_members');
    const grants = await f.config.listAgentChannelGrants(workspaceId, CHANNEL_ID);
    assert.deepEqual(grants.map(({ agentId, status }) => ({ agentId, status })),
      [{ agentId: 'agent_confirm_desk', status: 'active' }]);
  } finally {
    fixture.close();
  }
});

test('a setup request that would replace a stored key is refused in Slack, leaving nothing the Agent could apply', async () => {
  const fixture = await confirmationFixture('confirm-card-setup', {
    providerCredentialSource: async () => 'stored',
  });
  const { f, send, posts, deliverCard, typedApproval, requester } = fixture;
  try {
    const text = `<@${BOT_USER_ID}> replace our Anthropic key`;
    const applied = await send(CHICKPEA_AGENT_ID, text, 'apply_workspace_changes', {
      operations: [{
        itemId: 'anthropic-key',
        kind: 'request_setup',
        target: { kind: 'provider_credential', providerId: 'anthropic' },
      }],
    });
    assert.equal(applied.ok, true);
    const value = (applied as { ok: true; result: Record<string, unknown> }).result;
    const [outcome] = value.outcomes as Array<Record<string, unknown>>;
    assert.equal(outcome?.disposition, 'failed', 'no person could approve a one-time link here');
    assert.equal(outcome?.code, 'credential_replacement');
    assert.match(String(outcome?.instruction), /from Admin/);
    assert.equal(outcome?.proposalId, undefined);
    assert.equal(outcome?.setupUrl, undefined, 'no replacement link was issued');

    await deliverCard(CHICKPEA_AGENT_ID, text);
    assert.equal(posts.length, 0);
    assert.equal((await typedApproval(CHICKPEA_AGENT_ID, requester)).proposalId, undefined);
    assert.equal(await f.management.getActiveChangeSetProposal({
      organizationId: f.admin.membership.organizationId,
      actorUserId: f.admin.user.id,
      actorMembershipId: f.admin.membership.id,
      approvalScopeKey: `slack:${f.admin.user.slackTeamId}:${CHANNEL_ID}:${THREAD_TS}:agent:${CHICKPEA_AGENT_ID}`,
    }), undefined);
  } finally {
    fixture.close();
  }
});

test('a second change to an object the change set already changes waits for its own request', async () => {
  const fixture = await confirmationFixture('confirm-card-chained');
  const { f, sprout, send, posts, deliverCard, click, approve, typedApproval, requester } = fixture;
  try {
    // An earlier card in this thread, left unanswered.
    const older = await send(sprout.id, 'make your instructions terse', 'propose_workspace_changes', {
      guideVersion: AGENT_AUTHORING_GUIDE_VERSION,
      authoringReason: 'agent_edit',
      operations: [{
        itemId: 'terse',
        kind: 'update_agent',
        agentId: sprout.id,
        expectedRevision: sprout.revision,
        patch: { instructions: 'Be terse.' },
      }],
    });
    const olderId = (older as { ok: true; result: { proposalId: string } }).result.proposalId;
    assert.equal((await typedApproval(sprout.id, requester)).proposalId, olderId);

    // The second change to Sprout expects the revision the first one makes.
    const text = 'update your profile, then shorten your description';
    const applied = await send(sprout.id, text, 'apply_workspace_changes', {
      operations: [{
        itemId: 'profile',
        kind: 'update_agent',
        agentId: sprout.id,
        expectedRevision: sprout.revision,
        patch: { description: 'Rewrites drafts plainly', instructions: 'Rewrite drafts plainly.' },
      }, {
        itemId: 'shorter',
        kind: 'update_agent',
        agentId: sprout.id,
        expectedRevision: sprout.revision + 1,
        patch: { description: 'Rewrites drafts' },
        dependsOn: ['profile'],
      }],
    });
    const { proposalId, preview } = pendingConfirmation(applied, 'partial');
    assert.match(proposalId, /^changeset_/, 'the first change waits where the host can approve it');
    assert.match(preview, /Rewrites drafts plainly/);
    const shorter = ((applied as { ok: true; result: { outcomes: Array<Record<string, unknown>> } })
      .result.outcomes).find(({ itemId }) => itemId === 'shorter');
    assert.equal(shorter?.disposition, 'skipped');
    assert.equal(shorter?.code, 'revision_conflict');
    assert.match(String(shorter?.instruction), /new request after the person approves/);
    assert.equal((await f.management.getChangeSetProposal(olderId))?.status, 'stale',
      'the newer change set replaces the older card');

    const card = await deliverCard(sprout.id, text);
    assert.ok(card);
    assert.equal(posts.length, 1);
    const { refusal, clicked } = await click(sprout.id, card, requester, 0);
    assert.equal(refusal, undefined);
    assert.equal(clicked.managementApprovalProposalId, proposalId);
    assert.deepEqual(await approve(sprout.id, clicked, proposalId), {
      kind: 'message',
      text: 'Applied the approved changes.',
    });
    const after = await f.config.getAgent(sprout.id);
    assert.equal(after.instructions, 'Rewrite drafts plainly.');
    assert.equal(after.description, 'Rewrites drafts plainly', 'only the reviewed change applied');
  } finally {
    fixture.close();
  }
});
