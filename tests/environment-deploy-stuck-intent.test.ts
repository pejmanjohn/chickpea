// A deploy that stops before its registry intent CAS must stay recoverable
// after an earlier deploy left its prior state behind (U7a-1a, 2026-12-01).
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
// @ts-expect-error Executable environment modules intentionally have no declarations.
import { abortEnvironmentDeploymentIntent, claimEnvironment, readEnvironmentRegistry, releaseEnvironment } from '../scripts/lib/environment-registry.mjs';
// @ts-expect-error Executable environment modules intentionally have no declarations.
import { beginEnvironmentDeployment, completeEnvironmentDeployment, preflightEnvironmentMutation, reconcileEnvironmentDeployment, resumeEnvironmentDeployment, withEnvironmentReleaseFence, writeEnvironmentBaseline } from '../scripts/lib/environment-preflight.mjs';
import { NOW, git, fixture, baseline, localContract, authority, makeMutationLockStale } from './environment-preflight.fixture.ts';

type Fixture = ReturnType<typeof fixture>;
type Plan = Awaited<ReturnType<typeof preflightEnvironmentMutation>>;

function code(expected: string) {
  return (error: unknown) => (error as { code?: unknown })?.code === expected;
}

function evidence(f: Fixture, target: string) {
  return f.records.find((record) => record.target === target)!.evidenceRoot;
}

function registration(f: Fixture, target: string) {
  return readEnvironmentRegistry(f.options).targets[target];
}

function release(f: Fixture, target: string) {
  return withEnvironmentReleaseFence(target, f.options, (fence: { runId: string }) =>
    releaseEnvironment(target, { ...f.options, expectedTargetLockRunId: fence.runId }));
}

function commitSource(f: Fixture, text: string) {
  writeFileSync(join(f.worktree, 'source.txt'), `${text}\n`);
  git(f.worktree, 'add', 'source.txt');
  git(f.worktree, 'commit', '-m', text);
}

async function preflight(f: Fixture, target: string): Promise<Plan> {
  const servingVersion = registration(f, target).servingVersion;
  return preflightEnvironmentMutation(target, {
    ...f.options, baseline: baseline(target), localContract: localContract(),
    observeAuthority: async () => authority(target, { activeVersion: servingVersion }),
  });
}

async function complete(f: Fixture, target: string, plan: Plan, lease: unknown, version: string) {
  return completeEnvironmentDeployment(plan, {
    ...f.options, deployedVersion: version, mutationLease: lease,
    observeAuthority: async () => authority(target, {
      activeVersion: version, deploymentMetadata: plan.deploymentMetadata,
    }),
  });
}

/** A whole deploy under its own claim. Like every finished deploy, it leaves its prior state behind. */
async function deployUnderOwnClaim(f: Fixture, target: string, version: string) {
  claimEnvironment(target, f.options);
  const plan = await preflight(f, target);
  const lease = beginEnvironmentDeployment(plan, { ...f.options, localContract: plan.localContract });
  await complete(f, target, plan, lease, version);
  release(f, target);
}

/** Another process holds the registry lock at the intent CAS, as PROMO-5's did. */
function beginStoppedAtRegistryBusy(f: Fixture, plan: Plan) {
  const registryLock = join(f.root, 'registry.lock');
  assert.throws(() => beginEnvironmentDeployment(plan, {
    ...f.options,
    localContract: plan.localContract,
    lockTimeoutMs: 25,
    afterMutationLockAcquired: () => writeFileSync(registryLock, `${JSON.stringify({
      pid: process.pid,
      hostFingerprint: 'host-fixture',
      lockNonce: '11111111-1111-4111-8111-111111111111',
      createdAt: new Date(NOW).toISOString(),
    })}\n`, { mode: 0o600 }),
  }), code('REGISTRY_BUSY'));
  rmSync(registryLock);
  return readJson(join(evidence(f, plan.target), 'deploy-intent.json'));
}

function readJson(path: string) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function reconcile(f: Fixture, target: string, plan: Plan, activeVersion: string) {
  return reconcileEnvironmentDeployment(target, {
    ...f.options, localContract: plan.localContract,
    observeAuthority: async () => authority(target, {
      activeVersion, deploymentMetadata: plan.deploymentMetadata,
    }),
  });
}

function deployEventsAfter(f: Fixture, target: string, revision: number) {
  return readEnvironmentRegistry(f.options).audit
    .filter((event: { target: string; registryRevision: number; event: string }) =>
      event.target === target && event.registryRevision > revision && event.event.startsWith('target_deploy'))
    .map((event: { event: string }) => event.event);
}

test('a deploy stopped at REGISTRY_BUSY after an earlier deploy aborts and releases, for a new or the same source', async (context) => {
  for (const source of ['new', 'same'] as const) {
    const f = fixture();
    context.after(() => rmSync(f.parent, { recursive: true, force: true }));
    await deployUnderOwnClaim(f, 'amber', 'version-first');
    const priorStatePath = join(evidence(f, 'amber'), 'deploy-prior-state.json');
    const earlierPriorState = readFileSync(priorStatePath, 'utf8');
    if (source === 'new') commitSource(f, 'second source');
    claimEnvironment('amber', f.options);
    const plan = await preflight(f, 'amber');
    assert.equal(plan.claim.claimedRevision === registration(f, 'amber').sourceRevision, source === 'same');

    const intent = beginStoppedAtRegistryBusy(f, plan);
    assert.equal(readFileSync(priorStatePath, 'utf8'), earlierPriorState, source);
    assert.deepEqual(deployEventsAfter(f, 'amber', intent.registryRevision), [], source);
    makeMutationLockStale(evidence(f, 'amber'));
    assert.throws(() => release(f, 'amber'), code('UNRESOLVED_VERIFIER_INTENT'), source);

    const revisionBefore = readEnvironmentRegistry(f.options).revision;
    const aborted = await reconcile(f, 'amber', plan, 'version-first');
    assert.equal(aborted.aborted, true, source);
    assert.equal(aborted.registryRevision, revisionBefore, source);
    assert.equal(existsSync(join(evidence(f, 'amber'), 'deploy-intent.json')), false, source);
    assert.equal(existsSync(join(evidence(f, 'amber'), 'target.lock')), false, source);

    assert.equal(release(f, 'amber').released, true, source);
    const after = registration(f, 'amber');
    assert.equal(after.claim, null, source);
    assert.equal(after.servingVersion, 'version-first', source);
    assert.equal(after.reachable, true, source);
    assert.equal(after.identityMatches, true, source);
  }
});

test('an earlier deploy\'s prior state, or none, never aborts a deploy that reached its intent CAS', async (context) => {
  for (const priorState of ['earlier', 'missing'] as const) {
    for (const source of ['new', 'same'] as const) {
      const label = `${priorState}/${source}`;
      const f = fixture();
      context.after(() => rmSync(f.parent, { recursive: true, force: true }));
      await deployUnderOwnClaim(f, 'amber', 'version-first');
      const priorStatePath = join(evidence(f, 'amber'), 'deploy-prior-state.json');
      const earlierPriorState = readFileSync(priorStatePath, 'utf8');
      if (source === 'new') commitSource(f, 'second source');
      claimEnvironment('amber', f.options);
      const plan = await preflight(f, 'amber');
      beginEnvironmentDeployment(plan, { ...f.options, localContract: plan.localContract });
      const intent = readJson(join(evidence(f, 'amber'), 'deploy-intent.json'));
      assert.deepEqual(deployEventsAfter(f, 'amber', intent.registryRevision), ['target_deploy_intent'], label);
      makeMutationLockStale(evidence(f, 'amber'));
      if (priorState === 'earlier') writeFileSync(priorStatePath, earlierPriorState);
      else rmSync(priorStatePath);

      await assert.rejects(reconcile(f, 'amber', plan, 'version-first'), code('DEPLOY_ABORT_STATE_CHANGED'), label);
      assert.throws(() => abortEnvironmentDeploymentIntent('amber', intent, {
        ...f.options, expectedTargetLockRunId: intent.runId,
      }), code('DEPLOY_ABORT_STATE_CHANGED'), label);
      makeMutationLockStale(evidence(f, 'amber'));
      assert.equal(existsSync(join(evidence(f, 'amber'), 'deploy-intent.json')), true, label);
      assert.equal(registration(f, 'amber').reachable, false, label);
      assert.throws(() => release(f, 'amber'), code('UNRESOLVED_VERIFIER_INTENT'), label);
    }
  }
});

test('a deploy stopped after its provider upload completes from live readback instead of aborting', async (context) => {
  const f = fixture();
  context.after(() => rmSync(f.parent, { recursive: true, force: true }));
  await deployUnderOwnClaim(f, 'amber', 'version-first');
  const priorStatePath = join(evidence(f, 'amber'), 'deploy-prior-state.json');
  const earlierPriorState = readFileSync(priorStatePath, 'utf8');
  commitSource(f, 'second source');
  claimEnvironment('amber', f.options);
  const plan = await preflight(f, 'amber');
  beginEnvironmentDeployment(plan, { ...f.options, localContract: plan.localContract });
  const intent = readJson(join(evidence(f, 'amber'), 'deploy-intent.json'));
  // The upload went live, then the process died before recording it.
  makeMutationLockStale(evidence(f, 'amber'));
  writeFileSync(priorStatePath, earlierPriorState);
  assert.throws(() => abortEnvironmentDeploymentIntent('amber', intent, {
    ...f.options, expectedTargetLockRunId: intent.runId,
  }), code('DEPLOY_ABORT_STATE_CHANGED'));
  assert.throws(() => release(f, 'amber'), code('UNRESOLVED_VERIFIER_INTENT'));

  const receipt = await reconcile(f, 'amber', plan, 'version-second');
  assert.equal(receipt.aborted, undefined);
  assert.equal(receipt.activeVersion, 'version-second');
  const after = registration(f, 'amber');
  assert.equal(after.servingVersion, 'version-second');
  assert.equal(after.sourceRevision, plan.claim.claimedRevision);
  assert.equal(after.reachable, true);
});

test('a deploy stopped at REGISTRY_BUSY never aborts once the registration changed after its intent', async (context) => {
  const f = fixture();
  context.after(() => rmSync(f.parent, { recursive: true, force: true }));
  await deployUnderOwnClaim(f, 'amber', 'version-first');
  claimEnvironment('amber', f.options);
  // Two deploys planned from the same registry revision. The second finishes
  // first, so the registration changes under the first one's intent.
  const stalePlan = await preflight(f, 'amber');
  const winningPlan = await preflight(f, 'amber');
  const winningLease = beginEnvironmentDeployment(winningPlan, {
    ...f.options, localContract: winningPlan.localContract,
  });
  await complete(f, 'amber', winningPlan, winningLease, 'version-winner');
  const intent = beginStoppedAtRegistryBusy(f, stalePlan);
  assert.equal(intent.priorServingVersion, 'version-first');
  assert.equal(registration(f, 'amber').servingVersion, 'version-winner');
  makeMutationLockStale(evidence(f, 'amber'));

  assert.throws(() => abortEnvironmentDeploymentIntent('amber', intent, {
    ...f.options, expectedTargetLockRunId: intent.runId,
  }), code('DEPLOY_ABORT_STATE_CHANGED'));
  await assert.rejects(reconcile(f, 'amber', stalePlan, 'version-first'), code('DEPLOY_ABORT_STATE_CHANGED'));
  makeMutationLockStale(evidence(f, 'amber'));
  assert.equal(existsSync(join(evidence(f, 'amber'), 'deploy-intent.json')), true);
  assert.equal(registration(f, 'amber').servingVersion, 'version-winner');
  assert.throws(() => release(f, 'amber'), code('UNRESOLVED_VERIFIER_INTENT'));

  // Both plans carry the same deployment metadata, so live readback of the
  // winner resolves the stale intent as that recorded deploy, never as an abort.
  const resolved = await reconcile(f, 'amber', stalePlan, 'version-winner');
  assert.equal(resolved.aborted, undefined);
  assert.equal(resolved.activeVersion, 'version-winner');
  assert.equal(registration(f, 'amber').servingVersion, 'version-winner');
  assert.equal(release(f, 'amber').released, true);
});

test('replay of Cobalt 2026-12-01: a new-source deploy stopped at REGISTRY_BUSY behind an older claim\'s prior state', async (context) => {
  const f = fixture();
  context.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const cobalt = evidence(f, 'cobalt');
  writeEnvironmentBaseline(cobalt, baseline('cobalt'));
  // An earlier unit deploys Cobalt and releases it, leaving its prior state.
  await deployUnderOwnClaim(f, 'cobalt', 'version-earlier-unit');
  const priorStatePath = join(cobalt, 'deploy-prior-state.json');
  const earlierPriorState = readFileSync(priorStatePath, 'utf8');
  // Other lanes keep moving the registry before the next unit claims Cobalt.
  for (let round = 0; round < 3; round += 1) {
    claimEnvironment('amber', f.options);
    release(f, 'amber');
  }
  commitSource(f, 'next unit source');
  claimEnvironment('cobalt', f.options);
  const plan = await preflight(f, 'cobalt');
  const intent = beginStoppedAtRegistryBusy(f, plan);

  // The stale files' shapes: an older claim's prior state, this run's intent and lock.
  const stale = readJson(priorStatePath);
  assert.deepEqual(Object.keys(stale).sort(), [
    'claimNonce', 'identityMatches', 'intentDigest', 'lastAttestation', 'reachable',
    'registryRevision', 'schemaGeneration', 'schemaVersion', 'servingVersion',
    'sourceDirty', 'sourceRevision', 'stateDigest', 'target',
  ]);
  assert.equal(readFileSync(priorStatePath, 'utf8'), earlierPriorState);
  assert.notEqual(stale.claimNonce, intent.claimNonce);
  assert.notEqual(stale.intentDigest, intent.intentDigest);
  assert.ok(stale.registryRevision < intent.registryRevision);
  assert.notEqual(stale.sourceRevision, intent.claimedRevision);
  assert.notEqual(stale.servingVersion, intent.priorServingVersion);
  assert.equal(stale.schemaGeneration, intent.priorSchemaGeneration);
  assert.deepEqual(intent.providerContext, []);
  const lock = readJson(join(cobalt, 'target.lock'));
  assert.equal(lock.runId, intent.runId);
  // The registry shows no target_deploy_intent after the claim.
  assert.deepEqual(deployEventsAfter(f, 'cobalt', intent.registryRevision), []);

  // The deploying process died; every way out refused before this fix.
  makeMutationLockStale(cobalt);
  assert.throws(() => release(f, 'cobalt'), code('UNRESOLVED_VERIFIER_INTENT'));
  await assert.rejects(resumeEnvironmentDeployment('cobalt', {
    ...f.options, localContract: plan.localContract,
    observeAuthority: async () => authority('cobalt', { activeVersion: 'version-earlier-unit' }),
  }), code('MUTATION_AUTHORITY_CHANGED'));
  makeMutationLockStale(cobalt);

  const aborted = await reconcile(f, 'cobalt', plan, 'version-earlier-unit');
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.servingVersion, 'version-earlier-unit');
  assert.equal(release(f, 'cobalt').released, true);
  const after = registration(f, 'cobalt');
  assert.equal(after.claim, null);
  assert.equal(after.servingVersion, 'version-earlier-unit');
  assert.equal(after.sourceRevision, f.revision);
  assert.equal(after.reachable, true);
});

test('a deploy stopped at REGISTRY_BUSY never aborts once the audit no longer reaches back to its intent', async (context) => {
  const f = fixture();
  context.after(() => rmSync(f.parent, { recursive: true, force: true }));
  await deployUnderOwnClaim(f, 'amber', 'version-first');
  claimEnvironment('amber', f.options);
  const plan = await preflight(f, 'amber');
  const intent = beginStoppedAtRegistryBusy(f, plan);
  makeMutationLockStale(evidence(f, 'amber'));

  // The next revision as the registry would write it once trimming had dropped
  // every event up to the intent's revision. Nothing else differs.
  const current = readEnvironmentRegistry(f.options);
  assert.ok(current.audit.some((event: { registryRevision: number }) => event.registryRevision <= intent.registryRevision));
  const revision = current.revision + 1;
  const trimmed = `${JSON.stringify({
    ...current,
    revision,
    audit: [{ event: 'target_attested', target: 'cobalt', at: new Date(NOW).toISOString(), registryRevision: revision }],
  })}\n`;
  writeFileSync(join(f.root, 'revisions', `revision-${String(revision).padStart(16, '0')}.json`), trimmed, { mode: 0o600 });
  writeFileSync(join(f.root, 'registry.json'), trimmed, { mode: 0o600 });
  assert.deepEqual(deployEventsAfter(f, 'amber', intent.registryRevision), []);

  assert.throws(() => abortEnvironmentDeploymentIntent('amber', intent, {
    ...f.options, expectedTargetLockRunId: intent.runId,
  }), code('DEPLOY_ABORT_STATE_CHANGED'));
  await assert.rejects(reconcile(f, 'amber', plan, 'version-first'), code('DEPLOY_ABORT_STATE_CHANGED'));
  assert.equal(existsSync(join(evidence(f, 'amber'), 'deploy-intent.json')), true);
});

test('a same-claim retry stopped at REGISTRY_BUSY after an aborted deploy aborts and releases', async (context) => {
  const f = fixture();
  context.after(() => rmSync(f.parent, { recursive: true, force: true }));
  claimEnvironment('amber', f.options);
  const first = await preflight(f, 'amber');
  beginEnvironmentDeployment(first, { ...f.options, localContract: first.localContract });
  makeMutationLockStale(evidence(f, 'amber'));
  assert.equal((await reconcile(f, 'amber', first, 'version-amber')).aborted, true);
  const firstPriorState = readFileSync(join(evidence(f, 'amber'), 'deploy-prior-state.json'), 'utf8');

  // The first deploy's intent and abort events sit before the retry's revision.
  const retry = await preflight(f, 'amber');
  const intent = beginStoppedAtRegistryBusy(f, retry);
  assert.equal(readFileSync(join(evidence(f, 'amber'), 'deploy-prior-state.json'), 'utf8'), firstPriorState);
  assert.deepEqual(deployEventsAfter(f, 'amber', intent.registryRevision), []);
  makeMutationLockStale(evidence(f, 'amber'));
  assert.equal((await reconcile(f, 'amber', retry, 'version-amber')).aborted, true);
  assert.equal(release(f, 'amber').released, true);
  assert.equal(registration(f, 'amber').reachable, true);
});

test('the abort of a deploy stopped at REGISTRY_BUSY finishes after a crash in its cleanup', async (context) => {
  for (const boundary of ['afterMutationJournalResolved', 'afterMutationLockUnlinked'] as const) {
    const f = fixture();
    context.after(() => rmSync(f.parent, { recursive: true, force: true }));
    await deployUnderOwnClaim(f, 'amber', 'version-first');
    claimEnvironment('amber', f.options);
    const plan = await preflight(f, 'amber');
    beginStoppedAtRegistryBusy(f, plan);
    makeMutationLockStale(evidence(f, 'amber'));
    await assert.rejects(reconcileEnvironmentDeployment('amber', {
      ...f.options, localContract: plan.localContract,
      [boundary]: () => { throw new Error(`crash:${boundary}`); },
      observeAuthority: async () => authority('amber', {
        activeVersion: 'version-first', deploymentMetadata: plan.deploymentMetadata,
      }),
    }), new RegExp(`crash:${boundary}`), boundary);
    assert.equal(existsSync(join(evidence(f, 'amber'), 'deploy-intent.json')), true, boundary);
    if (existsSync(join(evidence(f, 'amber'), 'target.lock'))) makeMutationLockStale(evidence(f, 'amber'));

    assert.equal((await reconcile(f, 'amber', plan, 'version-first')).aborted, true, boundary);
    assert.equal(existsSync(join(evidence(f, 'amber'), 'deploy-intent.json')), false, boundary);
    assert.equal(release(f, 'amber').released, true, boundary);
  }
});
