import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { NodeBetterAuthBackend } from '../src/auth/better-auth-node.ts';
import { BetterAuthDirectory, BetterAuthSessionAuthenticator } from '../src/auth/better-auth-principal.ts';
import { activateInstallerOwner } from '../src/auth/installer-owner.ts';
import { signInSlackMember } from '../src/auth/member-sign-in.ts';
import type { SlackOidcProof } from '../src/auth/slack-oidc.ts';
import { IdentityStateError } from '../src/identity/errors.ts';
import { SqliteIdentityStore } from '../src/identity/store.ts';

const NOW = 1_786_000_000_000;
const ORIGIN = 'https://hosted.example';
const SECRET = Buffer.from(Uint8Array.from({ length: 32 }, (_, index) => index + 1)).toString('base64url');
const OWNER: SlackOidcProof = { slackTeamId: 'TACME', slackUserId: 'UOWNER', displayName: 'Acme Owner' };
const MEMBER: SlackOidcProof = {
  slackTeamId: 'TACME', slackUserId: 'UMEMBER', displayName: 'Acme Member', contactEmail: 'member@acme.example',
};
const capability = (name: string) => `${name}-sign-in-capability-0123456789abcdef`;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function code(expected: string) {
  return (error: unknown) => error instanceof Error && 'code' in error && error.code === expected;
}

/** One hosted installation with its first Owner, on a shared Better Auth database. */
async function installation(organizationId: string, backend: NodeBetterAuthBackend, clock = { now: NOW }) {
  const identity = new SqliteIdentityStore(':memory:', {
    now: () => clock.now,
    installation: () => ({ organizationId, installationId: `inst_${organizationId}` }),
  });
  const environment = { backend, baseURL: ORIGIN, secret: SECRET };
  await activateInstallerOwner({
    identity, environment, proof: { ...OWNER, eligibility: 'install_grant' },
    installGrant: { slackTeamId: OWNER.slackTeamId, installerSlackUserId: OWNER.slackUserId },
    capability: capability(`install-${organizationId}`),
    request: new Request(`${ORIGIN}/start/install/callback`), now: () => clock.now,
  });
  const control = await identity.ensureAuthControl();
  const signIn = (proof: SlackOidcProof, name: string, overrides: Partial<Parameters<typeof signInSlackMember>[0]> = {}) =>
    signInSlackMember({
      identity, environment, proof, capability: capability(name),
      request: new Request(`${ORIGIN}/start/callback`), now: () => clock.now, ...overrides,
    });
  // The principal a session cookie resolves to in this installation, if any.
  const principal = async (response: Response) => {
    const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0]!;
    const directory = new BetterAuthDirectory({
      backend, access: identity, organizationId: control.betterAuthOrganizationId!, canonicalAdminOrigin: ORIGIN,
    });
    const authenticator = new BetterAuthSessionAuthenticator({
      backend, directory, organizationId: control.betterAuthOrganizationId!, baseURL: ORIGIN, secret: SECRET,
    });
    return (await authenticator.authenticate(new Request(`${ORIGIN}/admin`, { headers: { cookie } })))?.principal;
  };
  return { identity, environment, signIn, principal };
}

test('a returning Owner and a Slack-provisioned Member sign in to their installation; nobody else does', async () => {
  const backend = new NodeBetterAuthBackend(':memory:');
  const tenant = await installation('org_acme', backend);
  try {
    assert.equal((await tenant.principal(await tenant.signIn(OWNER, 'owner')))?.role, 'owner');

    // Someone who never talked to Chickpea has no membership: refused, nothing created.
    const accounts = () => backend.database.prepare('SELECT COUNT(*) AS count FROM account').get()?.count;
    const before = accounts();
    await assert.rejects(tenant.signIn(MEMBER, 'stranger'), code('user_mismatch'));
    assert.equal(accounts(), before, 'a refusal starts nothing in Better Auth');

    // Their first Slack interaction provisions a Member; their first sign-in binds a browser identity.
    await tenant.identity.provisionSlackMember({ slackTeamId: 'TACME', slackUserId: 'UMEMBER', displayName: 'Acme Member' });
    const first = await tenant.signIn(MEMBER, 'member-first');
    assert.equal((await tenant.principal(first))?.role, 'member');
    const resolution = (await tenant.identity.resolveSlackIdentity('TACME', 'UMEMBER'))!;
    assert.ok(resolution.binding.betterAuthUserId);
    assert.equal(resolution.user.contactEmail, 'member@acme.example');
    // Later sign-ins reuse the active login; no new operation.
    const logins = async () => (await tenant.identity.listAuthOperations('login')).length;
    assert.equal(await logins(), 1);
    assert.equal((await tenant.principal(await tenant.signIn(MEMBER, 'member-again')))?.role, 'member');
    assert.equal(await logins(), 1);

    // A suspended membership is refused like a missing one.
    const owner = (await tenant.identity.resolveSlackIdentity('TACME', 'UOWNER'))!;
    await tenant.identity.updateMembershipAuthority({
      membershipId: resolution.membership.id, status: 'suspended', actorMembershipId: owner.membership.id,
      authenticationSurface: 'better_auth', correlationId: 'suspend_member', reasonCode: 'test_suspension',
    });
    await assert.rejects(tenant.signIn(MEMBER, 'member-suspended'), code('user_mismatch'));

    // A proof the bot never checked is refused before the store is asked.
    await assert.rejects(tenant.signIn({ ...OWNER, eligibility: 'install_grant' }, 'owner-unchecked'), code('inactive_user'));
    // So is another Admin origin than the one the installation pinned.
    await assert.rejects(
      tenant.signIn(OWNER, 'owner-elsewhere', { environment: { ...tenant.environment, baseURL: 'https://elsewhere.example' } }),
      code('stale_revision'),
    );
    await assert.rejects(tenant.signIn(OWNER, 'short', { capability: 'too-short' }), /too short/);
    // Only a refused admission is a refusal; any other store failure is thrown as it is.
    const failing = new Proxy(tenant.identity, {
      get(target, property, receiver) {
        if (property !== 'admitSlackLogin') return Reflect.get(target, property, receiver);
        return async () => { throw new IdentityStateError('auth_operation_conflict', 'Concurrent sign-in.'); };
      },
    });
    await assert.rejects(tenant.signIn(OWNER, 'owner-conflict', { identity: failing }), code('auth_operation_conflict'));
  } finally {
    tenant.identity.close();
    backend.close();
  }
});

test('an interrupted first sign-in never locks the Member out, and its operation binds only while live', async () => {
  const clock = { now: NOW };
  const backend = new NodeBetterAuthBackend(':memory:');
  const tenant = await installation('org_resume', backend, clock);
  try {
    await tenant.identity.provisionSlackMember({ slackTeamId: 'TACME', slackUserId: 'UMEMBER', displayName: 'Acme Member' });
    // A sign-in admitted and then interrupted before its browser identity was bound.
    const interrupted = await tenant.identity.admitSlackLogin({
      capabilityHash: hash(capability('interrupted')), slackTeamId: 'TACME', slackUserId: 'UMEMBER', expiresAt: NOW + 60_000,
    });
    assert.equal(interrupted.status, 'reserved');
    const bind = (operationId: string, name: string, at?: number) => tenant.identity.bindSlackLoginBrowserIdentity({
      operationId, capabilityHash: hash(capability(name)), slackTeamId: 'TACME', slackUserId: 'UMEMBER',
      betterAuthUserId: 'ba_user', betterAuthOrganizationId: 'ba_org', betterAuthMembershipId: 'ba_member',
      ...(at === undefined ? {} : { at }),
    });
    // Another capability, another person, or an expired operation cannot bind it.
    await assert.rejects(bind(interrupted.id, 'someone-else'), code('auth_operation_conflict'));
    await assert.rejects(bind(interrupted.id, 'interrupted', NOW + 60_000), code('auth_operation_expired'));

    // The Member's next sign-in replaces it and succeeds.
    clock.now += 1_000;
    assert.equal((await tenant.principal(await tenant.signIn(MEMBER, 'next')))?.role, 'member');
    assert.equal((await tenant.identity.getAuthOperation(interrupted.id))?.status, 'expired');
    // The Owner's operation is not a login a host may bind.
    const ownerOperation = (await tenant.identity.getOwnerClaim())!.operationId;
    await assert.rejects(bind(ownerOperation, `install-org_resume`), code('auth_operation_conflict'));
  } finally {
    tenant.identity.close();
    backend.close();
  }
});

test('a Slack-provisioned Member an Owner promotes before their first sign-in signs in at the new role', async () => {
  const backend = new NodeBetterAuthBackend(':memory:');
  const tenant = await installation('org_promoted', backend);
  try {
    const owner = (await tenant.identity.resolveSlackIdentity('TACME', 'UOWNER'))!;
    for (const role of ['admin', 'owner'] as const) {
      const proof: SlackOidcProof = { slackTeamId: 'TACME', slackUserId: `UPROMOTED${role.toUpperCase()}`, displayName: role };
      const provisioned = await tenant.identity.provisionSlackMember({ ...proof });
      await tenant.identity.updateMembershipAuthority({
        membershipId: provisioned.resolution.membership.id, role, actorMembershipId: owner.membership.id,
        authenticationSurface: 'better_auth', correlationId: `promote_${role}`, reasonCode: 'owner_updated_member',
      });
      assert.equal((await tenant.principal(await tenant.signIn(proof, `${role}-first`)))?.role, role);
      assert.equal((await tenant.principal(await tenant.signIn(proof, `${role}-again`)))?.role, role);
      assert.equal(
        (await tenant.identity.listAuthOperations('login'))
          .filter((operation) => operation.expectedSlackUserId === proof.slackUserId).length,
        1,
        'a returning sign-in reuses the first one',
      );
    }
  } finally {
    tenant.identity.close();
    backend.close();
  }
});

test('a removed member an Owner restores signs in again through the browser identity they already had', async () => {
  const backend = new NodeBetterAuthBackend(':memory:');
  const tenant = await installation('org_restored', backend);
  try {
    const owner = (await tenant.identity.resolveSlackIdentity('TACME', 'UOWNER'))!;
    const accounts = () => backend.database.prepare('SELECT COUNT(*) AS count FROM account').get()?.count;
    for (const role of ['member', 'admin'] as const) {
      const proof: SlackOidcProof = { slackTeamId: 'TACME', slackUserId: `URESTORED${role.toUpperCase()}`, displayName: role };
      const { membership } = (await tenant.identity.provisionSlackMember({ ...proof })).resolution;
      const change = (input: { role?: typeof role; status?: 'removed' | 'active' }, id: string) =>
        tenant.identity.updateMembershipAuthority({
          membershipId: membership.id, ...input, actorMembershipId: owner.membership.id,
          authenticationSurface: 'better_auth', correlationId: id, reasonCode: 'owner_updated_member',
        });
      if (role !== 'member') await change({ role }, `promote_${role}`);
      await tenant.signIn(proof, `${role}-first`);
      const before = (await tenant.identity.resolveSlackIdentity('TACME', proof.slackUserId))!;
      const [first] = (await tenant.identity.listAuthOperations('login'))
        .filter((operation) => operation.expectedSlackUserId === proof.slackUserId);
      const accountsBefore = accounts();

      await change({ status: 'removed' }, `remove_${role}`);
      await assert.rejects(tenant.signIn(proof, `${role}-removed`), code('user_mismatch'));
      await change({ status: 'active' }, `restore_${role}`);
      assert.equal((await tenant.principal(await tenant.signIn(proof, `${role}-restored`)))?.role, role);

      const after = (await tenant.identity.resolveSlackIdentity('TACME', proof.slackUserId))!;
      assert.equal(after.binding.betterAuthUserId, before.binding.betterAuthUserId);
      assert.equal(after.binding.betterAuthMembershipId, before.binding.betterAuthMembershipId);
      assert.equal(accounts(), accountsBefore, 'the restored sign-in creates no Better Auth account');
      assert.equal((await tenant.identity.getAuthOperation(first!.id))?.status, 'tombstoned');
    }
  } finally {
    tenant.identity.close();
    backend.close();
  }
});

test('a sign-in never binds a browser identity other than the one the person already has', async () => {
  const backend = new NodeBetterAuthBackend(':memory:');
  const tenant = await installation('org_bound', backend);
  try {
    const owner = (await tenant.identity.resolveSlackIdentity('TACME', 'UOWNER'))!;
    const { membership } = (await tenant.identity.provisionSlackMember({ ...MEMBER })).resolution;
    await tenant.signIn(MEMBER, 'member-first');
    const bound = (await tenant.identity.resolveSlackIdentity('TACME', 'UMEMBER'))!.binding;
    for (const [status, id] of [['removed', 'remove'], ['active', 'restore']] as const) {
      await tenant.identity.updateMembershipAuthority({
        membershipId: membership.id, status, actorMembershipId: owner.membership.id,
        authenticationSurface: 'better_auth', correlationId: id, reasonCode: 'owner_updated_member',
      });
    }
    const betterAuthOrganizationId = (await tenant.identity.getAuthControl())!.betterAuthOrganizationId!;
    for (const [name, betterAuthUserId, betterAuthMembershipId] of [
      ['both', 'ba_other_user', 'ba_other_member'],
      ['user', 'ba_other_user', bound.betterAuthMembershipId!],
      ['membership', bound.betterAuthUserId!, 'ba_other_member'],
    ] as const) {
      const reserved = await tenant.identity.admitSlackLogin({
        capabilityHash: hash(capability(name)), slackTeamId: 'TACME', slackUserId: 'UMEMBER', expiresAt: NOW + 60_000,
      });
      await assert.rejects(tenant.identity.bindSlackLoginBrowserIdentity({
        operationId: reserved.id, capabilityHash: hash(capability(name)), slackTeamId: 'TACME', slackUserId: 'UMEMBER',
        betterAuthUserId, betterAuthOrganizationId, betterAuthMembershipId,
      }), code('external_identity_conflict'), `${name} differs`);
      assert.equal((await tenant.identity.getAuthOperation(reserved.id))?.status, 'reserved');
      assert.deepEqual((await tenant.identity.resolveSlackIdentity('TACME', 'UMEMBER'))!.binding, bound);
    }
  } finally {
    tenant.identity.close();
    backend.close();
  }
});

test('Slack deactivating the sole Owner refuses their sign-in, and the Owner an operator assigns signs in first time', async () => {
  const backend = new NodeBetterAuthBackend(':memory:');
  const tenant = await installation('org_owner_left', backend);
  try {
    await tenant.signIn(OWNER, 'owner');
    const owner = (await tenant.identity.resolveSlackIdentity('TACME', 'UOWNER'))!;
    await tenant.identity.updateMembershipAuthority({
      membershipId: owner.membership.id, status: 'suspended', authenticationSurface: 'slack_event',
      correlationId: 'slack_user_change', reasonCode: 'slack_user_deactivated',
    });
    await assert.rejects(tenant.signIn(OWNER, 'owner-deactivated'), code('user_mismatch'));

    const { membership } = (await tenant.identity.provisionSlackMember({ ...MEMBER })).resolution;
    await tenant.identity.updateMembershipAuthority({
      membershipId: membership.id, role: 'owner', authenticationSurface: 'host_operator',
      operatorEvidence: 'job:opjob_1:sha256:abc', reasonCode: 'owner_left_slack', correlationId: 'opjob_1',
      slackTeamId: 'TACME', slackUserId: 'UMEMBER',
    });
    assert.equal((await tenant.principal(await tenant.signIn(MEMBER, 'assigned-owner')))?.role, 'owner');
  } finally {
    tenant.identity.close();
    backend.close();
  }
});

test('a member removed or suspended between admission and binding is not bound', async () => {
  const backend = new NodeBetterAuthBackend(':memory:');
  const tenant = await installation('org_mid_flight', backend);
  try {
    const owner = (await tenant.identity.resolveSlackIdentity('TACME', 'UOWNER'))!;
    const betterAuthOrganizationId = (await tenant.identity.getAuthControl())!.betterAuthOrganizationId!;
    const cutOff = {
      removed: (membershipId: string) => tenant.identity.updateMembershipAuthority({
        membershipId, status: 'removed', actorMembershipId: owner.membership.id,
        authenticationSurface: 'better_auth', correlationId: 'remove_mid', reasonCode: 'owner_removed_member',
      }),
      // Status stays active; only the access overlay is suspended.
      overlay: (membershipId: string) => tenant.identity.setMembershipAccessOverlay({
        membershipId, organizationId: owner.membership.organizationId, accessStatus: 'suspended',
      }),
    };
    for (const [name, cut] of Object.entries(cutOff)) {
      const slackUserId = `UMID${name.toUpperCase()}`;
      const { membership } = (await tenant.identity.provisionSlackMember({
        slackTeamId: 'TACME', slackUserId, displayName: name,
      })).resolution;
      const reserved = await tenant.identity.admitSlackLogin({
        capabilityHash: hash(capability(name)), slackTeamId: 'TACME', slackUserId, expiresAt: NOW + 60_000,
      });
      await cut(membership.id);
      await assert.rejects(tenant.identity.bindSlackLoginBrowserIdentity({
        operationId: reserved.id, capabilityHash: hash(capability(name)), slackTeamId: 'TACME', slackUserId,
        betterAuthUserId: `ba_user_${name}`, betterAuthOrganizationId, betterAuthMembershipId: `ba_member_${name}`,
      }), code('external_identity_conflict'), name);
      assert.equal((await tenant.identity.resolveSlackIdentity('TACME', slackUserId))!.binding.betterAuthUserId, null);
    }
  } finally {
    tenant.identity.close();
    backend.close();
  }
});

test('a session from one installation never signs anyone in to another, even of the same workspace', async () => {
  const backend = new NodeBetterAuthBackend(':memory:');
  const acme = await installation('org_acme', backend);
  const beta = await installation('org_beta', backend);
  try {
    // The same Slack person in another installation's store has no membership there.
    await acme.identity.provisionSlackMember({ slackTeamId: 'TACME', slackUserId: 'UMEMBER', displayName: 'Acme Member' });
    const session = await acme.signIn(MEMBER, 'member');
    assert.equal((await acme.principal(session))?.role, 'member');
    assert.equal(await beta.principal(session), undefined);
    await assert.rejects(beta.signIn(MEMBER, 'member-beta'), code('user_mismatch'));
  } finally {
    acme.identity.close();
    beta.identity.close();
    backend.close();
  }
});
