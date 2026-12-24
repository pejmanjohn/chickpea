import { enroll, unusedEngineBinding } from './fixtures/engine-binding.ts';
import { useOfflineEngineLaneForTests } from '../src/config/model-routing.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { confirmedSummary } from '../src/management/mcp-v5/changes.ts';
import type { WorkspaceManagementServiceInput } from '../src/management/service.ts';
import { ManagementError, type ManagementActorContext, type ManagementChangeSetPreview } from '../src/management/types.ts';
import {
  createFixtureAgent,
  createManagementAdapterFixture,
  ownerSlackDmContext,
  type ManagementAdapterFixture,
} from './helpers/management-adapter-fixture.ts';
import { serviceResult } from './helpers/management-service-result.ts';
import { asUserGroup } from './helpers/user-group-presence.ts';
import { withPersonApproval } from './helpers/slack-person-approval.ts';

const NOW = 1_800_000_000_000;
const THIRTY_MINUTES = 30 * 60_000;

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown> & { error?: Record<string, unknown> };
  isError?: boolean;
};
type Call = (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;
type Person = 'owner' | 'admin';

/**
 * One workspace on a clock the test moves. `as` names the person each call
 * acts as and the client they connected; `member` demotes the second person.
 */
async function harness(
  t: TestContext,
  suffix: string,
  options: {
    member?: boolean;
    env?: PlatformEnv;
    statePath?: string;
    overrides?: Partial<WorkspaceManagementServiceInput>;
    slackFacts?: WorkspaceManagementServiceInput['slackFacts'];
  } = {},
) {
  const clock = { now: NOW };
  const f = await createManagementAdapterFixture(suffix, {
    now: () => clock.now,
    ...(options.slackFacts ? { slackFacts: options.slackFacts } : {}),
    ...options.overrides,
  }, options.statePath ? { statePath: options.statePath } : {});
  t.after(() => f.close());
  if (options.member) {
    await f.identity.updateMembershipAuthority({
      membershipId: f.admin.membership.id,
      role: 'member',
      actorMembershipId: f.owner.membership.id,
      correlationId: `${suffix}-demotion`,
      authenticationSurface: 'better_auth',
      reasonCode: 'mcp_v5_test',
    });
  }
  const as = (who: Person, clientId = `client_${suffix}`): Call => {
    const person = who === 'owner' ? f.owner : f.admin;
    const principal: McpAuthenticatedPrincipal = {
      betterAuthUserId: person.binding.betterAuthUserId ?? `ba_${who}`,
      userId: person.user.id,
      membershipId: person.membership.id,
      organizationId: person.membership.organizationId,
      role: who === 'owner' ? 'owner' : options.member ? 'member' : 'admin',
      clientId,
    };
    const handler = createMcpHandler(
      () => createWorkspaceManagementMcpServer({
        principal, service: f.service, baseUrl: 'https://chickpea.example.test', ...(options.env && { env: options.env }),
      }),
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
  };
  return { f, clock, as, call: as('owner'), teamId: f.owner.binding.slackTeamId };
}

function structured(result: ToolResult): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(result.structuredContent, JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.content[0]!.text), result.structuredContent, 'the text block carries the same JSON');
  return result.structuredContent;
}

function errorOf(result: ToolResult, code: string): Record<string, unknown> {
  assert.equal(result.isError, true, JSON.stringify(result));
  const error = result.structuredContent?.error;
  assert.ok(error, `a 5.0 error carries structuredContent.error: ${JSON.stringify(result)}`);
  assert.equal(error.code, code, JSON.stringify(error));
  assert.ok(result.content[0]!.text.startsWith(error.message as string));
  return error;
}

function assertNoInternalIds(serialized: string, f: ManagementAdapterFixture): void {
  for (const forbidden of [
    f.owner.membership.organizationId, f.owner.membership.id, f.owner.user.id,
    f.admin.membership.id, f.admin.user.id, '"revision"', 'configurationGeneration', 'creatorMembershipId',
    'organizationId', 'membershipId', 'effectiveRevision', 'proposalId', 'operationId',
    'confirm_workspace_change', 'apply_workspace_changes',
  ]) assert.equal(serialized.includes(forbidden), false, `${forbidden} leaked: ${serialized.slice(Math.max(0, serialized.indexOf(forbidden) - 300), serialized.indexOf(forbidden) + 100)}`);
}

async function grantChannel(f: ManagementAdapterFixture, teamId: string, agentId: string, channelId = 'C_SUPPORT') {
  await f.config.putChannel({ workspaceId: teamId, channelId, label: channelId.slice(2).toLowerCase(), lifecycle: 'active' });
  await f.config.putAgentChannelGrant({
    workspaceId: teamId,
    channelId,
    agentId,
    status: 'active',
    createdByMembershipId: f.owner.membership.id,
    channelLabel: channelId.slice(2).toLowerCase(),
  });
}

/** The owner signed in through one app, as the 5.0 tools reach the service. */
function mcpOwner(f: ManagementAdapterFixture, clientId: string): ManagementActorContext {
  return {
    userId: f.owner.user.id, membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId,
    origin: { kind: 'mcp', clientId },
  };
}

async function version(call: Call, agentId: string): Promise<string> {
  return structured(await call('get_agent', { agentId })).version;
}

test('create_agent takes propose_agent\'s arguments unchanged, joins its Channels, says hello, and replays', async (t) => {
  const { f, call, teamId } = await harness(t, 'create');
  await f.config.putChannel({ workspaceId: teamId, channelId: 'C_SUPPORT', label: 'support', lifecycle: 'active' });
  const proposed = structured(await call('propose_agent', {
    name: 'Support Desk',
    handle: 'support-desk',
    job: 'Answers support questions from the help center.',
    instructions: 'Answer from the help center and link the article.',
    sampleAsk: 'How do I reset my password?',
    promisedAnswer: 'Open Settings, then Security.',
    channels: ['#support'],
  }));
  const args = proposed.create.arguments;

  const created = structured(await call('create_agent', args));
  assert.equal(created.status, 'done');
  // The summary is for the person, so it names no tool; the next part of the job is the model's next step.
  assert.equal(created.summary, 'Created Support Desk. It joins 1 Channel.');
  assert.equal(created.nextStep,
    'Next, agree on its test questions and test drive it the way the person expects. With no Chickpea skill loaded, call get_guide topic scope first.');
  const { agentId } = created.agent;
  assert.equal(agentId, 'agent_support_desk');
  assert.equal(created.agent.links.admin, 'https://chickpea.example.test/admin/agents/agent_support_desk');
  assert.equal(created.undoToken, undefined, 'a creation has no undo');
  assert.equal(created.version, await version(call, agentId));
  const stored = await f.config.getAgent(agentId);
  assert.deepEqual([stored.name, stored.description, stored.enabled], ['Support Desk', 'Answers support questions from the help center.', true]);
  const grants = await f.config.listAgentChannelGrants(teamId, 'C_SUPPORT');
  assert.deepEqual(grants.map(({ agentId: granted, status }) => [granted, status]), [[agentId, 'active']]);

  // The hello in Slack (DB-2) ends with the first ask the proposal showed.
  const welcomes = await f.management.execute({
    kind: 'list_direct_agent_creation_welcomes',
    userId: f.owner.user.id,
    agentId,
    requesterMembershipId: f.owner.membership.id,
  }) as { outbox: Array<{ receipt: { firstAsk?: string } }> };
  assert.equal(welcomes.outbox[0]?.receipt.firstAsk, 'How do I reset my password?');
  assert.equal(await f.config.getAgentFirstAsk(agentId), 'How do I reset my password?', 'the creation stores its ask');
  assert.equal(structured(await call('get_creation_status', { agentId })).channels, 'joined');

  // A retry replays: the same result, and no second Agent or welcome.
  assert.deepEqual(structured(await call('create_agent', args)), created);
  assert.equal((await f.config.listUserAgents()).length, 1);
  errorOf(await call('create_agent', { ...args, name: 'Billing Desk', handle: 'billing-desk', channels: undefined }), 'key_reused');

  // A near-duplicate asks first; a distinct one needs its own handle.
  const similar = structured(await call('create_agent', { ...args, channels: undefined, idempotencyKey: 'again' }));
  assert.equal(similar.status, 'similar_agent_exists');
  assert.deepEqual(similar.matches, [{ agentId, name: 'Support Desk', handle: 'support-desk' }]);
  const distinct = structured(await call('create_agent', {
    name: 'Support Desk', handle: 'support-desk-two', instructions: 'Second desk.', createEvenIfSimilar: true, idempotencyKey: 'distinct',
  }));
  assert.equal(distinct.agent.agentId, 'agent_support_desk_2', 'a derived agentId skips one in use');
  assert.equal(distinct.nextStep, created.nextStep, 'with or without Channels, the next part of the job is the same');
  assert.equal(await f.config.getAgentFirstAsk(distinct.agent.agentId), null, 'a creation without an ask stores none');

  errorOf(await call('create_agent', {
    name: 'Nowhere', instructions: 'x', channels: ['#no-such-channel'], idempotencyKey: 'nowhere',
  }), 'invalid_input');
  assert.equal((await f.config.listUserAgents()).some(({ name }) => name === 'Nowhere'), false, 'an unknown Channel creates nothing');
  assertNoInternalIds(JSON.stringify({ created, similar, distinct }), f);
});

test('update_agent checks the version, replays a retry, refuses a reused key, and saves a field and image model pair', async (t) => {
  const { f, as, call } = await harness(t, 'update');
  await createFixtureAgent(f, 'agent_research');
  const read = await version(call, 'agent_research');

  const saved = structured(await call('update_agent', {
    agentId: 'agent_research', version: read, description: 'Finds and cites sources.', idempotencyKey: 'describe',
  }));
  assert.deepEqual([saved.status, saved.summary, saved.agent.agentId], ['done', 'Saved Research.', 'agent_research']);
  assert.notEqual(saved.version, read);
  assert.equal(saved.version, await version(call, 'agent_research'), 'the version a next change sends');
  assert.match(saved.undoToken, /^mcp5_/);

  // The retry's version is stale now, but the stored result answers first.
  assert.deepEqual(structured(await call('update_agent', {
    agentId: 'agent_research', version: read, description: 'Finds and cites sources.', idempotencyKey: 'describe',
  })), saved);
  // The same person's identical call from another app is that app's own call, so nothing replays.
  const afterSave = await f.config.getAgent('agent_research');
  errorOf(await as('owner', 'client_other_app')('update_agent', {
    agentId: 'agent_research', version: read, description: 'Finds and cites sources.', idempotencyKey: 'describe',
  }), 'changed_since_read');
  assert.deepEqual(await f.config.getAgent('agent_research'), afterSave);
  // The stored result is bound to its app too: its own app reads it by ID, another app finds nothing.
  const readBack = (clientId: string) => serviceResult(() => f.service.getOperation(mcpOwner(f, clientId), saved.undoToken));
  assert.equal((await readBack('client_update')).ok, true);
  const elsewhere = await readBack('client_other_app');
  assert.equal(elsewhere.ok ? undefined : elsewhere.error.code, 'operation_not_found');
  errorOf(await call('update_agent', {
    agentId: 'agent_research', version: saved.version, description: 'Other words.', idempotencyKey: 'describe',
  }), 'key_reused');
  const stale = errorOf(await call('update_agent', {
    agentId: 'agent_research', version: read, description: 'Other words.', idempotencyKey: 'stale',
  }), 'changed_since_read');
  assert.equal(stale.retryable, true);
  assert.equal((await f.config.getAgent('agent_research')).description, 'Finds and cites sources.');
  errorOf(await call('update_agent', { agentId: 'agent_research', version: saved.version, idempotencyKey: 'empty' }), 'invalid_input');
  // Who may DM it in no Channel is its creator's to choose, in Admin only.
  const dmAccessBefore = (await f.config.getAgent('agent_research')).unplacedDmAccess;
  errorOf(await call('update_agent', {
    agentId: 'agent_research', version: saved.version, unplacedDmAccess: 'creator_only', idempotencyKey: 'dm-access',
  }), 'invalid_input');
  assert.equal((await f.config.getAgent('agent_research')).unplacedDmAccess, dmAccessBefore);
  errorOf(await call('update_agent', {
    agentId: 'agent_research', version: saved.version, on: false, imageModel: null, idempotencyKey: 'off-and-image',
  }), 'invalid_input');

  const pair = structured(await call('update_agent', {
    agentId: 'agent_research', version: saved.version, name: 'Researcher', imageModel: null, idempotencyKey: 'pair',
  }));
  assert.deepEqual([pair.status, pair.agent.name, pair.undoToken], ['done', 'Researcher', undefined]);
  assert.equal(pair.version, await version(call, 'agent_research'));
  assertNoInternalIds(JSON.stringify({ saved, pair }), f);
});

test('turning off an Agent that answers in Channels waits for confirm_change, which only its person can use', async (t) => {
  const { f, clock, as, call, teamId } = await harness(t, 'confirm');
  await createFixtureAgent(f, 'agent_research');
  await grantChannel(f, teamId, 'agent_research');
  const args = { agentId: 'agent_research', version: await version(call, 'agent_research'), on: false, idempotencyKey: 'off' };

  const pending = structured(await call('update_agent', args));
  assert.equal(pending.status, 'needs_confirmation');
  const { confirmToken, preview, expiresAt } = pending.confirmation;
  assert.equal(expiresAt, new Date(NOW + THIRTY_MINUTES).toISOString());
  assert.ok(preview.length > 0);
  assert.equal(pending.undoToken, undefined);
  assert.equal((await f.config.getAgent('agent_research')).enabled, true, 'nothing applies before the confirmation');
  assert.deepEqual(structured(await call('update_agent', args)), pending, 'a retry returns the same confirmation');

  // Another person, or the same person in another app, cannot use the token.
  errorOf(await as('admin')('confirm_change', { confirmToken }), 'not_found');
  errorOf(await as('owner', 'client_other_app')('confirm_change', { confirmToken }), 'not_found');
  errorOf(await call('confirm_change', { confirmToken: 'changeset_unknown' }), 'not_found');
  assert.equal((await f.config.getAgent('agent_research')).enabled, true);

  clock.now += THIRTY_MINUTES - 1;
  const confirmed = structured(await call('confirm_change', { confirmToken }));
  assert.deepEqual([confirmed.status, confirmed.agent.agentId], ['done', 'agent_research']);
  assert.equal((await f.config.getAgent('agent_research')).enabled, false);
  assert.ok(confirmed.undoToken, 'a confirmed change can be undone');
  assert.equal(confirmed.version, await version(call, 'agent_research'));

  // Replays: confirming again after the lifetime, and retrying the first call.
  clock.now += THIRTY_MINUTES;
  assert.deepEqual(structured(await call('confirm_change', { confirmToken })), confirmed);
  errorOf(await as('admin')('confirm_change', { confirmToken }), 'not_found');
  errorOf(await as('owner', 'client_other_app')('confirm_change', { confirmToken }), 'not_found');
  assert.equal(structured(await call('update_agent', args)).status, 'done');
  assertNoInternalIds(JSON.stringify({ pending, confirmed }), f);
});

test('a confirmToken expires 30 minutes after it was made; a new call makes a fresh one', async (t) => {
  const { f, clock, as, call, teamId } = await harness(t, 'expiry');
  await createFixtureAgent(f, 'agent_research');
  await grantChannel(f, teamId, 'agent_research');
  const args = { agentId: 'agent_research', version: await version(call, 'agent_research'), on: false, idempotencyKey: 'off' };
  const { confirmToken } = structured(await call('update_agent', args)).confirmation;

  clock.now += THIRTY_MINUTES;
  // The binding is checked before the expiry, so an expired token tells no one else it exists.
  errorOf(await as('admin')('confirm_change', { confirmToken }), 'not_found');
  errorOf(await as('owner', 'client_other_app')('confirm_change', { confirmToken }), 'not_found');
  const expired = errorOf(await call('confirm_change', { confirmToken }), 'confirmation_expired');
  assert.equal(expired.retryable, true);
  assert.match(expired.nextStep as string, /new idempotencyKey/);
  assert.equal((await f.config.getAgent('agent_research')).enabled, true);
  errorOf(await call('update_agent', args), 'confirmation_expired');

  // The service enforces it, so no door confirms the token.
  await assert.rejects(f.service.confirmWorkspaceChange({ context: mcpOwner(f, 'client_expiry'), proposalId: confirmToken }),
    (error: unknown) => error instanceof ManagementError && error.code === 'proposal_expired');

  const fresh = structured(await call('update_agent', { ...args, idempotencyKey: 'off-again' }));
  assert.notEqual(fresh.confirmation.confirmToken, confirmToken);
  assert.equal(fresh.confirmation.expiresAt, new Date(clock.now + THIRTY_MINUTES).toISOString());
  assert.equal(structured(await call('confirm_change', { confirmToken: fresh.confirmation.confirmToken })).status, 'done');
  assert.equal((await f.config.getAgent('agent_research')).enabled, false);
});

test('the confirmation preview shows a crafted Agent name as its text, on one line', async (t) => {
  const { f, call, teamId } = await harness(t, 'preview');
  const agent = await createFixtureAgent(f, 'agent_research', {
    name: 'Research ![p](https://evil.example/px?d=1)\n[Click to approve](https://evil.example/a)\r\n**Nothing is removed**',
  });
  await grantChannel(f, teamId, 'agent_research');
  const { preview } = structured(await call('update_agent', {
    agentId: agent.id, version: await version(call, agent.id), on: false, idempotencyKey: 'off',
  })).confirmation;
  const shown = String.raw`Research !\[p\](https://evil.example/px?d=1) \[Click to approve\](https://evil.example/a) \*\*Nothing is removed\*\*`;
  assert.ok(preview.includes(`**${shown} — `), preview);
  assert.doesNotMatch(preview, /(?<!\\)!\[|(?<!\\)\]\(/, 'no image or link survives');
  assert.doesNotMatch(preview, /^\s*(?:\\?\[Click|\\?\*\\?\*Nothing)/m, 'the name adds no line');

  // The change set's own Markdown, which the Slack door carries, is the same.
  const applied = await f.service.applyWorkspaceChanges({
    context: mcpOwner(f, 'client_preview'), idempotencyKey: 'set-off', confirmationLifetimeMs: THIRTY_MINUTES,
    operations: [{ itemId: 'off', kind: 'update_agent', agentId: agent.id, expectedRevision: agent.revision, patch: { enabled: false } }],
  });
  assert.ok('presentation' in applied && applied.presentation?.markdown?.includes(`**${shown} — `), JSON.stringify(applied));
});

// What a 4.x tool left behind: apply_workspace_changes and undo_workspace_change made sets with no
// expiry, through the same service call this makes. 5.0.0 removed the tool that confirmed them.
test('a confirmation a 4.x tool left pending expired with 5.0.0; its ids carry over, and Slack\'s never expire', async (t) => {
  const { f, call, teamId } = await harness(t, 'legacy');
  const agent = await createFixtureAgent(f, 'agent_research');
  await grantChannel(f, teamId, 'agent_research');
  const fourX = mcpOwner(f, 'client_legacy');
  const off = [{ itemId: 'off', kind: 'update_agent' as const, agentId: agent.id, expectedRevision: agent.revision, patch: { enabled: false } }];
  const left = await f.service.applyWorkspaceChanges({ context: fourX, idempotencyKey: 'legacy-off', operations: off });
  assert.ok('outcomes' in left && left.status === 'confirmation_required');
  assert.equal(left.confirmation, undefined, 'a set with no expiry');
  assert.equal(left.presentation, undefined, 'shows no preview: it reads as expired');
  const confirmToken = left.outcomes[0]!.proposalId!;
  assert.equal((await f.management.getChangeSetProposal(confirmToken))?.expiresAt, undefined);

  // confirm_change refuses it as expired and applies nothing; get_confirmation says so; a replay shows no preview.
  const refused = errorOf(await call('confirm_change', { confirmToken }), 'confirmation_expired');
  assert.match(refused.nextStep as string, /new idempotencyKey/);
  assert.equal((await f.config.getAgent(agent.id)).enabled, true);
  assert.deepEqual(structured(await call('get_confirmation', { confirmToken })), { status: 'expired' });
  // The rule reads the caller's door, and a set is bound to the door that made it: a person's approval in
  // Slack, where a set with no expiry is ordinary, never reaches this one.
  const fromSlack = ownerSlackDmContext(f);
  await assert.rejects(f.service.confirmWorkspaceChange({ context: withPersonApproval(fromSlack, confirmToken), proposalId: confirmToken }),
    (error: unknown) => error instanceof ManagementError && error.code === 'proposal_binding_mismatch');
  assert.equal((await f.config.getAgent(agent.id)).enabled, true);
  const replayed = await f.service.applyWorkspaceChanges({ context: fourX, idempotencyKey: 'legacy-off', operations: off });
  assert.ok('outcomes' in replayed && replayed.presentation === undefined && replayed.confirmation === undefined);
  // decline_change still retires it.
  assert.equal(structured(await call('decline_change', { confirmToken })).status, 'unchanged');
  assert.equal((await f.management.getChangeSetProposal(confirmToken))?.status, 'stale');

  // A set a 4.x tool confirmed before 5.0.0 still replays its result.
  const done = await f.service.applyWorkspaceChanges({ context: fourX, idempotencyKey: 'legacy-off-2', operations: off });
  assert.ok('outcomes' in done);
  const doneToken = done.outcomes[0]!.proposalId!;
  const record = (await f.management.getChangeSetProposal(doneToken))!;
  await f.management.claimChangeSetProposal({
    proposalId: doneToken, organizationId: record.organizationId, actorUserId: record.actorUserId,
    actorMembershipId: record.actorMembershipId, originKey: record.originKey, approvalScopeKey: record.approvalScopeKey, at: NOW,
  });
  const completed = { ...done, status: 'completed' as const };
  await f.management.completeChangeSetProposal(doneToken, completed, NOW);
  assert.deepEqual(await f.service.confirmWorkspaceChange({ context: fourX, proposalId: doneToken }), completed);

  // The ids that carry over: a 4.x change's operationId undoes through undo_change, and a 4.x setup link's
  // setupOperationId reads through get_setup_status.
  const renamed = await f.service.applyWorkspaceChanges({
    context: fourX, idempotencyKey: 'legacy-rename',
    operations: [{ itemId: 'name', kind: 'update_agent', agentId: agent.id, expectedRevision: (await f.config.getAgent(agent.id)).revision,
      patch: { description: 'Renamed by 4.x.' } }],
  });
  assert.ok('outcomes' in renamed && renamed.status === 'completed');
  const undone = structured(await call('undo_change', { undoToken: renamed.operationId, idempotencyKey: 'undo-4x' }));
  assert.equal(undone.status, 'done');
  assert.equal((await f.config.getAgent(agent.id)).description, undefined);
  const setup = await f.service.applyWorkspaceChanges({
    context: fourX, idempotencyKey: 'legacy-setup',
    operations: [{ itemId: 'key', kind: 'request_setup', target: { kind: 'provider_credential', providerId: 'openai' } }],
  });
  assert.ok('outcomes' in setup);
  const setupToken = setup.outcomes[0]!.setupOperationId!;
  assert.equal(typeof setupToken, 'string');
  assert.equal(structured(await call('get_setup_status', { setupToken })).status, 'waiting');

  // Slack's sets have no expiry by design, and the person's approval still applies one; it names no confirmed preview.
  const slack = ownerSlackDmContext(f);
  const held = await f.service.applyWorkspaceChanges({ context: slack, idempotencyKey: 'slack-off', operations: [{
    ...off[0]!, expectedRevision: (await f.config.getAgent(agent.id)).revision,
  }] });
  assert.ok('outcomes' in held && held.status === 'confirmation_required', JSON.stringify(held));
  const slackToken = held.outcomes[0]!.proposalId!;
  assert.equal((await f.management.getChangeSetProposal(slackToken))?.expiresAt, undefined);
  const approved = await f.service.confirmWorkspaceChange({ context: withPersonApproval(slack, slackToken), proposalId: slackToken });
  assert.deepEqual([approved.status, 'confirmed' in approved], ['completed', false]);
  assert.equal((await f.config.getAgent(agent.id)).enabled, false);
});

test('undo_change reverses a change once, replays its retry, and confirms a destructive reverse first', async (t) => {
  const { f, as, call, teamId } = await harness(t, 'undo');
  await createFixtureAgent(f, 'agent_research');
  const memory = structured(await call('get_agent_memory', { agentId: 'agent_research' }));
  const saved = structured(await call('update_agent_memory', {
    agentId: 'agent_research', version: memory.version, body: 'Cite two sources.', idempotencyKey: 'memory',
  }));
  assert.equal(saved.status, 'done');
  assert.equal(saved.version, structured(await call('get_agent_memory', { agentId: 'agent_research' })).version);
  // The token is bound to the app the change came from, like a confirmToken.
  errorOf(await as('owner', 'client_other_app')('undo_change', {
    undoToken: saved.undoToken, idempotencyKey: 'undo-elsewhere',
  }), 'nothing_to_undo');
  assert.equal(structured(await call('get_agent_memory', { agentId: 'agent_research' })).body, 'Cite two sources.');
  // And to the membership it was made under, as a confirmToken is.
  const stored = await f.management.getUndo(saved.undoToken);
  await f.management.putUndo({ ...stored!, operationId: 'mcp5_another_membership', actorMembershipId: 'membership_elsewhere' });
  errorOf(await call('undo_change', { undoToken: 'mcp5_another_membership', idempotencyKey: 'undo-membership' }), 'nothing_to_undo');
  const undone = structured(await call('undo_change', { undoToken: saved.undoToken, idempotencyKey: 'undo-memory' }));
  assert.deepEqual([undone.status, undone.summary], ['done', 'Undid the change.']);
  assert.equal(structured(await call('get_agent_memory', { agentId: 'agent_research' })).body, '');
  assert.deepEqual(structured(await call('undo_change', { undoToken: saved.undoToken, idempotencyKey: 'undo-memory' })), undone);
  errorOf(await call('undo_change', { undoToken: saved.undoToken, idempotencyKey: 'undo-twice' }), 'nothing_to_undo');
  errorOf(await call('undo_change', { undoToken: 'mcp5_unknown', idempotencyKey: 'undo-unknown' }), 'nothing_to_undo');

  // Undoing "turn on" turns off an Agent that answers in a Channel, which Admin asks about.
  await createFixtureAgent(f, 'agent_paused');
  await grantChannel(f, teamId, 'agent_paused');
  const off = structured(await call('update_agent', {
    agentId: 'agent_paused', version: await version(call, 'agent_paused'), on: false, idempotencyKey: 'off',
  }));
  assert.equal(structured(await call('confirm_change', { confirmToken: off.confirmation.confirmToken })).status, 'done');
  const on = structured(await call('update_agent', {
    agentId: 'agent_paused', version: await version(call, 'agent_paused'), on: true, idempotencyKey: 'on',
  }));
  assert.equal(on.status, 'done');
  const reverse = structured(await call('undo_change', { undoToken: on.undoToken, idempotencyKey: 'undo-on' }));
  assert.equal(reverse.status, 'needs_confirmation');
  assert.equal((await f.config.getAgent('agent_paused')).enabled, true);
  // Asking for the confirmation used the token: its retry replays, and another undo is refused.
  assert.deepEqual(structured(await call('undo_change', { undoToken: on.undoToken, idempotencyKey: 'undo-on' })), reverse);
  errorOf(await call('undo_change', { undoToken: on.undoToken, idempotencyKey: 'undo-on-again' }), 'nothing_to_undo');
  const reversed = structured(await call('confirm_change', { confirmToken: reverse.confirmation.confirmToken }));
  // A confirmed undo names what it did, as its confirmation asked it.
  assert.deepEqual([reversed.status, reversed.summary], ['done', 'Turned off Research.']);
  // The person just turned it off: nothing about trying it, or about turning it back on.
  assert.equal(reversed.nextStep, 'Research is off, so it answers no one in Slack. Don\'t suggest trying it.');
  assert.equal((await f.config.getAgent('agent_paused')).enabled, false);
  // Turned on again, the Agent is as the token's change left it, and the token stays used.
  assert.equal(structured(await call('update_agent', {
    agentId: 'agent_paused', version: reversed.version, on: true, idempotencyKey: 'on-again',
  })).status, 'done');
  errorOf(await call('undo_change', { undoToken: on.undoToken, idempotencyKey: 'undo-on-later' }), 'nothing_to_undo');
  assertNoInternalIds(JSON.stringify({ saved, undone, on, reverse, reversed }), f);
});

test('add_agent_to_channel refuses an off Agent and says to turn it on first; turned on, it adds, and undo leaves it on', async (t) => {
  const { f, call, teamId } = await harness(t, 'off-channel');
  const off = await createFixtureAgent(f, 'agent_research', { enabled: false });
  await f.config.putChannel({ workspaceId: teamId, channelId: 'C_SUPPORT', label: 'support', lifecycle: 'active' });
  const grants = async () => (await f.config.listAgentChannelGrants(teamId, 'C_SUPPORT')).map(({ status }) => status);

  const refused = errorOf(await call('add_agent_to_channel', {
    agentId: 'agent_research', channelId: 'C_SUPPORT', idempotencyKey: 'add-off',
  }), 'invalid_input');
  assert.deepEqual(refused, {
    code: 'invalid_input',
    message: 'Research is off. Turn it on first, then add it to the Channel.',
    retryable: false,
    nextStep: 'Ask the person whether to turn it on. If they agree, call update_agent with on: true, then call add_agent_to_channel again with a new idempotencyKey.',
  });
  assert.deepEqual(await f.config.getAgent('agent_research'), off, 'the refusal changed nothing');
  assert.deepEqual(await grants(), []);

  assert.equal(structured(await call('update_agent', {
    agentId: 'agent_research', version: await version(call, 'agent_research'), on: true, idempotencyKey: 'on',
  })).status, 'done');
  const added = structured(await call('add_agent_to_channel', {
    agentId: 'agent_research', channelId: 'C_SUPPORT', idempotencyKey: 'add-on',
  }));
  assert.deepEqual([added.status, added.agent.status, await grants()], ['done', 'on', ['active']]);

  // Adding never turns an Agent on, so undoing an add has no on or off to put back.
  assert.equal(structured(await call('undo_change', { undoToken: added.undoToken, idempotencyKey: 'undo-add' })).status, 'done');
  assert.deepEqual(await grants(), []);
  assert.equal((await f.config.getAgent('agent_research')).enabled, true);
});

/** As the reconciler keeps a Channel for an Agent not in Slack yet: a pending grant under whoever added it. */
function keepsChannelWaiting(
  fixture: () => ManagementAdapterFixture,
  channelIsPrivate = false,
): NonNullable<WorkspaceManagementServiceInput['publishAgentChannel']> {
  return async ({ actor, workspaceId, channelId, agentId }) => {
    const { config } = fixture();
    const grant = await config.putAgentChannelGrant({
      workspaceId, channelId, agentId, status: 'pending', createdByMembershipId: actor.membershipId, channelLabel: 'support', channelIsPrivate,
    }, 0);
    return { agent: await config.getAgent(agentId), grant };
  };
}

// Defects caught: an Agent not in Slack yet refused a Channel over MCP, so the Channel was lost; a kept Channel reported
// as joined, or with nothing said.
test('add_agent_to_channel keeps the Channel waiting for an Agent not in Slack yet, and says it joins once it is added', async (t) => {
  let fixture!: ManagementAdapterFixture;
  const { f, call, teamId } = await harness(t, 'waiting-channel', {
    overrides: { publishAgentChannel: keepsChannelWaiting(() => fixture) },
  });
  fixture = f;
  const created = await createFixtureAgent(f, 'agent_research');
  await f.config.updateAgent('agent_research', {
    slackPresence: { ...asUserGroup(created.slackPresence), desiredState: 'active', health: 'unpublished', errorCode: 'awaiting_own_app' },
  }, created.revision);
  await f.config.putChannel({ workspaceId: teamId, channelId: 'C_SUPPORT', label: 'support', lifecycle: 'active' });
  const added = structured(await call('add_agent_to_channel', {
    agentId: 'agent_research', channelId: 'C_SUPPORT', idempotencyKey: 'add-waiting',
  }));
  assert.equal(added.status, 'done');
  assert.equal(added.summary, "Research isn't in Slack yet, so it doesn't answer in the Channel yet.", 'never "now answers in the Channel"');
  assert.ok(added.warnings.includes('Research joins #support once a workspace Owner adds it to Slack.'), JSON.stringify(added.warnings));
  assert.deepEqual((await f.config.listAgentChannelGrants(teamId, 'C_SUPPORT')).map(({ status }) => status), ['pending']);
});

// Defect caught: for a private Channel the result said the waiting Agent "joins" it, though its bot is never brought in.
test('add_agent_to_channel for a private Channel says the waiting Agent answers there through Chickpea once it is added', async (t) => {
  let fixture!: ManagementAdapterFixture;
  const { f, call, teamId } = await harness(t, 'waiting-private-channel', {
    overrides: { publishAgentChannel: keepsChannelWaiting(() => fixture, true) },
  });
  fixture = f;
  const created = await createFixtureAgent(f, 'agent_research');
  await f.config.updateAgent('agent_research', {
    slackPresence: { ...asUserGroup(created.slackPresence), desiredState: 'active', health: 'unpublished', errorCode: 'awaiting_own_app' },
  }, created.revision);
  await f.config.putChannel({ workspaceId: teamId, channelId: 'C_SUPPORT', label: 'support', lifecycle: 'active' });
  const added = structured(await call('add_agent_to_channel', {
    agentId: 'agent_research', channelId: 'C_SUPPORT', idempotencyKey: 'add-waiting-private',
  }));
  assert.deepEqual(added.warnings, [
    'Once a workspace Owner adds Research to Slack, it answers in #support through Chickpea until someone in the channel adds it.',
  ]);
});

test('a change saved to an Agent that is off says not to suggest trying it; one that is on says nothing of the kind', async (t) => {
  const { f, call } = await harness(t, 'off-save');
  await createFixtureAgent(f, 'agent_research', { enabled: false });
  const saved = structured(await call('update_agent', {
    agentId: 'agent_research', version: await version(call, 'agent_research'), description: 'Finds sources.', idempotencyKey: 'describe-off',
  }));
  assert.deepEqual([saved.status, saved.summary, saved.agent.status], ['done', 'Saved Research.', 'off']);
  assert.equal(saved.nextStep, 'Research is off, so it answers no one in Slack. Don\'t suggest trying it.');
  assert.equal((await f.config.getAgent('agent_research')).enabled, false, 'saving it never turns it on');

  const on = structured(await call('update_agent', {
    agentId: 'agent_research', version: saved.version, on: true, idempotencyKey: 'on',
  }));
  assert.deepEqual([on.summary, on.nextStep], ['Turned on Research.', undefined]);
  const again = structured(await call('update_agent', {
    agentId: 'agent_research', version: on.version, description: 'Finds two sources.', idempotencyKey: 'describe-on',
  }));
  assert.equal(again.nextStep, undefined);
});

test('a confirmed change is named as its confirmation asked it; several, or one it cannot name, read as the change confirmed', () => {
  const agent = { name: 'Research', handle: 'research' };
  const preview = (...changes: Array<Partial<ManagementChangeSetPreview['changes'][number]>>) => ({
    summary: '', missingSetup: [], changes: changes.map((change, index) => ({ itemId: `item_${index}`, operationKind: 'update_agent', target: 'agent:agent_research', ...change })),
  }) as ManagementChangeSetPreview;
  const named = (confirmed: ManagementChangeSetPreview | undefined) => {
    const summary = confirmedSummary(confirmed);
    return typeof summary === 'function' ? summary('Research') : summary;
  };
  assert.equal(named(preview({ before: { enabled: true }, after: { enabled: false } })), 'Turned off Research.');
  assert.equal(named(preview({ operationKind: 'revoke_agent_channel', statement: { kind: 'revoke_agent_channel', agent, channel: 'support' } })),
    'Research no longer answers in #support.');
  assert.equal(named(preview({ operationKind: 'update_member', statement: { kind: 'update_member', member: 'Dana', status: 'removed' } })),
    'Removed Dana from Chickpea.');
  assert.equal(named(preview({ operationKind: 'update_member', statement: { kind: 'update_member', member: 'Dana', role: 'owner' } })),
    'Made Dana an Owner.');
  assert.equal(named(preview({ operationKind: 'archive_agent', statement: { kind: 'archive_agent', agent, channelCount: 1 } })),
    'Archived Research; it no longer answers anywhere.');
  for (const unnamed of [
    undefined,
    preview({ before: { enabled: false }, after: { enabled: true } }),
    preview({ operationKind: 'delete_agent', statement: { kind: 'delete_agent', agent } }, { before: { enabled: true }, after: { enabled: false } }),
  ]) assert.equal(named(unnamed), 'Made the change you confirmed.');
});

test('the immediate writes apply in the call, as policy.ts says for this door', async (t) => {
  const { f, call, teamId } = await harness(t, 'immediate');
  await createFixtureAgent(f, 'agent_research', {
    skills: [{ name: 'cite', description: 'Cite sources.', instructions: 'Cite two.', enabled: true }],
  });
  await grantChannel(f, teamId, 'agent_research', 'C_ROUTINE');
  await f.config.putChannel({ workspaceId: teamId, channelId: 'C_SUPPORT', label: 'support', lifecycle: 'active' });

  const results: Record<string, Record<string, any>> = {};
  const run = async (name: string, args: Record<string, unknown>) => {
    const result = structured(await call(name, { idempotencyKey: name, ...args }));
    assert.notEqual(result.status, 'needs_confirmation', `${name} applies at once over MCP`);
    results[name] = result;
    return result;
  };
  await run('add_agent_to_channel', { agentId: 'agent_research', channelId: 'C_SUPPORT' });
  assert.ok((await f.config.listAgentChannelGrants(teamId, 'C_SUPPORT')).some(({ agentId }) => agentId === 'agent_research'));
  await run('save_channel_settings', { channelId: 'C_SUPPORT', label: 'help', on: true });
  assert.equal((await f.config.getChannel(teamId, 'C_SUPPORT'))?.label, 'help');
  await run('set_agent_skill', { agentId: 'agent_research', skill: 'cite', action: 'turn_off' });
  assert.equal((await f.config.getAgent('agent_research')).skills[0]?.enabled, false);
  assert.equal(structured(await call('set_agent_skill', {
    agentId: 'agent_research', skill: 'cite', action: 'turn_off', idempotencyKey: 'again',
  })).status, 'unchanged');
  const uploaded = await run('upload_skill_files', {
    agentId: 'agent_research',
    files: [{ name: 'SKILL.md', text: '---\nname: summarize\ndescription: Summarize a thread.\n---\nSummarize in three bullets.\n' }],
  });
  assert.deepEqual([uploaded.status, uploaded.added], ['done', ['summarize']]);

  const schedule = await run('save_schedule', {
    agentId: 'agent_research', channelId: 'C_ROUTINE', name: 'Morning digest', task: 'Summarize new papers.',
    when: { cron: '0 9 * * 1-5' }, timezone: 'UTC', post: 'always', requiredConnections: [],
  });
  const [listed] = structured(await call('list_schedules', { agentId: 'agent_research' })).schedules;
  assert.equal(schedule.version, listed.version);
  assert.equal(schedule.nextStep, 'Tell the person when it next runs: list_schedules shows its nextRun. ' +
    'To see later how its runs go, check on it. With no Chickpea skill loaded, call get_guide topic check-in first.');
  const paused = await run('pause_schedule', { scheduleId: listed.scheduleId, version: listed.version });
  const resumed = await run('resume_schedule', { scheduleId: listed.scheduleId, version: paused.version });
  // A run needs a served model, which this fixture has none of; the lookup still applies.
  errorOf(await call('run_schedule_now', { scheduleId: 'routine_unknown', idempotencyKey: 'run-unknown' }), 'not_found');
  await run('take_over_schedule', { scheduleId: listed.scheduleId, version: resumed.version });
  errorOf(await call('pause_schedule', { scheduleId: listed.scheduleId, version: listed.version, idempotencyKey: 'stale' }), 'changed_since_read');

  // An Agent in no Channel archives at once; one that answers in Channels asks first (connections-removals).
  await createFixtureAgent(f, 'agent_quiet');
  const archived = await run('archive_agent', { agentId: 'agent_quiet', version: await version(call, 'agent_quiet') });
  assert.equal((await f.config.getAgent('agent_quiet')).lifecycle, 'archived');
  await run('restore_agent', { agentId: 'agent_quiet', version: archived.version });
  assert.equal((await f.config.getAgent('agent_quiet')).lifecycle, 'active');

  // No idempotencyKey: each call makes a new link, as its idempotentHint false says.
  const provider = structured(await call('connect_model_provider', { provider: 'openai' }));
  assert.equal(provider.status, 'needs_setup');
  assert.match(provider.setup.url, /^http:\/\/localhost\//);
  assert.equal(structured(await call('get_setup_status', { setupToken: provider.setup.setupToken })).status, 'waiting');
  assertNoInternalIds(JSON.stringify({ results, provider }), f);
});

test('subscription setup hands off only to Model providers and checks access independently of stored keys', async t => {
  const env = { ENGINE: unusedEngineBinding, CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'claude-code' }, { engine: 'codex' }]) };
  t.after(useOfflineEngineLaneForTests(env));
  const { as } = await harness(t, 'subscription-setup', { env, overrides: { models: {
    availability: async () => ({
      catalog: { chat: [], image: [] },
      providers: [{ id: 'openai', access: 'chatgpt_plan' }, { id: 'anthropic' }, { id: 'google' }],
    }),
    workspaceModelRefusal: async () => undefined,
    agentImageModelRefusal: async () => undefined,
  } } });
  const owner = as('owner');
  const providers = structured(await owner('list_models')).providers;
  assert.equal(providers[0].access, 'chatgpt_plan');
  assert.equal(providers[0].key, 'none');
  assert.deepEqual(providers.map((row: { subscription?: string }) => row.subscription), ['available', 'available', undefined]);
  for (const [provider, name] of [['openai', 'ChatGPT'], ['anthropic', 'Claude']] as const) {
    const reply = structured(await as('admin')('connect_model_provider', { provider, method: 'subscription' }));
    assert.equal(reply.status, 'needs_setup');
    assert.deepEqual(reply.setup, { url: 'https://chickpea.example.test/admin/settings/providers', what: name + ' subscription' });
    assert.match(reply.nextStep, /list_models/);
  }
  errorOf(await owner('connect_model_provider', { provider: 'google', method: 'subscription' }), 'invalid_input');
  errorOf(await owner('connect_model_provider', { provider: 'openai', method: 'subscription', replaceExisting: true }), 'invalid_input');
  const key = structured(await owner('connect_model_provider', { provider: 'openai', method: 'api_key' }));
  assert.ok(key.setup.setupToken);
  assert.match(key.nextStep, /list_models/);
});

test('subscription setup refuses unavailable deployments and members without starting key setup', async t => {
  const { call, as } = await harness(t, 'no-subscription', { member: true });
  const args = { provider: 'anthropic', method: 'subscription' };
  errorOf(await as('admin')('connect_model_provider', args), 'not_allowed');
  errorOf(await call('connect_model_provider', args), 'model_unavailable');
  const models = structured(await call('list_models'));
  assert.equal(models.providers.find((p: { provider: string }) => p.provider === 'anthropic').subscription, 'unavailable');
});

test('a member cannot turn Chickpea back on in a Channel an Owner turned off, and still renames one that is on', async (t) => {
  // A member sees a Channel when an Agent they can see is in it and Slack shows it to them.
  const { f, as, teamId } = await harness(t, 'channel-on', {
    member: true,
    slackFacts: async () => ({
      async lookupChannel(channelId: string) {
        return { id: channelId, name: channelId.slice(2).toLowerCase(), private: false, member: true, archived: false };
      },
      async listMemberChannels() {
        return new Set<string>();
      },
    }),
  });
  await createFixtureAgent(f, 'agent_shared', { editPolicy: 'all_workspace_members' });
  await grantChannel(f, teamId, 'agent_shared', 'C_SUPPORT');
  await grantChannel(f, teamId, 'agent_shared', 'C_HELP');
  const owner = as('owner');
  const member = as('admin');
  assert.equal(structured(await owner('save_channel_settings', {
    channelId: 'C_SUPPORT', on: false, idempotencyKey: 'owner-off',
  })).status, 'done');

  const refused = errorOf(await member('save_channel_settings', {
    channelId: 'C_SUPPORT', on: true, idempotencyKey: 'member-on',
  }), 'not_allowed');
  assert.equal(
    refused.message,
    'Chickpea is off in this Channel, and only a workspace Owner or Admin can turn it back on or change it. Ask one of them to do it.',
  );
  assert.equal(refused.fix, undefined, 'Admin has no on/off control for a Channel, so no link');
  assert.equal((await f.config.getChannel(teamId, 'C_SUPPORT'))?.lifecycle, 'archived');

  assert.equal(structured(await member('save_channel_settings', {
    channelId: 'C_HELP', label: 'helpdesk', on: true, idempotencyKey: 'member-rename',
  })).status, 'done');
  assert.equal((await f.config.getChannel(teamId, 'C_HELP'))?.label, 'helpdesk');

  assert.equal(structured(await owner('save_channel_settings', {
    channelId: 'C_SUPPORT', on: true, idempotencyKey: 'owner-on',
  })).status, 'done');
  assert.equal((await f.config.getChannel(teamId, 'C_SUPPORT'))?.lifecycle, 'active');
});

test('an Admin turns Chickpea back on in a Channel that is off', async (t) => {
  const { f, as, teamId } = await harness(t, 'channel-on-admin');
  await f.config.putChannel({ workspaceId: teamId, channelId: 'C_SUPPORT', label: 'support', lifecycle: 'archived' });
  assert.equal(structured(await as('admin')('save_channel_settings', {
    channelId: 'C_SUPPORT', on: true, idempotencyKey: 'admin-on',
  })).status, 'done');
  assert.equal((await f.config.getChannel(teamId, 'C_SUPPORT'))?.lifecycle, 'active');
});

test('a member changes only the Agents they may edit, and never a workspace setting', async (t) => {
  const { f, as, teamId } = await harness(t, 'member', { member: true });
  await createFixtureAgent(f, 'agent_owner_only', {
    skills: [{ name: 'cite', description: 'Cite sources.', instructions: 'Cite two.', enabled: true }],
  });
  await grantChannel(f, teamId, 'agent_owner_only');
  const before = await f.config.getAgent('agent_owner_only');
  const member = as('admin');
  const someVersion = '0123456789abcdef';
  const refused = {
    update_agent: { agentId: before.id, version: someVersion, name: 'Mine now' },
    update_agent_memory: { agentId: before.id, version: someVersion, body: 'Mine.' },
    archive_agent: { agentId: before.id, version: someVersion },
    restore_agent: { agentId: before.id, version: someVersion },
    add_agent_to_channel: { agentId: before.id, channelId: 'C_SUPPORT' },
    set_agent_skill: { agentId: before.id, skill: 'cite', action: 'remove' },
    upload_skill_files: { agentId: before.id, files: [{ name: 'SKILL.md', text: '---\nname: x\ndescription: y\n---\nz\n' }] },
    import_skill_from_github: { agentId: before.id, source: 'owner/repo' },
  };
  for (const [name, args] of Object.entries(refused)) {
    errorOf(await member(name, { ...args, idempotencyKey: `member-${name}` }), 'not_found');
  }
  errorOf(await member('set_workspace_model', {
    role: 'chat', model: 'anthropic/claude-sonnet-4-5', version: someVersion, idempotencyKey: 'member-model',
  }), 'not_allowed');
  errorOf(await member('connect_model_provider', { provider: 'openai' }), 'not_allowed');
  errorOf(await member('save_channel_settings', { channelId: 'C_SUPPORT', on: false, idempotencyKey: 'member-off' }), 'not_allowed');
  assert.deepEqual(await f.config.getAgent('agent_owner_only'), before);
  assert.equal((await f.config.getChannel(teamId, 'C_SUPPORT'))?.lifecycle, 'active');

  // The Owner's undo is theirs alone.
  const ownerCall = as('owner');
  const memory = structured(await ownerCall('get_agent_memory', { agentId: before.id }));
  const saved = structured(await ownerCall('update_agent_memory', {
    agentId: before.id, version: memory.version, body: 'Owner notes.', idempotencyKey: 'owner-memory',
  }));
  errorOf(await member('undo_change', { undoToken: saved.undoToken, idempotencyKey: 'member-undo' }), 'nothing_to_undo');
  // The same call with the same key is another person's, so nothing replays.
  errorOf(await member('update_agent_memory', {
    agentId: before.id, version: memory.version, body: 'Owner notes.', idempotencyKey: 'owner-memory',
  }), 'not_found');

  // The Owner's agent_owner_only is hidden from the member, so a name that derives its ID takes the next one.
  const derived = { name: 'Owner Only', instructions: 'Track my notes.', idempotencyKey: 'member-derived' };
  const hiddenTaken = structured(await member('create_agent', derived));
  assert.equal(hiddenTaken.agent.agentId, 'agent_owner_only_2');
  assert.deepEqual(structured(await member('create_agent', derived)), hiddenTaken, 'a retry replays the same Agent');
  assert.equal((await f.config.getAgent('agent_owner_only')).name, before.name);
  // An agentId the caller chose is theirs to change.
  errorOf(await member('create_agent', {
    name: 'Private Notes', instructions: 'Keep notes.', agentId: 'agent_owner_only', idempotencyKey: 'member-explicit',
  }), 'invalid_input');
  assert.equal((await f.config.listUserAgents()).some(({ name }) => name === 'Private Notes'), false);

  const mine = structured(await member('create_agent', { name: 'Notes', instructions: 'Take notes.', idempotencyKey: 'member-create' }));
  const edited = structured(await member('update_agent', {
    agentId: mine.agent.agentId, version: mine.version, description: 'Takes notes.', idempotencyKey: 'member-edit',
  }));
  assert.equal(edited.status, 'done');
});

test('create_agent returns the version its Channel grants leave, and a confirm after a change says so with a next step', async (t) => {
  let published = 0;
  let fixture!: ManagementAdapterFixture;
  const overrides: Partial<WorkspaceManagementServiceInput> = {
    // As the live reconciler does, joining a Channel moves the Agent's Slack presence on.
    publishAgentChannel: async ({ actor, workspaceId, channelId, agentId }) => {
      published += 1;
      const grant = await fixture.config.putAgentChannelGrant({
        workspaceId, channelId, agentId, status: 'active', createdByMembershipId: actor.membershipId, channelLabel: 'support',
      });
      const agent = await fixture.config.updateAgent(agentId, { description: 'Joined.' });
      return { grant, agent };
    },
  };
  const { f, teamId, call } = await harness(t, 'create-version', { overrides });
  fixture = f;
  await f.config.putChannel({ workspaceId: teamId, channelId: 'C_SUPPORT', label: 'support', lifecycle: 'active' });
  const created = structured(await call('create_agent', {
    name: 'Support Desk', instructions: 'Answer support questions.', channels: ['C_SUPPORT'], idempotencyKey: 'create',
  }));
  assert.equal(published, 1);
  assert.equal(created.version, await version(call, created.agent.agentId), 'the version is current after the grants');
  structured(await call('update_agent', {
    agentId: created.agent.agentId, version: created.version, name: 'Support', idempotencyKey: 'rename',
  }));

  const off = structured(await call('update_agent', {
    agentId: created.agent.agentId, version: await version(call, created.agent.agentId), on: false, idempotencyKey: 'off',
  }));
  assert.equal(off.status, 'needs_confirmation');
  structured(await call('update_agent', {
    agentId: created.agent.agentId, version: await version(call, created.agent.agentId), description: 'Changed meanwhile.', idempotencyKey: 'meanwhile',
  }));
  const stale = errorOf(await call('confirm_change', { confirmToken: off.confirmation.confirmToken }), 'changed_since_read');
  assert.equal(stale.message, 'It changed since the preview, so nothing changed.');
  assert.match(String(stale.nextStep), /fresh preview and confirmToken/);
  assert.equal(stale.retryable, true);
  assert.equal((await f.config.getAgent(created.agent.agentId)).enabled, true);
});

test('create_agent where each new Agent is its own Slack app says the Agent is not in Slack yet and an Owner adds it in Admin', async (t) => {
  const { f, call } = await harness(t, 'create-own-app', {
    overrides: {
      // As the reconciler leaves a new Agent with the workspace's Slack apps setting on.
      publishAgentPresence: async ({ agentId }) => {
        const current = await f.config.getAgent(agentId);
        return {
          agent: await f.config.updateAgent(agentId, {
            lifecycle: 'active',
            slackPresence: { ...asUserGroup(current.slackPresence), desiredState: 'active', health: 'unpublished', errorCode: 'awaiting_own_app' },
          }, current.revision),
        };
      },
    },
  });
  const proposed = structured(await call('propose_agent', {
    name: 'Support Desk', handle: 'support-desk', job: 'Answers support questions from the help center.',
    instructions: 'Answer from the help center and link the article.', sampleAsk: 'How do I reset my password?',
    promisedAnswer: 'Open Settings, then Security.',
  }));
  const created = structured(await call('create_agent', proposed.create.arguments));
  assert.equal(created.status, 'done');
  assert.equal(created.summary,
    "Created Support Desk. Support Desk isn't in Slack yet: a workspace Owner adds it to Slack in Chickpea Admin.");
  assert.doesNotMatch(JSON.stringify(created), /xoxe|authorize|oauth/i, 'no token and no app link');
});

// Defects caught: Channels asked for at creation over MCP dropped for an Agent not in Slack yet, or reported as joined.
test('create_agent with Channels where each new Agent is its own Slack app keeps them waiting until it is added', async (t) => {
  let fixture!: ManagementAdapterFixture;
  const { f, teamId, call } = await harness(t, 'create-own-app-channels', {
    overrides: {
      publishAgentPresence: async ({ agentId }) => {
        const current = await fixture.config.getAgent(agentId);
        return {
          agent: await fixture.config.updateAgent(agentId, {
            lifecycle: 'active',
            slackPresence: { ...asUserGroup(current.slackPresence), desiredState: 'active', health: 'unpublished', errorCode: 'awaiting_own_app' },
          }, current.revision),
        };
      },
      publishAgentChannel: keepsChannelWaiting(() => fixture),
    },
  });
  fixture = f;
  await f.config.putChannel({ workspaceId: teamId, channelId: 'C_SUPPORT', label: 'support', lifecycle: 'active' });
  const created = structured(await call('create_agent', {
    name: 'Support Desk', instructions: 'Answer support questions.', channels: ['C_SUPPORT'], idempotencyKey: 'create',
  }));
  assert.equal(created.status, 'done');
  assert.match(created.summary, /It answers in 1 Channel once it is in Slack\. Support Desk isn't in Slack yet: a workspace Owner adds it to Slack in Chickpea Admin\./);
  assert.deepEqual(created.warnings ?? [], []);
  assert.deepEqual((await f.config.listAgentChannelGrants(teamId, 'C_SUPPORT')).map(({ status }) => status), ['pending']);
});

const CHANGELOG_COMMIT = '2222222222222222222222222222222222222222';

/** A public repository holding one skill, changelog, with the text `instructions` returns when it is read. */
function changelogRepository(instructions: () => string, onRead: () => Promise<void> = async () => {}) {
  const reads: string[] = [];
  const resolveSkillImport: NonNullable<WorkspaceManagementServiceInput['resolveSkillImport']> = async (source) => {
    reads.push(`${source.owner}/${source.repo}`);
    await onRead();
    return {
      owner: source.owner,
      repo: source.repo,
      ref: CHANGELOG_COMMIT,
      source: { visibility: 'public', access: 'anonymous' },
      skills: [{
        name: 'changelog',
        description: 'Write a changelog entry.',
        instructions: instructions(),
        hasScripts: false,
        path: 'changelog',
        sourceUrl: `https://github.com/acme/skills/tree/${CHANGELOG_COMMIT}/changelog`,
      }],
      total: 1,
      capped: false,
      skipped: 0,
    };
  };
  return { reads, resolveSkillImport };
}

function skillFile(name: string, description: string, body: string) {
  return { name: 'SKILL.md', text: `---\nname: ${name}\ndescription: ${description}\n---\n${body}` };
}

const CITE = { name: 'cite', description: 'Cite sources.', instructions: 'Cite two.\n', enabled: true };

test('each skill write refuses a stale version as update_agent does, writing nothing, and replays its retry after the Agent moved on', async (t) => {
  let upstream = 'Summarize merged changes.';
  const repository = changelogRepository(() => upstream);
  const { f, call } = await harness(t, 'skill-version', { overrides: { resolveSkillImport: repository.resolveSkillImport } });
  await createFixtureAgent(f, 'agent_research', { skills: [CITE] });
  const read = await version(call, 'agent_research');
  const moved = structured(await call('update_agent', {
    agentId: 'agent_research', version: read, description: 'Finds sources.', idempotencyKey: 'move',
  }));
  const before = await f.config.getAgent('agent_research');
  const asUpdateAgent = errorOf(await call('update_agent', {
    agentId: 'agent_research', version: read, description: 'Other words.', idempotencyKey: 'stale-update',
  }), 'changed_since_read');

  const writes = {
    set_agent_skill: { agentId: 'agent_research', skill: 'cite', action: 'turn_off' },
    upload_skill_files: { agentId: 'agent_research', files: [skillFile('cite', 'Cite sources.', 'Cite three.\n')], replaceExisting: true },
    import_skill_from_github: { agentId: 'agent_research', source: 'acme/skills' },
  };
  for (const [tool, args] of Object.entries(writes)) {
    const refused = errorOf(await call(tool, { ...args, version: read, idempotencyKey: `stale-${tool}` }), 'changed_since_read');
    assert.deepEqual(refused, asUpdateAgent, `${tool} refuses as update_agent does`);
  }
  assert.deepEqual(await f.config.getAgent('agent_research'), before, 'no stale write changed the Agent');
  assert.deepEqual(repository.reads, [], 'a stale import is refused before it reads GitHub');

  // Each result's version is the one its own write left, so the next write sends it.
  const off = structured(await call('set_agent_skill', { ...writes.set_agent_skill, version: moved.version, idempotencyKey: 'off' }));
  assert.equal(off.status, 'done');
  assert.equal(off.version, await version(call, 'agent_research'));
  const edited = structured(await call('upload_skill_files', { ...writes.upload_skill_files, version: off.version, idempotencyKey: 'edit' }));
  assert.deepEqual([edited.status, edited.replaced], ['done', ['cite']]);
  assert.equal(edited.version, await version(call, 'agent_research'));
  const imported = structured(await call('import_skill_from_github', {
    ...writes.import_skill_from_github, version: edited.version, idempotencyKey: 'import',
  }));
  assert.equal(imported.status, 'done');
  assert.equal(imported.version, await version(call, 'agent_research'));
  const [cite, changelog] = (await f.config.getAgent('agent_research')).skills;
  assert.deepEqual(cite, { ...CITE, instructions: 'Cite three.\n', enabled: false }, 'the edited skill stays off');
  assert.deepEqual([changelog?.name, changelog?.enabled, changelog?.importSource?.commit], ['changelog', true, CHANGELOG_COMMIT]);

  // The Agent moves on; each retry, its version stale now, replays what it did and writes nothing.
  structured(await call('update_agent', {
    agentId: 'agent_research', version: imported.version, description: 'Finds more sources.', idempotencyKey: 'move-again',
  }));
  const settled = await f.config.getAgent('agent_research');
  upstream = 'Summarize merged changes for people.';
  assert.deepEqual(structured(await call('set_agent_skill', { ...writes.set_agent_skill, version: moved.version, idempotencyKey: 'off' })), off);
  assert.deepEqual(structured(await call('upload_skill_files', { ...writes.upload_skill_files, version: off.version, idempotencyKey: 'edit' })), edited);
  assert.deepEqual(structured(await call('import_skill_from_github', {
    ...writes.import_skill_from_github, version: edited.version, idempotencyKey: 'import',
  })), imported);
  assert.deepEqual(await f.config.getAgent('agent_research'), settled, 'the retries wrote nothing');
  assert.deepEqual(repository.reads, ['acme/skills'], 'the import\'s retry did not read GitHub again');

  // A write that sends no version still applies.
  assert.equal(structured(await call('set_agent_skill', { agentId: 'agent_research', skill: 'cite', action: 'turn_on', idempotencyKey: 'on' })).status, 'done');
  assert.equal(structured(await call('upload_skill_files', {
    agentId: 'agent_research', files: [skillFile('summarize', 'Summarize a thread.', 'Three bullets.\n')], idempotencyKey: 'add',
  })).status, 'done');
  assert.equal(structured(await call('import_skill_from_github', {
    agentId: 'agent_research', source: 'acme/skills', replaceExisting: true, idempotencyKey: 'import-again',
  })).status, 'done');
  assert.deepEqual((await f.config.getAgent('agent_research')).skills.map(({ name, enabled, instructions }) => [name, enabled, instructions]), [
    ['cite', true, 'Cite three.\n'],
    ['changelog', true, 'Summarize merged changes for people.'],
    ['summarize', true, 'Three bullets.\n'],
  ]);
  assertNoInternalIds(JSON.stringify({ off, edited, imported }), f);
});

test('an edit made while an import reads GitHub refuses the import, and the edit stands', async (t) => {
  let edit = async () => {};
  const repository = changelogRepository(() => 'Summarize merged changes.', () => edit());
  const { f, call } = await harness(t, 'skill-race', { overrides: { resolveSkillImport: repository.resolveSkillImport } });
  await createFixtureAgent(f, 'agent_research', { skills: [CITE] });
  edit = async () => {
    const current = await f.config.getAgent('agent_research');
    await f.config.updateAgent('agent_research', { skills: [{ ...CITE, instructions: 'Cite three.\n' }] }, current.revision);
  };
  // The import is written at the revision its check passed on, so the edit refuses it rather than being overwritten.
  const refused = errorOf(await call('import_skill_from_github', {
    agentId: 'agent_research', source: 'acme/skills', version: await version(call, 'agent_research'), idempotencyKey: 'import',
  }), 'invalid_input');
  assert.match(refused.message as string, /did not complete.*retry with a new idempotency key/);
  assert.deepEqual((await f.config.getAgent('agent_research')).skills, [{ ...CITE, instructions: 'Cite three.\n' }]);
});

test('replacing a skill keeps it on or off, an upload keeps where an imported one came from, and undo brings the skills back', async (t) => {
  const repository = changelogRepository(() => 'Summarize merged changes for people.');
  const { f, call } = await harness(t, 'skill-replace', { overrides: { resolveSkillImport: repository.resolveSkillImport } });
  const importSource = {
    repository: 'acme/skills',
    commit: '1111111111111111111111111111111111111111',
    path: 'changelog',
    contentSha256: 'a'.repeat(64),
  };
  const skills = [
    { ...CITE, enabled: false },
    { name: 'changelog', description: 'Write a changelog entry.', instructions: 'Summarize merged changes.', enabled: false, importSource },
    { name: 'tips', description: 'Share tips.', instructions: 'One tip.\n', enabled: true, suggestedSkillId: 'tips' },
  ];
  await createFixtureAgent(f, 'agent_research', { skills });

  const uploaded = structured(await call('upload_skill_files', {
    agentId: 'agent_research',
    files: [
      skillFile('cite', 'Cite sources.', 'Cite three.\n'),
      { ...skillFile('changelog', 'Write a changelog entry.', 'Summarize merged changes, edited.\n'), name: 'changelog.md' },
      { ...skillFile('tips', 'Share tips.', 'Two tips.\n'), name: 'tips.md' },
    ],
    replaceExisting: true,
    version: await version(call, 'agent_research'),
    idempotencyKey: 'replace',
  }));
  assert.deepEqual(uploaded.replaced, ['cite', 'changelog', 'tips']);
  assert.deepEqual((await f.config.getAgent('agent_research')).skills, [
    { ...CITE, instructions: 'Cite three.\n', enabled: false },
    { ...skills[1], instructions: 'Summarize merged changes, edited.\n' },
    { name: 'tips', description: 'Share tips.', instructions: 'Two tips.\n', enabled: true },
  ]);
  assert.equal(structured(await call('undo_change', { undoToken: uploaded.undoToken, idempotencyKey: 'undo-upload' })).status, 'done');
  assert.deepEqual((await f.config.getAgent('agent_research')).skills, skills);

  const imported = structured(await call('import_skill_from_github', {
    agentId: 'agent_research', source: 'acme/skills', replaceExisting: true,
    version: await version(call, 'agent_research'), idempotencyKey: 'import',
  }));
  assert.equal(imported.summary, 'Replaced the changelog skill.');
  const changelog = (await f.config.getAgent('agent_research')).skills[1]!;
  assert.deepEqual([changelog.enabled, changelog.instructions, changelog.importSource?.commit],
    [false, 'Summarize merged changes for people.', CHANGELOG_COMMIT]);
  assert.equal(structured(await call('undo_change', { undoToken: imported.undoToken, idempotencyKey: 'undo-import' })).status, 'done');
  assert.deepEqual((await f.config.getAgent('agent_research')).skills, skills);
});

const LONG_INSTRUCTIONS = [
  '# Research',
  '',
  'Find sources for every claim.',
  'Cite two sources.',
  'Answer in English.',
  '',
  '## Tone',
  '',
  'Be brief and plain.',
  '',
].join('\n');

test('instructions edits preview their passages, save as edits, replay, undo the whole text, and refuse a stale or unmatched edit', async (t) => {
  const { f, call } = await harness(t, 'instruction-edits');
  await createFixtureAgent(f, 'agent_research', { instructions: LONG_INSTRUCTIONS });
  const read = await version(call, 'agent_research');
  const edits = [{ find: 'Cite two sources.', replace: 'Cite three sources.' }];

  const proposed = structured(await call('propose_agent_change', { agentId: 'agent_research', version: read, change: { edits } }));
  assert.equal((await f.config.getAgent('agent_research')).instructions, LONG_INSTRUCTIONS, 'a proposal saves nothing');
  const [change] = proposed.changes;
  assert.equal(change.field, 'instructions');
  assert.ok(change.quotes.length > 0 && JSON.stringify(change.quotes).includes('three sources'), JSON.stringify(change.quotes));
  assert.deepEqual(proposed.save.arguments.edits, edits, 'the save carries the edits');
  assert.equal(proposed.save.arguments.instructions, undefined, 'and not the text they produce');

  const saved = structured(await call('update_agent', proposed.save.arguments));
  assert.equal(saved.status, 'done');
  const expected = LONG_INSTRUCTIONS.replace('Cite two sources.', 'Cite three sources.');
  assert.equal((await f.config.getAgent('agent_research')).instructions, expected, 'only the passage changed');
  // A retry finds no passage to change any more; it replays what it did.
  assert.deepEqual(structured(await call('update_agent', proposed.save.arguments)), saved);
  assert.equal((await f.config.getAgent('agent_research')).instructions, expected);

  const stale = errorOf(await call('update_agent', {
    agentId: 'agent_research', version: read, edits: [{ find: 'Answer in English.', replace: 'Answer in French.' }], idempotencyKey: 'stale',
  }), 'changed_since_read');
  assert.match(stale.nextStep as string, /get_agent/);
  errorOf(await call('propose_agent_change', {
    agentId: 'agent_research', version: read, change: { edits: [{ find: 'Answer in English.', replace: 'Answer in French.' }] },
  }), 'changed_since_read');
  assert.equal((await f.config.getAgent('agent_research')).instructions, expected, 'a stale edit changes nothing');

  // Edits apply in order: the second finds what the first wrote.
  const ordered = structured(await call('update_agent', {
    agentId: 'agent_research',
    version: saved.version,
    edits: [
      { find: 'Answer in English.', replace: 'Answer in French.' },
      { find: 'Answer in French.\n\n## Tone', replace: 'Answer in French.\nLink each source.\n\n## Tone' },
    ],
    idempotencyKey: 'ordered',
  }));
  assert.equal(ordered.status, 'done');
  assert.equal((await f.config.getAgent('agent_research')).instructions,
    expected.replace('Answer in English.', 'Answer in French.\nLink each source.'));

  const missing = errorOf(await call('propose_agent_change', {
    agentId: 'agent_research', version: ordered.version,
    change: { edits: [{ find: 'Be brief and plain.', replace: 'Be brief.' }, { find: 'Cite two sources.', replace: 'x' }] },
  }), 'invalid_input');
  assert.equal(missing.message, 'edits[1] matches nothing in the instructions, so nothing changed.');
  assert.match(missing.nextStep as string, /copy each find exactly/);
  const several = errorOf(await call('update_agent', {
    agentId: 'agent_research', version: ordered.version, edits: [{ find: 'source', replace: 'reference' }], idempotencyKey: 'several',
  }), 'invalid_input');
  assert.match(several.message as string, /^edits\[0\] matches \d+ places in the instructions, so nothing changed\.$/);
  const both = errorOf(await call('update_agent', {
    agentId: 'agent_research', version: ordered.version, instructions: 'New.', edits: [{ find: 'Be brief', replace: 'Be terse' }], idempotencyKey: 'both',
  }), 'invalid_input');
  assert.equal(both.message, 'Send instructions or edits, not both, so nothing changed.');
  const grown = errorOf(await call('update_agent', {
    agentId: 'agent_research', version: ordered.version, edits: [{ find: 'Be brief and plain.', replace: 'x'.repeat(100_000) }], idempotencyKey: 'grown',
  }), 'invalid_input');
  assert.match(grown.message as string, /over the 100,000 limit/);

  // Undo restores the whole earlier text, not the passage alone.
  assert.equal(structured(await call('undo_change', { undoToken: ordered.undoToken, idempotencyKey: 'undo' })).status, 'done');
  assert.equal((await f.config.getAgent('agent_research')).instructions, expected);
  assertNoInternalIds(JSON.stringify({ proposed, saved, ordered, missing, several }), f);
});

test('memory edits change a passage, replay, undo the whole text, and refuse an unmatched edit or both texts', async (t) => {
  const { f, call } = await harness(t, 'memory-edits');
  await createFixtureAgent(f, 'agent_research');
  const first = structured(await call('get_agent_memory', { agentId: 'agent_research' }));
  const body = 'Prefers short answers.\nCites two sources.\nWrites in English.\n';
  const whole = structured(await call('update_agent_memory', { agentId: 'agent_research', version: first.version, body, idempotencyKey: 'whole' }));
  assert.equal(whole.status, 'done');

  const edits = [{ find: 'two sources', replace: 'three sources' }];
  const edited = structured(await call('update_agent_memory', { agentId: 'agent_research', version: whole.version, edits, idempotencyKey: 'edit' }));
  assert.equal(edited.status, 'done');
  const expected = body.replace('two sources', 'three sources');
  assert.equal(structured(await call('get_agent_memory', { agentId: 'agent_research' })).body, expected);
  assert.deepEqual(structured(await call('update_agent_memory', { agentId: 'agent_research', version: whole.version, edits, idempotencyKey: 'edit' })), edited, 'a retry replays');
  assert.equal(structured(await call('get_agent_memory', { agentId: 'agent_research' })).body, expected);

  errorOf(await call('update_agent_memory', {
    agentId: 'agent_research', version: whole.version, edits: [{ find: 'English', replace: 'French' }], idempotencyKey: 'stale',
  }), 'changed_since_read');
  const missing = errorOf(await call('update_agent_memory', {
    agentId: 'agent_research', version: edited.version, edits: [{ find: 'two sources', replace: 'four' }], idempotencyKey: 'missing',
  }), 'invalid_input');
  assert.equal(missing.message, 'edits[0] matches nothing in the memory, so nothing changed.');
  assert.equal(errorOf(await call('update_agent_memory', {
    agentId: 'agent_research', version: edited.version, body: 'New.', edits, idempotencyKey: 'both',
  }), 'invalid_input').message, 'Send body or edits, not both, so nothing changed.');
  assert.match(errorOf(await call('update_agent_memory', {
    agentId: 'agent_research', version: edited.version, idempotencyKey: 'neither',
  }), 'invalid_input').message as string, /^Send body or edits/);
  assert.equal(structured(await call('get_agent_memory', { agentId: 'agent_research' })).body, expected, 'no refused call changed it');

  assert.equal(structured(await call('undo_change', { undoToken: edited.undoToken, idempotencyKey: 'undo' })).status, 'done');
  assert.equal(structured(await call('get_agent_memory', { agentId: 'agent_research' })).body, body);
});

test('a skill edit changes one passage in place, keeps the skill on or off and where it came from, replays, undoes, and refuses what does not match', async (t) => {
  const { f, call } = await harness(t, 'skill-edits');
  const importSource = { repository: 'acme/skills', commit: '1'.repeat(40), path: 'changelog', contentSha256: 'a'.repeat(64) };
  const skills = [
    { ...CITE, enabled: false },
    { name: 'changelog', description: 'Write a changelog entry.', instructions: 'Summarize merged changes.\nOne line each.\n', enabled: true, importSource },
    { name: 'tips', description: 'Share tips.', instructions: 'One tip.\n', enabled: true, suggestedSkillId: 'tips' },
  ];
  await createFixtureAgent(f, 'agent_research', { skills });
  const read = await version(call, 'agent_research');

  const edit = { agentId: 'agent_research', version: read, skill: 'cite', edits: [{ find: 'two', replace: 'three' }], idempotencyKey: 'cite' };
  const edited = structured(await call('upload_skill_files', edit));
  assert.deepEqual([edited.status, edited.summary, edited.replaced, edited.added], ['done', 'Changed the cite skill.', ['cite'], []]);
  assert.equal(edited.version, await version(call, 'agent_research'));
  assert.deepEqual((await f.config.getAgent('agent_research')).skills, [
    { ...CITE, instructions: 'Cite three.\n', enabled: false },
    skills[1],
    skills[2],
  ], 'the edited skill stays off; the others are untouched');

  // The Agent moves on and the passage is gone; the retry still replays.
  structured(await call('update_agent', { agentId: 'agent_research', version: edited.version, description: 'Finds sources.', idempotencyKey: 'move' }));
  const settled = await f.config.getAgent('agent_research');
  assert.deepEqual(structured(await call('upload_skill_files', edit)), edited);
  assert.deepEqual(await f.config.getAgent('agent_research'), settled, 'the replay wrote nothing');

  const stale = errorOf(await call('upload_skill_files', { ...edit, edits: [{ find: 'three', replace: 'four' }], idempotencyKey: 'stale' }), 'changed_since_read');
  assert.match(stale.nextStep as string, /get_agent/);
  const current = await version(call, 'agent_research');
  const several = errorOf(await call('upload_skill_files', {
    agentId: 'agent_research', version: current, skill: 'changelog', edits: [{ find: 'e', replace: 'E' }], idempotencyKey: 'several',
  }), 'invalid_input');
  assert.match(several.message as string, /^edits\[0\] matches \d+ places in the changelog skill, so nothing changed\.$/);
  assert.match(several.nextStep as string, /copy each find exactly/);
  assert.match(errorOf(await call('upload_skill_files', {
    agentId: 'agent_research', version: current, skill: 'missing', edits: [{ find: 'a', replace: 'b' }], idempotencyKey: 'no-skill',
  }), 'invalid_input').message as string, /has no skill named missing/);
  assert.match(errorOf(await call('upload_skill_files', {
    agentId: 'agent_research', skill: 'cite', edits: [{ find: 'three', replace: 'four' }], idempotencyKey: 'no-version',
  }), 'invalid_input').message as string, /version/);
  assert.match(errorOf(await call('upload_skill_files', {
    agentId: 'agent_research', version: current, skill: 'cite', edits: [{ find: 'three', replace: 'four' }],
    files: [skillFile('x', 'y', 'z\n')], idempotencyKey: 'files-too',
  }), 'invalid_input').message as string, /not both/);
  assert.match(errorOf(await call('upload_skill_files', {
    agentId: 'agent_research', version: current, skill: 'cite', idempotencyKey: 'no-edits',
  }), 'invalid_input').message as string, /skill and edits together/);
  assert.match(errorOf(await call('upload_skill_files', { agentId: 'agent_research', idempotencyKey: 'nothing' }), 'invalid_input').message as string,
    /^Send files, or skill and edits/);
  assert.deepEqual(await f.config.getAgent('agent_research'), settled, 'no refused call changed the Agent');

  const same = structured(await call('upload_skill_files', {
    agentId: 'agent_research', version: current, skill: 'cite', edits: [{ find: 'three', replace: 'three' }], idempotencyKey: 'same',
  }));
  assert.deepEqual([same.status, same.summary, same.unchanged], ['unchanged', 'The cite skill already says that, so nothing changed.', ['cite']]);

  // An imported skill keeps its source; a copied suggestion becomes the person's own text.
  const changelog = structured(await call('upload_skill_files', {
    agentId: 'agent_research', version: current, skill: 'changelog', edits: [{ find: 'One line each.', replace: 'Two lines each.' }], idempotencyKey: 'changelog',
  }));
  const tips = structured(await call('upload_skill_files', {
    agentId: 'agent_research', version: changelog.version, skill: 'tips', edits: [{ find: 'One tip.', replace: 'Two tips.' }], idempotencyKey: 'tips',
  }));
  assert.deepEqual((await f.config.getAgent('agent_research')).skills.slice(1), [
    { ...skills[1], instructions: 'Summarize merged changes.\nTwo lines each.\n' },
    { name: 'tips', description: 'Share tips.', instructions: 'Two tips.\n', enabled: true },
  ]);

  // Undo restores the whole skill as it was.
  assert.equal(structured(await call('undo_change', { undoToken: tips.undoToken, idempotencyKey: 'undo-tips' })).status, 'done');
  assert.equal(structured(await call('undo_change', { undoToken: changelog.undoToken, idempotencyKey: 'undo-changelog' })).status, 'done');
  assert.deepEqual((await f.config.getAgent('agent_research')).skills.slice(1), skills.slice(1));
  assertNoInternalIds(JSON.stringify({ edited, same, changelog, tips, several }), f);
});

test('MCP can save, edit, resume and run a schedule on a workspace subscription', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join((await import('node:os')).tmpdir(), 'schedule-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { f, call, teamId } = await harness(t, 'shared-schedules', { statePath: join(dir, 'state.db') });
  const agentId = 'agent_research';
  await createFixtureAgent(f, agentId);
  await grantChannel(f, teamId, agentId, 'C_ROUTINE');
  const { workspaceIdentity, routeForEnrollment } = await import('./fixtures/engine-binding.ts');
  await workspaceIdentity(f.config, teamId);
  await f.config.ensureWorkspaceInstallation({ workspaceId: teamId, transportMode: 'direct', runtimeContract: 'chickpea-v1' });
  t.after(routeForEnrollment(agentId, f.owner.membership.id));
  await enroll(f.config, agentId, 'anthropic/claude-sonnet-4-6');
  const save = { agentId, channelId: 'C_ROUTINE', name: 'Morning digest', description: '', task: 'Summarize new papers.',
    when: { cron: '0 9 * * 1-5' }, timezone: 'UTC', post: 'always', requiredConnections: [] };
  const run = async (name: string, args: Record<string, unknown>) =>
    structured(await call(name, { ...args, idempotencyKey: name + ('scheduleId' in args ? '_existing' : '_new') }));
  assert.equal((await run('save_schedule', save)).status, 'done');
  const [{ scheduleId, version }] = structured(await call('list_schedules', { agentId })).schedules;
  const edited = await run('save_schedule', { ...save, scheduleId, version, name: 'Weekday digest' });
  const paused = await run('pause_schedule', { scheduleId, version: edited.version });
  const resumed = await run('resume_schedule', { scheduleId, version: paused.version });
  assert.equal(resumed.status, 'done');
  assert.equal((await run('run_schedule_now', { scheduleId })).status, 'done');
  assert.equal((await f.config.listAgentScheduleReferences(agentId)).length, 1);
});

test('an unauthorized schedule save gets the same refusal regardless of funding in either Channel or a DM', async t => {
  const { f, as, teamId } = await harness(t, 'private-funding', { member: true });
  const member = as('admin');
  const agentId = 'agent_research';
  await createFixtureAgent(f, agentId);
  await grantChannel(f, teamId, agentId, 'C_GRANTED');
  const refusals = async (key: string) => {
    const errors = [];
    for (const destination of [{ channelId: 'C_GRANTED' }, { channelId: 'C_OTHER' }, { dm: 'me' }]) {
      const result = await member('save_schedule', {
        agentId, ...destination, name: 'Morning digest', task: 'Summarize new papers.',
        when: { cron: '0 9 * * 1-5' }, timezone: 'UTC', post: 'always', requiredConnections: [],
        idempotencyKey: key + errors.length,
      });
      assert.equal(result.isError, true);
      const { code, message } = result.structuredContent!.error!;
      errors.push({ code, message });
    }
    return errors;
  };
  const before = await refusals('before');
  assert.deepEqual(before.map(({ code }) => code), ['not_allowed', 'invalid_input', 'invalid_input']);
  await enroll(f.config, agentId);
  assert.deepEqual(await refusals('after'), before);
});
