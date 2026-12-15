import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import type { TurnPullRequestProgress } from '../src/config/state-rpc.ts';
import type { RepositoryGrant } from '../src/config/types.ts';
import {
  SandboxPolicyState,
  sandboxEgressGrantsForMode,
  type SandboxPolicyStorage,
} from '../src/sandbox/cloudflare-policy.ts';
import { decideSandboxEgress } from '../src/sandbox/egress-handler.ts';

class MemoryPolicyStorage implements SandboxPolicyStorage {
  private readonly values = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value);
  }
}

function grant(overrides: Partial<RepositoryGrant> = {}): RepositoryGrant {
  return {
    id: 'repo-alpha',
    installationId: 50_001,
    accountLogin: 'Acme',
    fullName: 'Acme/Alpha',
    enabled: true,
    ...overrides,
  };
}

const PULL_REQUEST: TurnPullRequestProgress = {
  number: 42,
  url: 'https://github.com/Acme/Alpha/pull/42',
  repository: 'Acme/Alpha',
  branch: 'chickpea/fix-42',
};

test('stored App policy preserves installation-wide grants for egress decisions', async () => {
  const state = new SandboxPolicyState(new MemoryPolicyStorage());
  await state.configureEgress(
    {
      mode: 'app',
      grants: [
        grant(),
        grant({
          id: 'all-acme',
          fullName: '',
          allRepos: true,
        }),
      ],
    },
    'turn-app-wide',
  );

  const policy = await state.getEgressPolicy();
  const appGrants = sandboxEgressGrantsForMode(policy, 'app');
  assert.ok(appGrants);
  assert.equal(appGrants.length, 2);
  assert.equal(
    decideSandboxEgress({
      url: 'https://api.github.com/repos/Acme/Beta/pulls',
      method: 'POST',
      grants: appGrants,
      allowedHosts: [],
    }).allowed,
    true,
  );
  assert.equal(
    decideSandboxEgress({
      url: 'https://api.github.com/repos/Other/Beta/pulls',
      method: 'POST',
      grants: appGrants,
      allowedHosts: [],
    }).allowed,
    false,
  );
});

test('stored egress policy denies a disconnected live credential mode', async () => {
  const state = new SandboxPolicyState(new MemoryPolicyStorage());
  await state.configureEgress(
    { mode: 'app', grants: [grant()] },
    'turn-app',
  );

  const policy = await state.getEgressPolicy();
  assert.equal(sandboxEgressGrantsForMode(policy, 'none'), undefined);
  assert.deepEqual(sandboxEgressGrantsForMode(policy, 'app'), [grant()]);
});

test('legacy stored non-App policy is rejected fail closed', async () => {
  const storage = new MemoryPolicyStorage();
  await storage.put('chickpea.sandbox.egress-policy.v2', {
    mode: 'pat',
    grants: [grant()],
  });
  const state = new SandboxPolicyState(storage);

  assert.deepEqual(await state.getEgressPolicy(), {
    mode: null,
    grants: [],
  });
});

test('a practice run\'s read-only policy round-trips, and binds to the live App connection only', async () => {
  const storage = new MemoryPolicyStorage();
  const state = new SandboxPolicyState(storage);
  await state.configureEgress({ mode: 'app_read', grants: [grant()] }, 'turn-practice');
  const policy = await state.getEgressPolicy();
  assert.equal(policy.mode, 'app_read');
  assert.deepEqual(sandboxEgressGrantsForMode(policy, 'app'), [grant()]);
  assert.equal(sandboxEgressGrantsForMode(policy, 'none'), undefined);
  assert.equal(sandboxEgressGrantsForMode({ ...policy, mode: null }, 'app'), undefined);

  // A release before read-only practice reads the stored policy as empty, so its egress denies everything.
  const stored = await storage.get<unknown>('chickpea.sandbox.egress-policy.v2');
  assert.equal(isSandboxEgressPolicyBeforeAppRead(stored), false);
  assert.equal(isSandboxEgressPolicyBeforeAppRead({ ...(stored as object), mode: 'app' }), true, 'the fixture reads an App policy');
});

/**
 * `isSandboxEgressPolicy` as every release before `app_read` shipped it
 * (src/sandbox/cloudflare-policy.ts at 70c1930f0), kept as a fixture:
 * getEgressPolicy returns an empty policy for whatever it refuses.
 */
function isSandboxEgressPolicyBeforeAppRead(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { mode?: unknown; grants?: unknown; packageRegistryHosts?: unknown };
  if (candidate.mode !== null && candidate.mode !== 'app') {
    return false;
  }
  return (
    Array.isArray(candidate.grants) &&
    candidate.grants.every(isRepositoryGrantBeforeAppRead) &&
    (candidate.packageRegistryHosts === undefined ||
      (Array.isArray(candidate.packageRegistryHosts) &&
        candidate.packageRegistryHosts.every((host) => typeof host === 'string')))
  );
}

function isRepositoryGrantBeforeAppRead(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<RepositoryGrant>;
  return (
    typeof candidate.id === 'string' &&
    (typeof candidate.installationId === 'number' ||
      candidate.installationId === null) &&
    typeof candidate.accountLogin === 'string' &&
    typeof candidate.fullName === 'string' &&
    (candidate.allRepos === undefined ||
      typeof candidate.allRepos === 'boolean') &&
    typeof candidate.enabled === 'boolean'
  );
}

test('pull request progress rejects a stale captured turn id', async () => {
  const state = new SandboxPolicyState(new MemoryPolicyStorage());
  await state.prepareTurn('turn-current');

  assert.equal(
    await state.recordPullRequestProgress(PULL_REQUEST, 'turn-stale'),
    false,
  );
  assert.deepEqual(await state.getTurnProgress(), {});
});

test('pull request progress records when the captured turn id still matches', async () => {
  const state = new SandboxPolicyState(new MemoryPolicyStorage());
  await state.prepareTurn('turn-current');

  assert.equal(
    await state.recordPullRequestProgress(PULL_REQUEST, 'turn-current'),
    true,
  );
  assert.deepEqual(await state.getTurnProgress(), {
    pullRequest: PULL_REQUEST,
  });
});

// The Worker-side egress handlers only ever see HTTP and HTTPS. The container
// base class defaults `enableInternet` to true, which leaves a raw socket path
// that never reaches `Sandbox.outbound` — a shell in the container could use it
// to reach any host directly. Cloudflare's own outbound-interception example
// pairs `enableInternet = false` with `interceptHttps = true`; assert both,
// because losing either one silently reopens the unmediated path.
test('the Cloudflare Sandbox class mediates outbound traffic and disables raw internet', () => {
  const source = readFileSync(new URL('../src/cloudflare.ts', import.meta.url), 'utf8');
  const classBody = source.slice(
    source.indexOf('export class Sandbox extends CloudflareSandbox'),
  );
  assert.match(classBody.slice(0, 2_000), /^\s*interceptHttps = true;/m);
  assert.match(classBody.slice(0, 2_000), /^\s*enableInternet = false;/m);
  assert.match(source, /Sandbox\.outbound = denySandboxOutbound;/);
});

test('preparing the same turn again keeps its egress policy; a new turn revokes it', async () => {
  const storage = new MemoryPolicyStorage();
  const writes: Array<{ key: string; value: unknown }> = [];
  const recording: SandboxPolicyStorage = {
    get: (key) => storage.get(key),
    async put(key, value) {
      writes.push({ key, value });
      await storage.put(key, value);
    },
  };
  const state = new SandboxPolicyState(recording);
  await state.configureEgress({ mode: 'app', grants: [grant()] }, 'turn-a');
  assert.ok(await state.recordPullRequestProgress(PULL_REQUEST, 'turn-a'));
  writes.length = 0;

  // A replayed activation of the running turn: a worker's push in between
  // must still see the turn's grants, so no revoking write happens at all.
  await state.prepareTurn('turn-a');
  assert.equal(writes.length, 0);
  assert.deepEqual(sandboxEgressGrantsForMode(await state.getEgressPolicy(), 'app'), [grant()]);
  assert.deepEqual(await state.getTurnProgress(), { pullRequest: PULL_REQUEST });

  // Reconfiguring the same turn replaces the policy in one write.
  await state.configureEgress(
    { mode: 'app', grants: [grant({ id: 'repo-beta', fullName: 'Acme/Beta' })] },
    'turn-a',
  );
  assert.deepEqual(writes.map((write) => write.key), ['chickpea.sandbox.egress-policy.v2']);
  assert.equal((await state.getEgressPolicy()).grants[0]?.fullName, 'Acme/Beta');

  // A different turn still revokes before anything else.
  writes.length = 0;
  await state.prepareTurn('turn-b');
  assert.deepEqual(writes[0], {
    key: 'chickpea.sandbox.egress-policy.v2',
    value: { grants: [], mode: null },
  });
  assert.equal(sandboxEgressGrantsForMode(await state.getEgressPolicy(), 'app'), undefined);
  assert.deepEqual(await state.getTurnProgress(), {});
  assert.equal(await state.getTurnId(), 'turn-b');
});
