import type { WebClient } from '@slack/web-api';

import { activityStatus, type TypedActivityStatus } from '../activity/status.ts';
import type { AdmissionStatusMark } from './admission-mark.ts';
import { handedOverTurnDispatches, type HandedOverTurn } from './admission-agent-wake.ts';
import {
  SlackAgentViewPresentation,
  type SlackPresentationStatePort,
} from './agent-view-presentation.ts';
import {
  presentationUnstarted,
  type SlackPresentationOwner,
  type SlackRunPresentation,
  type SlackRunPresentationV3,
} from './run-presentations.ts';
import { WebClientPresenter } from './web-client-presenter.ts';

interface AdmittedSlackActivityInput {
  onSend?: (view: SlackAgentViewPresentation) => void;
  handedOff?: () => boolean;
  onAck?: () => void;
  client: WebClient;
  state: SlackPresentationStatePort;
  runId: string;
  runFencingToken: number;
  workspaceId: string;
  channelId: string;
  threadTs: string;
  requesterUserId: string;
  owner: SlackPresentationOwner;
  agentId: string;
  activity: TypedActivityStatus;
  semanticActivityEnabled?: boolean;
}

/**
 * Project the intent persisted by canonical admission, before model or
 * sandbox work (showAdmissionStatus calls it before a turn's hand-off).
 * Keeping the write in the state owner lets one generation fence every
 * native status writer. Replays are safe: presentation state either returns
 * the same pending operation for receipt reconciliation or proves that the
 * activity is already visible.
 */
export async function presentAdmittedSlackActivity(
  input: AdmittedSlackActivityInput,
): Promise<boolean> {
  const agentName = input.owner.kind === 'selected_agent'
    ? input.owner.persona.name
    : input.owner.kind === 'agent_app'
      ? input.owner.agentName
      : 'Chickpea';
  const agentView = new SlackAgentViewPresentation({
    client: input.client,
    state: input.state,
    runId: input.runId,
    runFencingToken: input.runFencingToken,
    footer: { agentName, agentId: input.agentId },
  });
  const presenter = new WebClientPresenter(input.client, {
    channelId: input.channelId,
    threadTs: input.threadTs,
    agentName,
    visibleOwner: input.owner,
    agentId: input.agentId,
    userId: input.requesterUserId,
    workspaceId: input.workspaceId,
  }, undefined, {
    agentViewPresentation: agentView,
    ...(input.state.reserveSlackActivityStatus &&
        input.state.applySlackActivityStatusCooldown
      ? {
          activityStatusCoordinator: {
            reserve: async () => input.state.reserveSlackActivityStatus!(input.workspaceId),
            applyCooldown: async (retryAfterMs: number) =>
              input.state.applySlackActivityStatusCooldown!(input.workspaceId, retryAfterMs),
          },
        }
      : {}),
  });
  // Slack hides a custom assistant status while the Agent Session is in native
  // `processing`, and a non-empty assistant status itself moves the session to
  // processing. Use the native indicator only when no custom status shows.
  if (input.semanticActivityEnabled === false) {
    await agentView.beginAgentSessionProcessing();
    return true;
  }
  const write = await agentView.beginActivity(
    input.activity,
    presenter.preferredActivitySurface(),
  );
  // No write: a replay whose status is already resolved, or a fenced run.
  if (!write || input.handedOff?.()) return false;
  input.onSend?.(agentView);
  await presenter.setStatus(input.activity, write);
  if (input.handedOff?.()) return false;
  const receipt = presenter.activityReceipt();
  if (receipt.certainty === 'acknowledged') input.onAck?.();
  await agentView.recordActivityReceipt(
    write.operationId,
    receipt.certainty,
    receipt.messageTs,
    receipt.unavailable,
  );
  if (receipt.certainty === 'failed' || write.surface !== 'assistant_status') {
    await agentView.beginAgentSessionProcessing();
  }
  return receipt.certainty === 'acknowledged';
}

/**
 * The presentation of a turn whose status admission may show before its
 * hand-off: V3, nothing shown or intended for it yet, holding the admitted
 * activity, of a turn that will dispatch (handedOverTurnDispatches). Not an
 * Agent with its own Slack app, whose status is its own bot's.
 */
export function admissionStatusPresentation(
  job: HandedOverTurn,
  presentation: SlackRunPresentation | undefined,
  botUserId: string | undefined,
): SlackRunPresentationV3 | undefined {
  if (presentation?.schemaVersion !== 3 || presentation.owner.kind === 'agent_app' ||
      presentation.currentActivity?.operation.certainty !== 'pending' ||
      !presentationUnstarted(presentation)) return undefined;
  return handedOverTurnDispatches(job, botUserId) ? presentation : undefined;
}

// Journal before sending. At the cap, transfer cleanup to the runner and
// retire this writer, including any fallback it has yet to issue.
export async function showAdmissionStatus(input: {
  presentation: SlackRunPresentationV3;
  agentId: string;
  state: SlackPresentationStatePort;
  client(): Promise<WebClient>;
  pending?(write: Promise<void>): void;
}): Promise<AdmissionStatusMark> {
  const startedAt = Date.now();
  const { runId, root, owner, runFencingToken } = input.presentation;
  const admitted = input.presentation.currentActivity!;
  const marks: Partial<AdmissionStatusMark> = {};
  let handedOff = false;
  let view: SlackAgentViewPresentation | undefined;
  const write = input.client().then(client => !handedOff && presentAdmittedSlackActivity({
    handedOff: () => handedOff,
    onSend: writer => { view = writer; marks.sentAt = Date.now(); },
    onAck: () => { marks.ackAt = Date.now(); },
    client,
    state: {
      ...input.state,
      // A native fallback can already be in flight when the cap fires.
      // Its receipt belongs to the retired owner, too.
      transitionRunPresentation: transition =>
        handedOff && transition.mutation.kind !== 'record_activity_receipt' &&
          transition.mutation.kind !== 'mark_activity_unavailable'
          ? { outcome: 'stale' }
          : input.state.transitionRunPresentation(transition),
    },
    runId,
    runFencingToken,
    workspaceId: root.workspaceId,
    channelId: root.channelId,
    threadTs: root.threadTs,
    requesterUserId: root.requesterUserId,
    owner,
    agentId: input.agentId,
    activity: activityStatus(admitted.kind, admitted.action, admitted.object, admitted.family, admitted.phase),
  })).catch(() => false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const shown = await Promise.race([write, new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), 1500);
  })]);
  clearTimeout(timer);
  const at = Date.now();
  if (shown === undefined) {
    handedOff = true;
    if (view) {
      input.pending?.(write.then(() => undefined));
      // The runner must clear a possibly visible indicator even if the
      // owner restarts and loses the in-flight response.
      await view.recordActivityReceipt(admitted.operation.operationId, 'unknown', undefined, true);
    }
  }
  return { ...marks, waitedMs: at - startedAt, ...(shown ? { shownAt: at } : {}) };
}
