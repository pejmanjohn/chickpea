#!/usr/bin/env node
import { readFileSync } from 'node:fs';

import { attestEnvironment } from './lib/environment-attestation.mjs';
import {
  EnvironmentRegistryError,
  activeEnvironmentTargets,
  claimEnvironment,
  defaultEnvironmentRoot,
  environmentRegistryAuthority,
  isEnvironmentLeaseSentinel,
  migrateEnvironmentProviderAuthConfigsFromFile,
  readEnvironmentRegistry,
  readEnvironmentStatus,
  reclaimEnvironment,
  reconcileEnvironment,
  releaseEnvironment,
  withEnvironmentInstallationClaim,
} from './lib/environment-registry.mjs';
import { EnvironmentWaitError, waitForEnvironmentClaim } from './lib/environment-wait.mjs';
import { readinessChooser } from './lib/lane-selection.mjs';
import { assertInstallationNodeRuntime, reserveEnvironmentInstallation, restoreEnvironmentInstallation } from './lib/environment-installation.mjs';
import { InstallationNodeError, reconcileNodeInstallationProcess, runNodeInstallation } from './lib/environment-installation-node.mjs';
import { targetEnvironment } from './lib/environment-target.mjs';
import { createLaneCoordinator, leaseCall } from './lib/lane-lease.mjs';
import {
  claimLane,
  consumeLostLease,
  describeTakeover,
  forceReleaseLane,
  holdLane,
  importLanes,
  initLanes,
  laneWaitAdapter,
  publishLaneReceipt,
  readLaneNotes,
  readLanesStatus,
  readSharedStatus,
  releaseLane,
  renderLaneStatus,
  restampLane,
  setLaneNotes,
  syncCommand,
} from './lib/lane-lease-commands.mjs';
import { leaveSharedLeases, syncLanes } from './lib/lane-projection.mjs';
import { renewLaneLease } from './lib/lane-renewal.mjs';
import { syncSmokeLedger } from './lib/smoke-ledger-shared.mjs';
import {
  readEnvironmentCapabilities,
  renderCapabilityTable,
  writeCapabilityMatrix,
} from './lib/environment-capabilities.mjs';
import {
  reconcileEnvironmentDeployment,
  adoptEnvironmentFromFile,
  carryEnvironmentSchemaAdvancementIntent,
  readLocalEnvironmentContract,
  withEnvironmentReleaseFence,
  writeEnvironmentSchemaAdvancementIntent,
} from './lib/environment-preflight.mjs';

export const USAGE = `Usage: npm run env -- <command> [lane] [options]

Lanes: ${activeEnvironmentTargets.join(', ')}. Every command takes --worktree <absolute path> (default: the current directory).

On a machine with ~/.chickpea/lane-coordinator.json, one shared lease per lane decides who holds it, and
any machine can claim any lane. Every lane command renews the holder's lease. A lease nobody renews for
about 30 minutes can be taken by another worktree or machine. LEASE_LOST means the lane has a new holder:
stop, and clean up nothing on the lane.

  status [lane|--all]            Claims, health, serving version and schema generation. With shared
                                 leases: each lane's holder, idle time, when it can be taken, and the
                                 machines it is ready on.
  capabilities <lane|all> [--json] [--write]
                                 Read-only lane capability matrix: profile, keys, models, schema.
                                 --write also renders each lane's shared notes into the file.
  notes <lane> --file FILE [--force --reason <text>]
                                 Set the lane's shared notes from a file, from the worktree that
                                 holds the lane. An empty file clears them. --force writes them
                                 from any machine, whoever holds the lane.
  claim [lane]                   Claim a free lane for this worktree at its current HEAD.
  wait-claim <lane|any> --timeout-ms MS --poll-ms MS [--verify-only]
                                 Wait for a lane, then claim it (0 timeout = try once). "any" takes
                                 only a lane this machine is ready for (verify:live:kickoff grades
                                 them); --verify-only also takes one it can grade but not deploy to.
                                 Run again from the holding worktree, it renews the lease.
  restamp <lane>                 Move this worktree's own claim to its current HEAD after a commit,
                                 rebase or branch switch. Refused while a deploy is open; never
                                 takes another worktree's lane. Carries a pending schema intent.
  hold <lane> --for <duration> --reason <text>
                                 Keep the lease through a long quiet wait (90m, 2h, 45s). The shared
                                 policy caps one hold at 2 hours.
  schema-advance <lane>          Record this worktree's intent to advance the lane's Durable Object
                                 schema to the candidate's generation (one recorded step). The next
                                 guarded deploy applies it. Permanent: Cloudflare cannot roll back.
  release <lane>                 Give back this worktree's claim from any branch HEAD.
  release <lane> --force [--now] --reason <text>
                                 Evict a lane's holder on purpose, from any machine. Refused while
                                 a deploy step window is open; --now drops that check.
  reclaim <lane> [--adopt-orphan]
                                 Renew an expired claim, or adopt one whose worktree is gone.
  sync [--rebuild]               Make this machine's registry follow the shared leases. Run once on
                                 a machine whose registry still decides claims itself. --rebuild
                                 first moves a registry that cannot be read out of the way.
  sync --leave [--set-aside]     Undo sync: this machine's registry decides claims again, with its
                                 history intact. Refused while a lane is held here. --set-aside also
                                 moves the registry directory away, for a machine that had none.
  target <lane> | attest <lane>  Doctor inputs for the legacy coordinator.
  reconciliation [lane]          Adopt an uploaded version after an interrupted deploy.
  register --registration FILE | migrate-provider-auth --bindings FILE
  install-reserve|install-start|install-reconcile|install-restore <lane> ...
                                 Borrow a lane for a fresh install (qa/live/operator/environments.md).
  lanes init|import|status       The shared lane table: create it, upload this machine's lane
                                 records while no lane is claimed here, or read it.
  lanes ledger-sync [--import]   Append the shared smoke ledger's lines that this machine's ledger
                                 lacks. Every command that reads the table does a page of this.
                                 --import first sends the local lines that the table lacks.

Output is JSON on stdout; errors are JSON on stderr with an "error" code.
`;

/**
 * One advisory line on stderr after a claim: whether the worktree's HEAD
 * already contains remote main. The guarded deploy refuses a candidate behind
 * main (QA_SOURCE_BEHIND_MAIN); saying so now saves a build and a host wait.
 */
async function sourceAdvisory(worktreePath, stderr, io) {
  if (io.sourceAdvisory === false || process.env.CHICKPEA_ENV_SOURCE_ADVISORY === 'off') return;
  try {
    const { admitQaCandidate } = await import('./lib/qa-candidate.mjs');
    const admission = admitQaCandidate(worktreePath);
    stderr(`source: contains remote main ${admission.approvedTip.slice(0, 8)}; ready for a guarded deploy\n`);
  } catch (error) {
    const code = error?.code ?? 'UNKNOWN';
    stderr(code === 'QA_SOURCE_BEHIND_MAIN'
      ? 'source: behind remote main; rebase or merge origin/main, then `npm run env -- restamp <lane>`, before deploying\n'
      : `source: admission not confirmed (${code}); the guarded deploy will check again\n`);
  }
}

/**
 * The schema contract belongs to the claimed checkout. Without this, a
 * `--worktree` pointing at another checkout would be judged by the runner's own
 * migrations.
 */
function contractOptions(options, parsed) {
  return parsed.flags.worktree ? { ...options, projectRoot: parsed.flags.worktree } : options;
}

export async function runEnvironmentCli(argv, io = {}) {
  const stdout = io.stdout ?? ((value) => process.stdout.write(value));
  const stderr = io.stderr ?? ((value) => process.stderr.write(value));
  try {
    if (argv.length === 0 || argv.includes('--help') || argv[0] === 'help') {
      (argv.length === 0 ? stderr : stdout)(USAGE);
      return argv.length === 0 ? 2 : 0;
    }
    const parsed = parseArgs(argv);
    const options = {
      ...(parsed.flags.root ? { root: parsed.flags.root } : {}),
      ...(parsed.flags.worktree ? { worktreePath: parsed.flags.worktree } : {}),
      ...(parsed.flags.leaseMs ? { leaseDurationMs: numberFlag(parsed.flags.leaseMs) } : {}),
      ...((parsed.flags.profile || parsed.flags.environment) ? {
        providerContext: [
          ...(parsed.flags.profile ? ['--profile', parsed.flags.profile] : []),
          ...(parsed.flags.environment ? ['--env', parsed.flags.environment] : []),
        ],
      } : {}),
      // Direct injection is intentionally available only to unit harnesses.
      // The executable never accepts a host identity from argv or env.
      ...(io.hostFingerprint ? { hostFingerprint: io.hostFingerprint } : {}),
      // Test harnesses must opt in explicitly; this is never derived from argv,
      // environment variables, or the injected machine identity.
      ...(io.allowSuppliedObservation === true ? { allowSuppliedObservation: true } : {}),
      ...(io.observeLaneWorker ? { observeLaneWorker: io.observeLaneWorker } : {}),
      ...(io.machineLabel ? { machineLabel: io.machineLabel } : {}),
    };
    const coordinator = io.laneCoordinator?.({ registryRoot: parsed.flags.root ?? defaultEnvironmentRoot() }) ?? null;
    if (parsed.command === 'sync' && parsed.flags.leave) {
      if (parsed.target || Object.keys(parsed.flags).some((flag) => !['root', 'worktree', 'leave', 'setAside'].includes(flag))) {
        throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      }
      stdout(`${JSON.stringify(leaveSharedLeases(options, { setAside: parsed.flags.setAside === true }), null, 2)}\n`);
      return 0;
    }
    if (!coordinator && ['hold', 'sync', 'lanes', 'notes'].includes(parsed.command)) {
      throw new EnvironmentRegistryError('LANE_COORDINATOR_NOT_CONFIGURED');
    }
    // A registry that follows the table has claims only the table can vouch for, so nothing here falls back to them.
    if (!coordinator && !['status', 'target', 'capabilities'].includes(parsed.command)
      && environmentRegistryAuthority(options) === 'shared') {
      throw new EnvironmentRegistryError('SHARED_LEASE_REQUIRED');
    }
    const renew = (lane, mode) => renewLaneLease({
      lane, mode, worktreePath: parsed.flags.worktree ?? process.cwd(), registryOptions: options,
      ...(parsed.flags.root ? { root: parsed.flags.root } : {}),
      openCoordinator: () => coordinator,
      ...(io.spawnRenewal ? { spawnChild: io.spawnRenewal } : {}),
      ...(io.renewalStamps ? { stampDirectory: io.renewalStamps } : {}),
    });
    let synced;
    if (coordinator && !['lanes', 'sync', 'status'].includes(parsed.command)) {
      const readOnly = ['target', 'capabilities'].includes(parsed.command);
      try {
        synced = syncLanes(coordinator, options);
      } catch (error) {
        if (!readOnly || !['LANE_COORDINATOR_UNAVAILABLE', 'LANE_COORDINATOR_BUSY'].includes(error?.code)) throw error;
        stderr(`lanes: the shared table did not answer (${error.code}); this view is the last one this machine read\n`);
      }
      // A forced notes write names no lease, so it needs no registry that follows the table.
      if (synced?.authority !== 'shared' && (['claim', 'wait-claim', 'restamp', 'reclaim', 'hold'].includes(parsed.command)
        || (parsed.command === 'notes' && !parsed.flags.force))) {
        throw new EnvironmentRegistryError('AMBIGUOUS_ENVIRONMENT_AUTHORITY', { next: 'npm run env -- sync' });
      }
      for (const lane of synced?.baselinesChanged ?? []) {
        stderr(`lanes: the shared baseline of ${lane} changed, and this machine now has it\n`);
      }
      if (synced?.ledger.mirrored) {
        stderr(`lanes: the shared smoke ledger added ${synced.ledger.mirrored} line${synced.ledger.mirrored === 1 ? '' : 's'} to this machine's ledger\n`);
      }
      if (synced?.ledger.error) {
        stderr(`lanes: the shared smoke ledger was not mirrored to this machine (${synced.ledger.error}); npm run env -- lanes ledger-sync shows why\n`);
      }
      const lostLane = synced?.authority === 'shared' ? consumeLostLease(synced.table, parsed.flags.worktree ?? process.cwd()) : null;
      if (lostLane && !(parsed.command === 'release' && parsed.flags.force)) {
        throw new EnvironmentRegistryError('LEASE_LOST', { lane: lostLane, reason: 'taken' });
      }
      if (['attest', 'schema-advance', 'reconciliation', 'install-start', 'install-reconcile', 'install-reserve', 'install-restore'].includes(parsed.command)) {
        await renew(parsed.target, 'now');
      } else if (readOnly && synced?.authority === 'shared') {
        await renew(parsed.target === 'all' ? undefined : parsed.target, 'background');
      }
    }
    const shared = synced?.authority === 'shared';
    let result;
    if (['install-start', 'install-reconcile'].includes(parsed.command)) {
      requireTarget(parsed.target);
      if (Object.keys(parsed.flags).some((flag) => !['root', 'worktree', 'runtimeEnv'].includes(flag))
        || (parsed.command === 'install-start' ? !parsed.flags.runtimeEnv : parsed.flags.runtimeEnv)) {
        throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      }
      if (parsed.command === 'install-start') {
        const installation = assertInstallationNodeRuntime(parsed.target, options);
        result = await runNodeInstallation(installation, parsed.flags.runtimeEnv,
          (start) => withEnvironmentInstallationClaim(parsed.target, options, start));
        stdout(`${JSON.stringify(result)}\n`);
        return result.code ?? 1;
      }
      result = withEnvironmentInstallationClaim(parsed.target, options, (installation) => {
        if (installation.runtime !== 'node') throw new EnvironmentRegistryError('INSTALLATION_RUNTIME_MISMATCH');
        return reconcileNodeInstallationProcess(installation);
      });
    } else if (['install-reserve', 'install-restore'].includes(parsed.command)) {
      requireTarget(parsed.target);
      if (!parsed.flags.installation || Object.keys(parsed.flags).some((flag) => ![
        'root', 'worktree', 'installation', 'profile', 'environment',
      ].includes(flag))) throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      result = await (parsed.command === 'install-reserve' ? reserveEnvironmentInstallation : restoreEnvironmentInstallation)(
        parsed.target, parsed.flags.installation, options,
      );
    } else if (parsed.command === 'register') {
      if (parsed.target || !parsed.flags.registration
        || Object.keys(parsed.flags).some((flag) => !['root', 'registration'].includes(flag))) {
        throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      }
      result = await adoptEnvironmentFromFile(parsed.flags.registration, options);
    } else if (parsed.command === 'migrate-provider-auth') {
      if (parsed.target || !parsed.flags.bindings
        || Object.keys(parsed.flags).some((flag) => !['root', 'bindings'].includes(flag))) {
        throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      }
      result = migrateEnvironmentProviderAuthConfigsFromFile(parsed.flags.bindings, options);
    } else if (parsed.command === 'lanes') {
      const allowed = parsed.target === 'ledger-sync' ? ['root', 'worktree', 'import'] : ['root', 'worktree'];
      if (!['init', 'import', 'status', 'ledger-sync'].includes(parsed.target)
        || Object.keys(parsed.flags).some((flag) => !allowed.includes(flag))) {
        throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      }
      result = parsed.target === 'init' ? initLanes(coordinator)
        : parsed.target === 'import' ? importLanes(coordinator, options)
          : parsed.target === 'ledger-sync'
            ? syncSmokeLedger(coordinator, { importLocal: parsed.flags.import === true, ...(io.machineLabel ? { machine: io.machineLabel } : {}) })
            : readLanesStatus(coordinator);
    } else if (parsed.command === 'notes') {
      requireTarget(parsed.target);
      if (!parsed.flags.file || (parsed.flags.force && !parsed.flags.reason)
        || Object.keys(parsed.flags).some((flag) => !['root', 'worktree', 'file', 'force', 'reason'].includes(flag))) {
        throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      }
      result = setLaneNotes(coordinator, parsed.target, {
        text: readFileSync(parsed.flags.file, 'utf8'), ...(parsed.flags.force ? { reason: parsed.flags.reason } : {}),
      }, options);
    } else if (parsed.command === 'sync') {
      if (parsed.target || Object.keys(parsed.flags).some((flag) => !['root', 'worktree', 'rebuild'].includes(flag))) {
        throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      }
      result = syncCommand(coordinator, options, { rebuild: parsed.flags.rebuild === true });
    } else if (parsed.command === 'hold') {
      requireTarget(parsed.target);
      if (!parsed.flags.for || !parsed.flags.reason
        || Object.keys(parsed.flags).some((flag) => !['root', 'worktree', 'for', 'reason'].includes(flag))) {
        throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      }
      result = holdLane(coordinator, parsed.target, { seconds: secondsFlag(parsed.flags.for), reason: parsed.flags.reason }, options);
    } else if (parsed.command === 'claim') {
      if (coordinator) {
        const taken = await claimLane(coordinator, parsed.target, options, synced);
        stderr(describeTakeover(taken));
        result = taken.claim;
      } else {
        result = claimEnvironment(parsed.target, options);
      }
      await sourceAdvisory(result.canonicalWorktreePath, stderr, io);
    } else if (parsed.command === 'restamp') {
      requireTarget(parsed.target);
      if (Object.keys(parsed.flags).some((flag) => !['root', 'worktree', 'leaseMs'].includes(flag))) {
        throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      }
      let previous;
      const onReclaimed = (change) => { previous = change.previous; };
      const claim = coordinator
        ? restampLane(coordinator, parsed.target, options, onReclaimed)
        : reclaimEnvironment(parsed.target, { ...options, requireSameWorktree: true, onReclaimed });
      const schemaIntent = carryEnvironmentSchemaAdvancementIntent(parsed.target, previous?.leaseNonce, contractOptions(options, parsed));
      result = {
        target: parsed.target,
        restamped: true,
        branch: claim.branch,
        previousRevision: previous?.claimedRevision ?? null,
        claimedRevision: claim.claimedRevision,
        expiresAt: claim.expiresAt,
        schemaIntent,
        ...(schemaIntent.startsWith('stale:') ? { next: 'The pending schema intent no longer matches this HEAD; run `env schema-advance` again if the candidate still needs it.' } : {}),
      };
      await sourceAdvisory(claim.canonicalWorktreePath, stderr, io);
    } else if (parsed.command === 'schema-advance') {
      requireTarget(parsed.target);
      if (Object.keys(parsed.flags).some((flag) => !['root', 'worktree'].includes(flag))) {
        throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      }
      const local = contractOptions(options, parsed);
      result = writeEnvironmentSchemaAdvancementIntent(parsed.target, readLocalEnvironmentContract(local).schemaGeneration, local);
    } else if (parsed.command === 'wait-claim') {
      if (!parsed.target || !['any', ...activeEnvironmentTargets].includes(parsed.target)
        || parsed.flags.timeoutMs === undefined || parsed.flags.pollMs === undefined
        || Object.keys(parsed.flags).some((flag) => ![
          'root', 'worktree', 'leaseMs', 'timeoutMs', 'pollMs', 'verifyOnly', 'profile', 'environment',
        ].includes(flag))) {
        throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      }
      const controller = new AbortController();
      const signal = io.signal ?? controller.signal;
      const interrupt = () => controller.abort();
      if (!io.signal) {
        process.once('SIGINT', interrupt);
        process.once('SIGTERM', interrupt);
      }
      try {
        result = await waitForEnvironmentClaim(parsed.target, {
          ...options,
          timeoutMs: numberFlag(parsed.flags.timeoutMs),
          pollMs: numberFlag(parsed.flags.pollMs),
          signal,
          ...(io.laneChooser ? {
            chooseLane: io.laneChooser({
              selector: parsed.target, verifyOnly: parsed.flags.verifyOnly === true, registryOptions: options, warn: stderr,
            }),
          } : {}),
          ...(coordinator ? { lanes: laneWaitAdapter(coordinator, { warn: stderr, selector: parsed.target }) } : {}),
          ...(io.waitOptions ?? {}),
          onStatusChange: (status) => stderr(
            `wait-claim: ${status.map((lane) => `${lane.target}=${lane.claimed ? 'claimed' : lane.verifierLock === 'live' ? 'locked' : lane.health}`).join(' ')}\n`,
          ),
        });
      } finally {
        if (!io.signal) {
          process.removeListener('SIGINT', interrupt);
          process.removeListener('SIGTERM', interrupt);
        }
      }
      if (result?.claim?.canonicalWorktreePath) await sourceAdvisory(result.claim.canonicalWorktreePath, stderr, io);
    } else if (parsed.command === 'capabilities') {
      requireTarget(parsed.target);
      if (Object.keys(parsed.flags).some((flag) => ![
        'root', 'profile', 'environment', 'json', 'write',
      ].includes(flag)) || (parsed.flags.write && parsed.target !== 'all')) {
        throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      }
      const report = await readEnvironmentCapabilities(parsed.target, {
        ...options,
        // Test harnesses inject fake Wrangler and registry readers here only.
        ...(io.capabilityOptions ?? {}),
      });
      let sharedNotes;
      if (parsed.flags.write && coordinator) {
        try { sharedNotes = readLaneNotes(coordinator); } catch (error) {
          stderr(`lanes: the shared notes could not be read (${error?.code ?? 'ENVIRONMENT_COMMAND_FAILED'}); the file keeps the notes it has\n`);
        }
      }
      const written = parsed.flags.write
        ? writeCapabilityMatrix(report, { ...options, ...(io.capabilityOptions ?? {}), ...(sharedNotes ? { sharedNotes } : {}) })
        : undefined;
      if (parsed.flags.json) {
        stdout(`${JSON.stringify(written ? { ...report, matrix: written } : report, null, 2)}\n`);
      } else {
        stdout(renderCapabilityTable(report));
        if (written) stdout(`\nUpdated the generated section of ${written.path}.\n`);
      }
      return 0;
    } else if (parsed.command === 'status') {
      const statusOptions = {
        ...options,
        worktreePath: options.worktreePath ?? process.cwd(),
        ...(!parsed.flags.all && parsed.target ? { target: parsed.target } : {}),
      };
      if (coordinator) {
        result = readSharedStatus(coordinator, statusOptions, coordinator.statusCache);
        stderr(renderLaneStatus(result.leases));
        if (result.leases.cachedAgeSeconds !== undefined) {
          stderr(`lanes: the shared table did not answer; this view is ${result.leases.cachedAgeSeconds} s old\n`);
        }
        if (environmentRegistryAuthority(statusOptions) === 'shared') await renew(statusOptions.target, 'background');
      } else {
        result = readEnvironmentStatus(statusOptions);
      }
    } else if (parsed.command === 'target') {
      requireTarget(parsed.target);
      result = targetEnvironment(parsed.target, options);
    } else if (parsed.command === 'attest') {
      requireTarget(parsed.target);
      if (parsed.flags.observation && io.allowSuppliedObservation !== true) {
        throw new EnvironmentRegistryError('CALLER_OBSERVATION_REFUSED');
      }
      if (!parsed.flags.observation && io.allowSuppliedObservation === true) {
        throw new EnvironmentRegistryError('OBSERVATION_REQUIRED');
      }
      const observation = parsed.flags.observation
        ? JSON.parse(readFileSync(parsed.flags.observation, 'utf8'))
        : undefined;
      result = await attestEnvironment(parsed.target, observation, options);
    } else if (parsed.command === 'release') {
      requireTarget(parsed.target);
      if (parsed.flags.force) {
        if (!coordinator) throw new EnvironmentRegistryError('LANE_COORDINATOR_NOT_CONFIGURED');
        if (!parsed.flags.reason) throw new EnvironmentRegistryError('INVALID_ARGUMENT');
        result = forceReleaseLane(coordinator, parsed.target, { now: parsed.flags.now === true, reason: parsed.flags.reason }, options);
        if (result.warning) stderr(`lanes: ${result.warning}\n`);
      } else if (shared) {
        result = releaseLane(coordinator, parsed.target, options, stderr);
      } else {
        const releaseOptions = { ...options, ownerHeadMayMove: true };
        const held = coordinator ? localClaim(parsed.target, options) : null;
        result = withEnvironmentReleaseFence(
          parsed.target,
          releaseOptions,
          (fence) => releaseEnvironment(parsed.target, {
            ...releaseOptions,
            expectedTargetLockRunId: fence.runId,
          }),
        );
        if (held) {
          try { leaseCall(coordinator.execute, 'release', { lane: parsed.target, nonce: held.leaseNonce }); } catch {}
        }
      }
    } else if (parsed.command === 'reclaim') {
      requireTarget(parsed.target);
      if (coordinator) {
        const mine = localClaim(parsed.target, options);
        if (mine && !isEnvironmentLeaseSentinel(mine, options)
          && mine.canonicalWorktreePath === (parsed.flags.worktree ?? process.cwd())) {
          result = restampLane(coordinator, parsed.target, options);
        } else {
          const taken = await claimLane(coordinator, parsed.target, options, synced);
          stderr(describeTakeover(taken));
          result = taken.claim;
        }
      } else {
        result = reclaimEnvironment(parsed.target, {
          ...options,
          ...(parsed.flags.adoptOrphan ? { adoptOrphan: true } : {}),
        });
      }
    } else if (parsed.command === 'reconciliation') {
      const recoveredDeployment = parsed.target
        ? await reconcileEnvironmentDeployment(parsed.target, options)
        : null;
      result = {
        ...reconcileEnvironment(parsed.target, options),
        deploymentRecovered: recoveredDeployment !== null,
      };
      if (shared && parsed.target) {
        try { publishLaneReceipt(coordinator, parsed.target, options); } catch (error) {
          if (!['CLAIM_REQUIRED', 'CLAIM_OWNER_MISMATCH'].includes(error?.code)) throw error;
        }
      }
    } else {
      throw new EnvironmentRegistryError('INVALID_COMMAND');
    }
    stdout(`${JSON.stringify(result, null, 2)}\n`);
    return result?.kind === 'timeout' ? 3 : 0;
  } catch (error) {
    const code = error instanceof EnvironmentRegistryError || error instanceof EnvironmentWaitError || error instanceof InstallationNodeError
      ? error.code
      : 'ENVIRONMENT_COMMAND_FAILED';
    // A non-registry failure used to surface as a bare code, which hid the
    // actual cause (a missing host variable, an unreachable Worker, a parse
    // error). Name it, bounded and without any token-shaped content.
    const message = error instanceof EnvironmentRegistryError || error instanceof EnvironmentWaitError || error instanceof InstallationNodeError
      ? undefined
      : redactCommandFailure(error instanceof Error ? error.message : String(error));
    const body = {
      error: code,
      ...((error instanceof EnvironmentRegistryError || error instanceof EnvironmentWaitError) && error.details
        ? { details: error.details }
        : {}),
      ...(message ? { message } : {}),
    };
    stderr(`${JSON.stringify(body)}\n`);
    return error instanceof EnvironmentWaitError && error.code === 'WAIT_CANCELLED' ? 130 : 2;
  }
}

function localClaim(target, options) {
  try {
    return readEnvironmentRegistry(options).targets[target]?.claim ?? null;
  } catch {
    return null;
  }
}

function redactCommandFailure(message) {
  return String(message)
    .replace(/[A-Za-z0-9_-]{43}/g, '<redacted>')
    .replace(/xox[a-z]-[A-Za-z0-9-]+/g, '<redacted>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--all') {
      flags.all = true;
      continue;
    }
    if (value === '--json' || value === '--write') {
      flags[value.slice(2)] = true;
      continue;
    }
    if (value === '--adopt-orphan') {
      flags.adoptOrphan = true;
      continue;
    }
    if (value === '--verify-only') {
      flags.verifyOnly = true;
      continue;
    }
    if (['--force', '--now', '--rebuild', '--leave', '--import'].includes(value)) {
      flags[value.slice(2)] = true;
      continue;
    }
    if (value === '--set-aside') {
      flags.setAside = true;
      continue;
    }
    const field = {
      '--root': 'root',
      '--worktree': 'worktree',
      '--lease-ms': 'leaseMs',
      '--timeout-ms': 'timeoutMs',
      '--poll-ms': 'pollMs',
      '--observation': 'observation',
      '--bindings': 'bindings',
      '--registration': 'registration',
      '--installation': 'installation',
      '--runtime-env': 'runtimeEnv',
      '--profile': 'profile',
      '--env': 'environment',
      '--for': 'for',
      '--reason': 'reason',
      '--file': 'file',
    }[value];
    if (field) {
      const next = argv[index + 1];
      if (!next || next.startsWith('--')) throw new EnvironmentRegistryError('INVALID_ARGUMENT');
      flags[field] = next;
      index += 1;
      continue;
    }
    if (value.startsWith('--')) throw new EnvironmentRegistryError('INVALID_ARGUMENT');
    positional.push(value);
  }
  if (positional.length < 1 || positional.length > 2) {
    throw new EnvironmentRegistryError('INVALID_COMMAND');
  }
  if (flags.bindings && positional[0] !== 'migrate-provider-auth') {
    throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  }
  if ((flags.json || flags.write) && positional[0] !== 'capabilities') throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  if (flags.registration && positional[0] !== 'register') throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  if (flags.installation && !['install-reserve', 'install-restore'].includes(positional[0])) throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  if (positional[0] !== 'wait-claim'
    && (flags.timeoutMs !== undefined || flags.pollMs !== undefined || flags.verifyOnly)) {
    throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  }
  if (flags.force && !['release', 'notes'].includes(positional[0])) throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  if (flags.now && !(positional[0] === 'release' && flags.force)) throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  if (flags.file !== undefined && positional[0] !== 'notes') throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  if (flags.import && positional[0] !== 'lanes') throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  if ((flags.rebuild || flags.leave) && positional[0] !== 'sync') throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  if (flags.for !== undefined && positional[0] !== 'hold') throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  if (flags.reason !== undefined && !(positional[0] === 'hold' || flags.force)) throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  return { command: positional[0], target: positional[1], flags };
}

function secondsFlag(input) {
  const match = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,5})s)?$/u.exec(input);
  const seconds = match ? Number(match[1] ?? 0) * 3_600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0) : 0;
  if (seconds < 1) throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  return seconds;
}

function requireTarget(target) {
  if (!target) throw new EnvironmentRegistryError('TARGET_REQUIRED');
}

function numberFlag(input) {
  const value = Number(input);
  if (!Number.isSafeInteger(value)) throw new EnvironmentRegistryError('INVALID_ARGUMENT');
  return value;
}

/**
 * What only the executable injects: the chooser that probes this machine and
 * the shared lane table. A caller of runEnvironmentCli gets the first-free
 * choice and no coordinator unless it passes them.
 */
export const EXECUTABLE_IO = Object.freeze({ laneChooser: readinessChooser, laneCoordinator: createLaneCoordinator });

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await runEnvironmentCli(process.argv.slice(2), EXECUTABLE_IO);
}
