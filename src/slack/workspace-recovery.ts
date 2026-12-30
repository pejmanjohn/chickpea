import { isDeepStrictEqual as same } from 'node:util';
import { installationScopeOf } from '../config/installation-scope.ts';
import { outsideTurnReads } from '../config/turn-reads.ts';
import { InstallationBindingLogic } from '../identity/installation-binding.ts';
import { localGatewayAppStores } from '../state/tag-state-stores.ts';
import { createPlatformProductTelemetry } from '../telemetry/platform.ts';
import { usageRuntimeRecordingEnabled } from '../usage/runtime-recorder.ts';
import { slackConversationKind } from './thread-key.ts';
import type { Publication } from './workspace-reply.ts';
import { publishHeldWorkspaceSlackReply } from './workspace-slack-reply.ts';
import {
  reconcileWorkspaceTurnUsage, undeliveredWorkspaceExecution, type WorkspaceTurnRecovery,
} from './workspace-turn-usage.ts';
import type { WorkspaceTurnHost } from './workspace-turn-runtime.ts';
import { publishHeldWorkspaceWebReply, webReplyCatalog, type WebReplyReads } from './workspace-web-reply.ts';

export type WorkspaceRecoverySubject = Readonly<{
  installationId: string;
  runId: Publication['runId'];
  executionId: string;
  surface: 'web' | 'slack';
}>;

type Grant = { close(): void | Promise<void> };
type Observation = Grant & Pick<WorkspaceTurnRecovery, 'binding' | 'host' | 'currentInTransaction'>;
type SlackPost = Pick<Parameters<typeof publishHeldWorkspaceSlackReply>[0], 'leaseOwner' | 'post' | 'channel'>;
type Permission = Grant & Pick<Publication, 'binding' | 'publicationHost' | 'consumeInTransaction' | 'completedAt'> &
  (({ surface: 'web' } & WebReplyReads) | ({ surface: 'slack' } & SlackPost));

interface Recovery extends Pick<Publication, 'env' | 'stores' | 'read' | 'runId' | 'slack' | 'now' | 'publicUrl' | 'productTelemetry'> {
  /** The same registered host and the same local store still own this call. */
  ownerCurrent?(): boolean;
  /** Permit reading the original settlement. Core retains only its usage here. */
  openUsage(subject: WorkspaceRecoverySubject): Promise<Observation | undefined>;
  /** Independently authorize a first reply, with the original fees settled.
   * The owner binds the exact render, destination and single-attempt sender. */
  openPublication(subject: WorkspaceRecoverySubject): Promise<Permission | undefined>;
}

type LocalRun = Pick<Recovery, 'env' | 'stores' | 'runId'>;
export type WorkspaceRecoveryFactory = (
  context: LocalRun & { installationId: string },
) => Pick<Recovery, 'openUsage' | 'openPublication' | 'slack'> | undefined;

/** Called only by the installation's host RPC. Keep selection, stores and
 * time local. Only the trusted registration supplies the installation
 * transport and the two independent grants, never the RPC caller. */
export async function recoverRegisteredTurn(
  local: LocalRun & { ownerCurrent(): boolean }, host: WorkspaceTurnHost,
): Promise<boolean> {
  const { env, stores, runId, ownerCurrent } = local;
  const scope = installationScopeOf(env);
  if (!scope || !ownerCurrent() || !usageRuntimeRecordingEnabled(env) ||
      InstallationBindingLogic.read(stores.config.db)?.installationId !== scope.installationId) return false;
  const ports = host.recovery?.({ env, stores, runId, installationId: scope.installationId });
  if (!ports || !ownerCurrent()) return false;
  const { config, settings } = localGatewayAppStores(stores);
  const delivered = await recoverHeldWorkspaceTurn({
    env, stores, runId, ownerCurrent, read: host.read,
    productTelemetry: createPlatformProductTelemetry({ env, config, settings }),
    ...(ports.slack && { slack: ports.slack }),
    openUsage: ports.openUsage.bind(ports),
    openPublication: ports.openPublication.bind(ports),
  });
  return delivered === 'delivered';
}

function guarded(host: Observation['host'], current: () => boolean): Observation['host'] {
  return {
    async current(subject) {
      if (current()) return host.current(subject);
    },
    async readSettlement(subject) {
      if (current()) return host.readSettlement(subject);
    },
  };
}

function guardedChannel(channel: NonNullable<SlackPost['channel']>, current: () => boolean) {
  const { reader, botUserId, grantRevision } = channel;
  return {
    botUserId, grantRevision,
    reader: {
      conversation: (id: string) => current() ? reader.conversation(id) : Promise.resolve({ ok: false }),
      user: (id: string) => current() ? reader.user(id) : Promise.resolve({ ok: false }),
      members: (id: string) => current() ? reader.members(id) : Promise.resolve({ ok: false, ids: [] }),
    },
  };
}

/**
 * Installation owner only, for one original run after its writer retired.
 * Both grants must check current access and expire independently of close.
 * A slow or missing return can accompany a visible post. Neither permits
 * another attempt. Inspect the durable records instead.
 */
export function recoverHeldWorkspaceTurn(request: Recovery): Promise<'delivered' | undefined> {
  return outsideTurnReads(async () => {
    try {
      const { env, stores, runId, read, slack, now, productTelemetry, publicUrl, openUsage, openPublication } = request;
      const scope = installationScopeOf(env);
      const current = request.ownerCurrent?.bind(request) ?? (() => true);
      // A synchronous callback can itself replace the registration. Verify
      // both sides of the call before allowing the local write to commit.
      const allowed = (check: () => boolean) => current() && check() === true && current();
      if (!scope || !current() || !usageRuntimeRecordingEnabled(env)) return;
      const { installationId } = scope;
      const { db } = stores.config;
      const installed = InstallationBindingLogic.read(db);
      if (installed?.installationId !== installationId) return;
      // A held queue entry is only a prerequisite. Reconciliation and
      // publication each verify the live member and original admission.
      const inspect = () => {
        if (!current() || !same(InstallationBindingLogic.read(db), installed)) return;
        return undeliveredWorkspaceExecution(stores, runId);
      };
      const initial = db.transaction(inspect);
      if (!initial) return;
      const web = initial.mode === 'web';
      if (web && !slack) return;
      const chat = web ? await stores.webChat() : undefined;
      const person = chat?.heldWorkspaceSubject(runId);
      const unchanged = () => db.transaction(() => same(inspect(), initial) &&
        (!chat || same(chat.heldWorkspaceSubject(runId), person)));
      if (web && (!person || !unchanged())) return;
      const subject: WorkspaceRecoverySubject = Object.freeze({
        installationId, runId, executionId: initial.attempt.id, surface: web ? 'web' : 'slack',
      });
      const local = { env, stores, runId, read, ...(slack && { slack }), ...(now && { now }) };
      const observation = await openUsage.call(request, subject);
      if (!observation) return;
      const closeUsage = observation.close;
      if (typeof closeUsage !== 'function') return;
      let launch: Observation['binding'];
      try {
        const { binding, host, currentInTransaction } = observation;
        if (!unchanged()) return;
        launch = structuredClone(binding);
        const reconciled = await reconcileWorkspaceTurnUsage({
          ...local, binding, host: guarded(host, current),
          currentInTransaction: (target, receipt) => allowed(() => currentInTransaction.call(observation, target, receipt)),
        });
        if (!reconciled || !same(launch, binding)) return;
      } finally {
        // Do not open a second grant if closing the observation failed.
        await closeUsage.call(observation);
      }
      // The ordinary Slack runner owns presentation separately. Its
      // absence here proves nothing about the outcome of a previous post.
      if (initial.mode === 'legacy_slack' || launch.uploads.length ||
          (!web && slackConversationKind(initial.job.turn) === 'mpim') ||
          (web && (initial.attempt.modelInvocationStatus !== 'invoked' || !await webReplyCatalog(launch.tools))) ||
          !unchanged()) return;

      const grant = await openPublication.call(request, subject);
      if (!grant) return;
      const closePublication = grant.close;
      if (typeof closePublication !== 'function') return;
      try {
        const { binding, surface, completedAt, publicationHost, consumeInTransaction } = grant;
        if (surface !== subject.surface || !same(binding, launch) || !unchanged()) return;
        const publication: Publication = {
          ...local, binding, completedAt,
          publicationHost: {
            ...guarded(publicationHost, current),
            currentInTransaction: (target, receipt) => allowed(() => publicationHost.currentInTransaction(target, receipt)),
          },
          consumeInTransaction: (...args) => allowed(() => consumeInTransaction.call(grant, ...args)),
          ...(publicUrl !== undefined && { publicUrl }), ...(productTelemetry && { productTelemetry }),
        };
        if (surface === 'web') {
          const { reads } = grant;
          return await publishHeldWorkspaceWebReply({
            ...publication, ...(reads !== undefined && { reads }),
            consumeInTransaction: (...args) =>
              grant.reads === reads && publication.consumeInTransaction(...args) && grant.reads === reads,
          });
        }
        if (surface === 'slack') {
          const { leaseOwner, post, channel } = grant;
          return await publishHeldWorkspaceSlackReply({
            ...publication, leaseOwner, post: post.bind(grant),
            ...(channel && { channel: guardedChannel(channel, current) }),
          });
        }
      } finally {
        try { await closePublication.call(grant); } catch { /* Closing cannot undo a confirmed delivery. */ }
      }
    } catch {
      return;
    }
  });
}
