import { errorKind, slackCode } from '../../observability/error-facts.ts';
import type { WebClient } from '@slack/web-api';

import { getBrowserActionForThread } from '../../browser/actions.ts';
import type { SettingsStore } from '../../config/settings-store.ts';
import type { ResolvedAssignment } from '../../config/types.ts';
import type { IdentityStore } from '../../identity/types.ts';
import { resolveHostSlackManagementProposal } from '../../management/slack-approval.ts';
import type { ManagementStore } from '../../management/store.ts';
import type { SlackStateStore } from '../claim-store.ts';
import { slackPlatformErrorCode } from '../errors.ts';
import { conversationThreadTs, slackConversationKind } from '../thread-key.ts';
import { slackTimestampUnits } from '../thread-context.ts';
import type { NormalizedSlackTurn } from '../types.ts';
import { checkSlackBlocks } from './block-kit-limits.ts';
import { renderUiSurface, type RenderedUiSurface } from './render.ts';
import { renderCardSet, renderChart, renderDetails } from './render-display.ts';
import type { RenderedSlackComponents } from '../reply-continuations.ts';
import {
  FRONT_DESK_CHOICE_TTL_MS,
  agentChoiceSpec,
  agentChoiceSpecFits,
  agentChoiceSurfaceId,
} from '../front-desk.ts';
import {
  displaySurfaceId,
  isDisplaySurface,
  isInMessageSurface,
  UI_SURFACE_TTL_MS,
  uiSurfaceId,
  type DisplaySurfaceSpec,
  type HostAgentChoiceSpec,
  type HostApprovalSpec,
  type UiSurfaceRecord,
  type UiSurfaceResolution,
} from './surface.ts';

/** Posts and edits the host's own surface messages (sender persona included). */
export interface UiSurfaceMessenger {
  post(rendered: RenderedUiSurface): Promise<string | undefined>;
  update(messageTs: string, rendered: RenderedUiSurface): Promise<void>;
}

/** Edits a host surface message in place; `chat.update` keeps the sender. */
export function surfaceMessenger(client: Pick<WebClient, 'chat'>, channelId: string): Pick<UiSurfaceMessenger, 'update'> {
  return {
    async update(messageTs, rendered) {
      await client.chat.update({
        channel: channelId,
        ts: messageTs,
        text: rendered.text,
        blocks: rendered.blocks,
      } as unknown as Parameters<WebClient['chat']['update']>[0]);
    },
  };
}

type SurfaceState = Required<Pick<SlackStateStore, 'executeUiSurface'>>;

/** One surface request whose answer is a single record (or none). */
export async function uiSurfaceRecord(
  state: SurfaceState,
  request: Parameters<SurfaceState['executeUiSurface']>[0],
): Promise<UiSurfaceRecord | undefined> {
  const response = await state.executeUiSurface(request);
  return response.kind === 'surface' ? response.surface ?? undefined : undefined;
}

/** Redraw a posted surface from its stored state; a failed edit is only logged. */
export async function redrawUiSurface(
  messenger: Pick<UiSurfaceMessenger, 'update'>,
  surface: UiSurfaceRecord | undefined,
): Promise<void> {
  // An update here would replace the whole post.
  if (!surface?.messageTs || isInMessageSurface(surface.spec)) return;
  await messenger.update(surface.messageTs, renderUiSurface(surface)).catch(() => {
    console.warn('[chickpea] Slack card redraw failed');
  });
}

function turnStartedAtMs(turn: Pick<NormalizedSlackTurn, 'messageTs'>): number {
  const units = slackTimestampUnits(turn.messageTs);
  return units === null ? Date.now() : Number(units / 1000n);
}

/** Where a turn's host approval card is looked up, and posted. */
interface HostApprovalTurn {
  turn: NormalizedSlackTurn;
  assignment: ResolvedAssignment;
  settings?: SettingsStore;
  identity?: Pick<IdentityStore, 'resolveSlackIdentity'>;
  management?: Pick<ManagementStore, 'getActiveChangeSetProposal'>;
  now?: number;
}

/**
 * The approvals this turn created that still wait: a held browser step and a
 * workspace-change proposal. Reads only, so a turn can look them up while
 * its reply is delivered.
 */
export async function findHostApprovals(input: HostApprovalTurn): Promise<HostApprovalSpec[]> {
  const { turn, assignment } = input;
  // A click comes back as a message in its card's conversation, which a card
  // records only as a Channel or a DM: a group DM keeps typed approval only.
  if (slackConversationKind(turn) === 'mpim') return [];
  const startedAt = turnStartedAtMs(turn);
  const threadTs = conversationThreadTs(turn, assignment.runtimeContract);
  const specs: HostApprovalSpec[] = [];

  if (input.settings) {
    const held = await getBrowserActionForThread(input.settings, {
      workspaceId: turn.workspaceId,
      channelId: turn.channelId,
      threadTs,
      agentId: assignment.agent.id,
    }).catch(() => undefined);
    if (held && held.status === 'pending' && held.createdAt >= startedAt &&
        held.actorSlackUserId === turn.userId && held.expiresAt > (input.now ?? Date.now())) {
      specs.push({
        kind: 'approval',
        approval: 'browser_step',
        browserActionId: held.id,
        description: held.description,
        host: held.host,
      });
    }
  }
  if (input.identity && input.management && turn.actorMembershipId && !turn.managementApprovalProposalId) {
    const proposal = await resolveHostSlackManagementProposal({
      turn,
      assignment,
      actorMembershipId: turn.actorMembershipId,
      identity: input.identity,
      management: input.management,
    }).catch(() => undefined);
    if (proposal && proposal.status === 'pending' && proposal.createdAt >= startedAt) {
      specs.push({ kind: 'approval', approval: 'workspace_change', proposalId: proposal.proposalId });
    }
  }
  return specs;
}

/**
 * After a reply, post the approval this turn created (see findHostApprovals)
 * as a host-owned card with Approve and Cancel/Stop buttons. The record is
 * durable before the post and its id derives from the turn, so a retried
 * delivery never posts twice. Typed "approve"/"stop" keep working; the card
 * is an addition, not a gate. `approvals`: a lookup the turn already started.
 */
export async function deliverHostApprovalSurfaces(input: HostApprovalTurn & {
  turnJobId: string;
  state: SlackStateStore;
  messenger: UiSurfaceMessenger;
  approvals?: Promise<readonly HostApprovalSpec[]>;
}): Promise<void> {
  const { turn, assignment } = input;
  if (!input.state.executeUiSurface) return;
  const state = input.state as SurfaceState;
  const kind = slackConversationKind(turn);
  if (kind === 'mpim') return;
  const threadTs = conversationThreadTs(turn, assignment.runtimeContract);
  const specs = await (input.approvals ?? findHostApprovals(input));
  if (specs.length === 0) return;

  // One live approval card per thread and Agent: a newer one closes older ones.
  const superseded = await state.executeUiSurface({
    kind: 'supersede_surfaces',
    scope: { workspaceId: turn.workspaceId, channelId: turn.channelId, threadTs: turn.threadTs, agentId: assignment.agent.id },
    exceptTurnJobId: input.turnJobId,
    kinds: ['approval'],
  });
  if (superseded.kind === 'surfaces') {
    for (const surface of superseded.surfaces) await redrawUiSurface(input.messenger, surface);
  }

  const now = input.now ?? Date.now();
  for (const spec of specs) {
    const stored = await uiSurfaceRecord(state, {
      kind: 'put_surface',
      record: {
        id: uiSurfaceId(input.turnJobId, `host-approval:${spec.approval}`),
        namespace: 'host',
        workspaceId: turn.workspaceId,
        channelId: turn.channelId,
        threadTs: turn.threadTs,
        conversationThreadTs: threadTs,
        conversationKind: kind === 'im' ? 'im' : 'channel',
        agentId: assignment.agent.id,
        turnJobId: input.turnJobId,
        requesterUserId: turn.userId,
        spec,
        status: 'pending_delivery',
        createdAt: now,
        updatedAt: now,
        expiresAt: now + UI_SURFACE_TTL_MS,
      },
    });
    if (!stored || stored.messageTs || stored.status !== 'pending_delivery') continue;
    const rendered = renderUiSurface(stored);
    const check = checkSlackBlocks(rendered.blocks, { text: rendered.text });
    if (!check.ok) {
      // The typed path still works; never post a card Slack would reject.
      console.error('[chickpea] host approval card failed the Block Kit check', { issues: check.issues.slice(0, 5) });
      await uiSurfaceRecord(state, { kind: 'close_surface', id: stored.id, status: 'failed', channelId: stored.channelId });
      continue;
    }
    const messageTs = await input.messenger.post(rendered).catch(() => undefined);
    if (messageTs) {
      await uiSurfaceRecord(state, { kind: 'bind_surface_message', id: stored.id, messageTs, channelId: stored.channelId });
    }
  }
}

/**
 * After Chickpea's front-desk reply offers a choice (several Agents, or one
 * the person has not used beside Chickpea), post the card the person picks
 * on. Like an approval card, its record is durable before the post and its id
 * derives from the turn, so a retried delivery never posts twice. The card
 * lives a day; every pick is checked again.
 */
export async function deliverAgentChoiceSurface(input: {
  turn: NormalizedSlackTurn;
  assignment: Pick<ResolvedAssignment, 'agent' | 'runtimeContract'>;
  turnJobId: string;
  state: SlackStateStore;
  messenger: UiSurfaceMessenger;
  options: HostAgentChoiceSpec['options'];
  now?: number;
}): Promise<void> {
  const { turn } = input;
  if (!input.state.executeUiSurface || input.options.length < 2) return;
  const state = input.state as SurfaceState;
  const spec = agentChoiceSpec(turn, input.options);
  if (!agentChoiceSpecFits(spec)) return;
  const now = input.now ?? Date.now();
  const stored = await uiSurfaceRecord(state, {
    kind: 'put_surface',
    record: {
      id: agentChoiceSurfaceId(turn.channelId, turn.messageTs),
      namespace: 'host',
      workspaceId: turn.workspaceId,
      channelId: turn.channelId,
      threadTs: turn.threadTs,
      conversationThreadTs: conversationThreadTs(turn, input.assignment.runtimeContract),
      conversationKind: 'im',
      agentId: input.assignment.agent.id,
      turnJobId: input.turnJobId,
      requesterUserId: turn.userId,
      spec,
      status: 'pending_delivery',
      createdAt: now,
      updatedAt: now,
      expiresAt: now + FRONT_DESK_CHOICE_TTL_MS,
    },
  });
  if (!stored || stored.messageTs || stored.status !== 'pending_delivery') return;
  const rendered = renderUiSurface(stored);
  const check = checkSlackBlocks(rendered.blocks, { text: rendered.text });
  if (!check.ok) {
    console.error('[chickpea] Agent choice card failed the Block Kit check', { issues: check.issues.slice(0, 5) });
    await uiSurfaceRecord(state, { kind: 'close_surface', id: stored.id, status: 'failed', channelId: stored.channelId });
    return;
  }
  const messageTs = await input.messenger.post(rendered).catch(() => undefined);
  if (messageTs) await uiSurfaceRecord(state, { kind: 'bind_surface_message', id: stored.id, messageTs, channelId: stored.channelId });
}

/**
 * Close the front desk's card for one message, if it is still open: the
 * person edited or deleted the message the card holds a copy of. Returns the
 * closed card for a redraw; a later pick says the choice expired.
 */
export async function closeAgentChoiceSurface(
  state: Pick<SlackStateStore, 'executeUiSurface'>,
  channelId: string,
  messageTs: string,
): Promise<UiSurfaceRecord | undefined> {
  // The card is only ever posted in a one-to-one DM.
  if (!state.executeUiSurface || !channelId.startsWith('D')) return undefined;
  const closed = await uiSurfaceRecord(state as SurfaceState, {
    kind: 'close_surface',
    id: agentChoiceSurfaceId(channelId, messageTs),
    status: 'expired',
    channelId,
  });
  return closed?.status === 'expired' ? closed : undefined;
}

/**
 * A typed answer settles the same approval its card offers: mark the card
 * answered (noting it was typed) and redraw it, so no live button remains.
 * The card is found by the approval it names anywhere in the channel: a DM's
 * approval can be typed at the top level while its card sits in a thread.
 */
export async function retireApprovalSurfacesForTypedAnswer(input: {
  state: SlackStateStore;
  messenger: Pick<UiSurfaceMessenger, 'update'>;
  scope: { workspaceId: string; channelId: string; agentId: string };
  match: { proposalId?: string; browserActionId?: string };
  resolution: Omit<UiSurfaceResolution, 'typed'>;
}): Promise<void> {
  if (!input.state.executeUiSurface) return;
  const state = input.state as SurfaceState;
  const open = await state.executeUiSurface({ kind: 'list_open_surfaces', scope: input.scope });
  if (open.kind !== 'surfaces') return;
  for (const surface of open.surfaces) {
    const spec = surface.spec;
    if (spec.kind !== 'approval') continue;
    const matches = spec.approval === 'workspace_change'
      ? spec.proposalId === input.match.proposalId
      : spec.browserActionId === input.match.browserActionId;
    if (!matches) continue;
    const resolved = await uiSurfaceRecord(state, {
      kind: 'resolve_surface',
      id: surface.id,
      resolution: { ...input.resolution, typed: true },
      channelId: input.scope.channelId,
    });
    await redrawUiSurface(input.messenger, resolved);
  }
}

/**
 * After the Agent's own answer is delivered: close the questions, forms and
 * next-step buttons its earlier replies in this thread left open (redrawn as
 * closed; link buttons stay), then post this turn's pending surface as its own
 * message under the answer and bind it. Records exist before the post and are
 * keyed by the turn, so a retried delivery never posts twice. Earlier cards
 * stay open: a person approves one, the Agent confirms, they approve the next.
 */
export async function deliverInteractiveSurfaces(input: {
  turn: Pick<NormalizedSlackTurn, 'workspaceId' | 'channelId' | 'threadTs'>;
  agentId: string;
  turnJobId: string;
  state: SlackStateStore;
  messenger: UiSurfaceMessenger;
  /** The delivered answer text; a question it already states is not repeated. */
  answerText: string;
  /**
   * The surfaces to post, as stored, where the turn holds more than this
   * message's: one post of a scheduled run that makes several. A listing by
   * turn is capped, and would act on the other posts' too.
   */
  own?: readonly UiSurfaceRecord[];
}): Promise<void> {
  if (!input.state.executeUiSurface) return;
  const state = input.state as SurfaceState;
  const superseding = state.executeUiSurface({
    kind: 'supersede_surfaces',
    scope: {
      workspaceId: input.turn.workspaceId,
      channelId: input.turn.channelId,
      threadTs: input.turn.threadTs,
      agentId: input.agentId,
    },
    exceptTurnJobId: input.turnJobId,
    kinds: ['question', 'form', 'actions'],
  });
  // The supersede spares this turn's own surfaces, so they are read beside it.
  const { channelId } = input.turn;
  const listing: Promise<readonly UiSurfaceRecord[]> = input.own
    ? Promise.resolve(input.own)
    : state.executeUiSurface({ kind: 'list_turn_surfaces', turnJobId: input.turnJobId, channelId })
      .then((listed) => listed.kind === 'surfaces' ? listed.surfaces : []);
  listing.catch(() => undefined);
  const superseded = await superseding;
  if (superseded.kind === 'surfaces') {
    for (const surface of superseded.surfaces) await redrawUiSurface(input.messenger, surface);
  }
  for (const surface of await listing) {
    if (surface.namespace !== 'ui' || surface.status !== 'pending_delivery' || surface.messageTs ||
        isInMessageSurface(surface.spec)) continue;
    if (surface.threadTs !== input.turn.threadTs || surface.channelId !== channelId) {
      await uiSurfaceRecord(state, { kind: 'close_surface', id: surface.id, status: 'failed', channelId });
      continue;
    }
    const restated = surface.spec.kind === 'question' &&
      input.answerText.trim() === surface.spec.question.question;
    const rendered = renderUiSurface(surface, { withHeader: !restated });
    const check = checkSlackBlocks(rendered.blocks, { text: rendered.text });
    if (!check.ok) {
      // The answer already stands on its own; never post a card Slack would reject.
      console.error('[chickpea] interactive card failed the Block Kit check', { issues: check.issues.slice(0, 5) });
      await uiSurfaceRecord(state, { kind: 'close_surface', id: surface.id, status: 'failed', channelId });
      continue;
    }
    const messageTs = await input.messenger.post(rendered).catch((error: unknown) => {
      // Nothing retries it, and the answer stands without it.
      const code = slackCode(slackPlatformErrorCode(error));
      console.warn('[chickpea] an interactive card was not posted', JSON.stringify({
        code: code === 'unknown' ? errorKind(error) : code,
      }));
      return undefined;
    });
    if (messageTs) await uiSurfaceRecord(state, { kind: 'bind_surface_message', id: surface.id, messageTs, channelId });
  }
}

/** Surfaces a turn recorded but will not deliver (its answer was replaced). */
export async function abandonTurnSurfaces(state: SlackStateStore, turnJobId: string, channelId: string): Promise<void> {
  if (!state.executeUiSurface) return;
  const own = await state.executeUiSurface({ kind: 'list_turn_surfaces', turnJobId, channelId });
  if (own.kind !== 'surfaces') return;
  for (const surface of own.surfaces) {
    if (surface.namespace === 'ui' && surface.status === 'pending_delivery') {
      await state.executeUiSurface({ kind: 'close_surface', id: surface.id, status: 'failed', channelId });
    }
  }
}

/**
 * The display components the answer carries. A fresh result's components are
 * stored first (one slot each, in order), so a retried delivery that replays
 * the settled answer renders the same ones; a replay reads them back.
 */
export async function prepareDisplaySurfaces(input: {
  state: SlackStateStore;
  turn: Pick<NormalizedSlackTurn, 'workspaceId' | 'channelId' | 'threadTs' | 'userId' | 'source' | 'channelType'>;
  agentId: string;
  turnJobId: string;
  /** This attempt's components; undefined when replaying a settled answer. */
  fresh?: readonly DisplaySurfaceSpec[];
  now?: number;
}): Promise<UiSurfaceRecord[]> {
  if (!input.state.executeUiSurface) return [];
  const state = input.state as SurfaceState;
  const now = input.now ?? Date.now();
  const ids = new Set<string>();
  if (input.fresh) {
    for (const [index, spec] of input.fresh.entries()) {
      const id = displaySurfaceId(input.turnJobId, index);
      ids.add(id);
      await uiSurfaceRecord(state, {
        kind: 'put_surface',
        record: {
          id,
          namespace: 'ui',
          workspaceId: input.turn.workspaceId,
          channelId: input.turn.channelId,
          threadTs: input.turn.threadTs,
          conversationThreadTs: input.turn.threadTs,
          conversationKind: slackConversationKind(input.turn) === 'im' ? 'im' : 'channel',
          agentId: input.agentId,
          turnJobId: input.turnJobId,
          requesterUserId: input.turn.userId,
          spec,
          status: 'pending_delivery',
          // Slots keep call order: listing sorts by creation time.
          createdAt: now + index,
          updatedAt: now,
          expiresAt: now + UI_SURFACE_TTL_MS,
        },
      });
    }
  }
  const { channelId } = input.turn;
  const listed = await state.executeUiSurface({ kind: 'list_turn_surfaces', turnJobId: input.turnJobId, channelId });
  const surfaces = (listed.kind === 'surfaces' ? listed.surfaces : []).filter((surface) => isDisplaySurface(surface.spec));
  const extras = input.fresh
    ? surfaces.filter((surface) => !ids.has(surface.id) && surface.status === 'pending_delivery')
    : [];
  for (const surface of extras) {
    await state.executeUiSurface({ kind: 'close_surface', id: surface.id, status: 'failed', channelId });
  }
  return surfaces.filter((surface) =>
    !extras.includes(surface) && (surface.status === 'pending_delivery' || surface.status === 'open'));
}

/**
 * Compile stored display components for the answer's closing. Each one must
 * pass the Block Kit checker on its own; one that does not is left out and the
 * prose still stands.
 */
export function renderDisplayComponents(records: readonly UiSurfaceRecord[]): RenderedSlackComponents | undefined {
  const blocks: Array<Record<string, unknown>> = [];
  const fallback: string[] = [];
  for (const record of records) {
    const spec = record.spec;
    if (!isDisplaySurface(spec)) continue;
    const rendered = spec.kind === 'cards'
      ? renderCardSet(record)
      : spec.kind === 'chart' ? renderChart(spec.chart) : renderDetails(spec.details);
    const check = checkSlackBlocks(rendered.blocks);
    if (!check.ok) {
      console.error('[chickpea] display component failed the Block Kit check', {
        kind: spec.kind, issues: check.issues.slice(0, 5),
      });
      continue;
    }
    blocks.push(...rendered.blocks);
    fallback.push(rendered.fallbackText);
  }
  return blocks.length ? { blocks, fallbackText: fallback.join('\n\n') } : undefined;
}

/** After the answer is delivered, its display components are open for card clicks. */
export async function markDisplaySurfacesDelivered(
  state: SlackStateStore,
  records: readonly UiSurfaceRecord[],
): Promise<void> {
  if (!state.executeUiSurface) return;
  for (const record of records) {
    if (record.status === 'pending_delivery') {
      await state.executeUiSurface({ kind: 'open_surface', id: record.id, channelId: record.channelId });
    }
  }
}
