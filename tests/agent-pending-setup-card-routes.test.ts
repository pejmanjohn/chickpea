/**
 * What the Agent page card needs from the setup routes beyond reading and
 * starting (docs/design/agent-recipes.md, "A start is a fenced activation"):
 * the creator cancels a start that stays unresolved, a start says why a
 * schedule went back to waiting, and the routes answer through Admin's real
 * router for a member who created the Agent and for nobody signed in.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Hono } from 'hono';

import { createAgentPendingSetupAdminApi } from '../src/admin/agent-pending-setup-api.ts';
import { createAdminRoutes } from '../src/admin/routes.ts';
import { provisionSlackInteractionMember } from '../src/auth/slack-admission.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { SqliteIdentityStore } from '../src/identity/store.ts';
import {
  AgentPendingSetupError,
  cancelAgentPendingSetupStartAsCreator,
  readAgentPendingSetupView,
  startAgentPendingSetup,
  type AgentPendingSetupDependencies,
} from '../src/management/agent-pending-setup.ts';
import { agentRoutineDeletion, SqliteRoutineStore } from '../src/routines/store.ts';
import {
  ADMIN, AGENT, BYSTANDER, CHANNEL, CREATOR, digestOf, recipeAgent, recipeKit, waitingSetup, type RecipeKit,
} from './helpers/agent-recipe-setup.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const creator = { membershipId: CREATOR };
const ORIGIN = 'https://chickpea.example.com';

/** Every routine of the workspace as `name:state`, with the ones a start staged, which have no name yet. */
function live(kit: RecipeKit): string[] {
  return kit.allRoutines()
    .filter((routine) => routine.deletedAt === null)
    .map((routine) => `${routine.name}:${routine.state}`)
    .sort();
}

async function readyKit(): Promise<RecipeKit> {
  const kit = recipeKit();
  await kit.create();
  await kit.join();
  await kit.connect();
  return kit;
}

/** A start that stopped after saving one schedule, and that Slack now cannot confirm: it stays unresolved. */
async function unresolvedStart(kit: RecipeKit, stopAfter = 'weekly'): Promise<void> {
  const stopping: AgentPendingSetupDependencies = {
    ...kit.dependencies,
    betweenSteps: (reached, key) => {
      if (reached === 'saved' && key === stopAfter) throw new Error('worker stopped');
    },
  };
  await assert.rejects(() => startAgentPendingSetup(stopping, AGENT, creator), /worker stopped/);
  kit.views.set(CHANNEL, 'unavailable');
  assert.equal((await readAgentPendingSetupView(kit.dependencies, AGENT, creator))?.starting, true);
}

// Cancel.

test('the creator cancels a start Slack cannot confirm: its waiting routine goes, and every schedule waits again', async () => {
  const kit = await readyKit();
  await unresolvedStart(kit);
  assert.deepEqual(live(kit), [':pending_authority']);

  const { pendingSetup } = await cancelAgentPendingSetupStartAsCreator(kit.dependencies, AGENT, creator);
  assert.equal(pendingSetup?.starting, false);
  assert.deepEqual(pendingSetup?.schedules.map(({ key }) => key), ['weekly', 'changes']);
  assert.deepEqual(live(kit), []);
  assert.deepEqual(kit.references(), []);

  // Nothing is left to cancel; a second press answers with the record as it is.
  assert.deepEqual((await cancelAgentPendingSetupStartAsCreator(kit.dependencies, AGENT, creator)).pendingSetup, pendingSetup);

  // Once Slack answers again, a start makes each schedule once.
  kit.views.delete(CHANNEL);
  assert.deepEqual((await startAgentPendingSetup(kit.dependencies, AGENT, creator)).started, ['weekly', 'changes']);
  assert.deepEqual(live(kit), ['Change watch:active', 'Weekly report:active']);
});

test('a schedule the start already made live stays live after a cancel', async () => {
  const kit = await readyKit();
  await unresolvedStart(kit, 'changes');
  assert.deepEqual(live(kit), [':pending_authority', 'Weekly report:active']);
  const { pendingSetup } = await cancelAgentPendingSetupStartAsCreator(kit.dependencies, AGENT, creator);
  assert.deepEqual(pendingSetup?.schedules.map(({ key }) => key), ['changes']);
  assert.deepEqual(live(kit), ['Weekly report:active']);
});

test('nobody but the creator cancels a start, through the route or the service', async () => {
  for (const membershipId of [ADMIN, BYSTANDER]) {
    const kit = await readyKit();
    await unresolvedStart(kit);
    await assert.rejects(
      () => cancelAgentPendingSetupStartAsCreator(kit.dependencies, AGENT, { membershipId }),
      (error: unknown) => error instanceof AgentPendingSetupError && error.code === 'forbidden',
    );
    assert.deepEqual(live(kit), [':pending_authority'], membershipId);
  }

  const kit = await readyKit();
  await unresolvedStart(kit);
  const signedIn = (membershipId: string): AuthPrincipal => ({
    userId: `user_of_${membershipId}`, membershipId, organizationId: 'org_recipe', role: 'owner',
    authenticatorKind: 'session', credentialId: 'credential_test', correlationId: 'correlation_test', machine: false,
  });
  const cancel = (principal: AuthPrincipal | undefined, headers: Record<string, string> = { origin: ORIGIN }) =>
    createAgentPendingSetupAdminApi({ principal: () => principal, dependencies: () => kit.dependencies })
      .request(`${ORIGIN}/agents/${AGENT}/pending-setup/cancel`, { method: 'POST', headers });
  for (const principal of [signedIn(ADMIN), signedIn(BYSTANDER), { ...signedIn(CREATOR), machine: true }, undefined]) {
    const response = await cancel(principal);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'forbidden' });
  }
  const crossSite = await cancel(signedIn(CREATOR), { origin: 'https://elsewhere.example' });
  assert.equal(crossSite.status, 403);
  assert.deepEqual(live(kit), [':pending_authority']);

  const cancelled = await cancel(signedIn(CREATOR));
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.headers.get('cache-control'), 'no-store');
  const body = await cancelled.json() as { pendingSetup: { starting: boolean } };
  assert.equal(body.pendingSetup.starting, false);
  assert.deepEqual(live(kit), []);
});

// Why a schedule waits again.

test('a schedule the store refuses goes back to waiting, and the start says why', async () => {
  const kit = recipeKit();
  const setup = waitingSetup();
  await kit.create({
    ...setup,
    schedules: setup.schedules.map((schedule) => schedule.key === 'weekly' ? { ...schedule, timezone: 'Mars/Olympus_Mons' } : schedule),
  });
  await kit.join();
  await kit.connect();
  const result = await startAgentPendingSetup(kit.dependencies, AGENT, creator);
  assert.deepEqual(result.started, ['changes']);
  assert.deepEqual(result.released, [{ key: 'weekly', reason: 'schedule_invalid' }]);
  assert.deepEqual(result.pendingSetup?.schedules.map(({ key }) => key), ['weekly']);
  assert.deepEqual(live(kit), ['Change watch:active']);

  // The route answers the same, and a start with nothing released says nothing about it.
  const app = createAgentPendingSetupAdminApi({
    principal: () => ({
      userId: 'user_recipe_creator', membershipId: CREATOR, organizationId: 'org_recipe', role: 'member',
      authenticatorKind: 'session', credentialId: 'credential_test', correlationId: 'correlation_test', machine: false,
    }),
    dependencies: () => kit.dependencies,
  });
  const again = await app.request(`${ORIGIN}/agents/${AGENT}/pending-setup/start`, { method: 'POST', headers: { origin: ORIGIN } });
  assert.equal(again.status, 200);
  const body = await again.json() as { started: string[]; released?: unknown };
  assert.deepEqual(body.started, []);
  assert.deepEqual(body.released, [{ key: 'weekly', reason: 'schedule_invalid' }]);

  const clean = await readyKit();
  assert.equal('released' in await startAgentPendingSetup(clean.dependencies, AGENT, creator), false);
});

test('an unresolved start finished by a later press reports only what still waits', async () => {
  const kit = await readyKit();
  await unresolvedStart(kit);
  // Its waiting routine was turned off under it: the next press releases it, then starts it again in its own start.
  const [staged] = kit.allRoutines();
  kit.routineLogic.control({
    routineId: staged!.id, expectedVersion: staged!.version, action: 'disable', actorId: 'user_recipe_bystander',
    actorClass: 'member', idempotencyKey: 'control:disable:under-start',
  }, 'system');
  kit.views.delete(CHANNEL);
  const result = await startAgentPendingSetup(kit.dependencies, AGENT, creator);
  assert.deepEqual([...result.started].sort(), ['changes', 'weekly']);
  assert.equal('released' in result, false);
  assert.equal(result.pendingSetup, null);
  assert.deepEqual(live(kit), ['Change watch:active', 'Weekly report:active']);
});

// Through Admin's own router.

async function adminRouter(principal: 'member_creator' | 'no_auth_service') {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-pending-setup-routes-'));
  const path = join(directory, 'state.db');
  const identity = new SqliteIdentityStore(path);
  const store = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const routines = new SqliteRoutineStore(path);
  const settings = new SqliteSettingsStore(path);
  const owner = await createSlackOwner(identity, { teamId: 'T_TEST', userId: 'U_OWNER', suffix: 'pending-setup-owner' });
  const member = await provisionSlackInteractionMember({
    identity,
    slackTeamId: 'T_TEST',
    botUserId: 'U_BOT',
    user: {
      id: 'U_MEMBER', teamId: 'T_TEST', displayName: 'Member', email: 'member@example.test', deleted: false, bot: false,
      appUser: false, restricted: false, ultraRestricted: false, stranger: false,
    },
  });
  const membership = member.resolution!.membership;
  assert.equal(membership.role, 'member');
  const created = await store.createAgentFromRecipe({
    workspaceId: 'T_TEST',
    membershipId: membership.id,
    requestId: 'request_admin_router',
    payloadDigest: digestOf('payload:admin_router'),
    expiresAt: Date.now() + 3_600_000,
    agent: recipeAgent({ creatorMembershipId: membership.id }),
    pendingSetup: waitingSetup({ channelId: 'C_SUPPORT' }),
  });
  assert.notEqual(created.outcome, 'expired');
  const app = new Hono();
  const TOKEN = 'pending-setup-token';
  app.route('/', createAdminRoutes({
    store, settings, routines,
    knownProviders: new Set(['local-stub']),
    ...(principal === 'member_creator'
      ? testAdminAuthority(TOKEN, undefined, identity, {
          userId: member.resolution!.user.id,
          membershipId: membership.id,
          organizationId: membership.organizationId,
          role: 'member',
          authenticatorKind: 'test_slack_session',
          credentialId: 'session_member',
          correlationId: 'request_member',
          machine: false,
        })
      : { identity }),
  }));
  return {
    app,
    owner,
    headers: (extra: Record<string, string> = {}) => testAdminHeaders(TOKEN, extra),
    close() {
      identity.close();
      store.close();
      routines.close();
      settings.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('through Admin\'s router, a member who created the Agent reads and changes its setup, and a request with no one signed in is refused', async () => {
  const signedIn = await adminRouter('member_creator');
  try {
    const read = await signedIn.app.request(`http://localhost/admin/api/agents/${AGENT}/pending-setup`, { headers: signedIn.headers() });
    assert.equal(read.status, 200, await read.clone().text());
    const { pendingSetup } = await read.json() as { pendingSetup: { schedules: Array<{ key: string }>; services: unknown[] } };
    assert.deepEqual(pendingSetup.schedules.map(({ key }) => key), ['weekly', 'changes']);

    const removed = await signedIn.app.request(`http://localhost/admin/api/agents/${AGENT}/pending-setup/change`, {
      method: 'POST',
      headers: signedIn.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ kind: 'remove_schedule', key: 'changes' }),
    });
    assert.equal(removed.status, 200, await removed.clone().text());
    const changed = await removed.json() as { pendingSetup: { schedules: Array<{ key: string }> } };
    assert.deepEqual(changed.pendingSetup.schedules.map(({ key }) => key), ['weekly']);

    // Without the session, the router refuses before any setup route runs.
    const anonymous = await signedIn.app.request(`http://localhost/admin/api/agents/${AGENT}/pending-setup`, {
      headers: { origin: 'http://localhost', 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(anonymous.status, 401);
    const anonymousCancel = await signedIn.app.request(`http://localhost/admin/api/agents/${AGENT}/pending-setup/cancel`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(anonymousCancel.status, 401);
  } finally {
    signedIn.close();
  }

  const unauthenticated = await adminRouter('no_auth_service');
  try {
    for (const [method, suffix] of [['GET', ''], ['POST', '/start'], ['POST', '/cancel']] as const) {
      const response = await unauthenticated.app.request(`http://localhost/admin/api/agents/${AGENT}/pending-setup${suffix}`, {
        method,
        headers: { origin: 'http://localhost', 'sec-fetch-site': 'same-origin' },
      });
      // Admin with no way to know who is signed in fails closed: no setup route runs.
      assert.equal(response.status, 503, `${method} ${suffix}`);
      assert.deepEqual(await response.json(), { error: 'authentication_unavailable' }, `${method} ${suffix}`);
    }
  } finally {
    unauthenticated.close();
  }
});
