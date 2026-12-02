import type { ConfigStore } from '../config/store.ts';
import type { CustomAgentConfig } from '../config/types.ts';
import type { SlackStateStore } from '../slack/claim-store.ts';
import { renderSlackReplyTable, type RenderedSlackReplyExtras } from '../slack/reply-continuations.ts';
import { routineOccurrenceRunKey } from './schedule-signal.ts';
import { parseSlackTablePresentations, SLACK_TABLE_PRESENTATION_DATA_NAME } from '../slack/table-presentation.ts';
import { cardHasRequests } from '../slack/ui/card-set.ts';
import { parseDisplayComponents, SLACK_DISPLAY_COMPONENTS_DATA_NAME } from '../slack/ui/display-tools.ts';
import { deliverInteractiveSurfaces, renderDisplayComponents, type UiSurfaceMessenger } from '../slack/ui/host-surfaces.ts';
import {
  INTERACTIVE_SURFACE_SLOT,
  parseScheduledSurface,
  SLACK_SCHEDULED_SURFACE_DATA_NAME,
} from '../slack/ui/interactive-tools.ts';
import {
  displaySurfaceId,
  isDisplaySurface,
  UI_SURFACE_TTL_MS,
  uiSurfaceId,
  type UiSurfaceRecord,
  type UiSurfaceSpec,
} from '../slack/ui/surface.ts';
import type { RoutineDefinition, RoutineResultComponentsV1, RoutineRun } from './types.ts';

/** The components a scheduled run recorded beside its result, validated again; undefined when it recorded none. */
export function routineResultComponents(
  data: Readonly<Record<string, readonly unknown[] | undefined>>,
): RoutineResultComponentsV1 | undefined {
  const display = parseDisplayComponents(data[SLACK_DISPLAY_COMPONENTS_DATA_NAME]);
  let table;
  try {
    table = parseSlackTablePresentations(data[SLACK_TABLE_PRESENTATION_DATA_NAME])[0];
  } catch {
    // The post stands on its text without a table Slack would not take.
  }
  const interactive = parseScheduledSurface(data[SLACK_SCHEDULED_SURFACE_DATA_NAME]);
  if (!display.length && !table && !interactive) return undefined;
  return {
    ...(display.length ? { display } : {}),
    ...(table ? { table } : {}),
    ...(interactive ? { interactive } : {}),
  };
}

type RoutinePlace = Pick<RoutineDefinition, 'workspaceId' | 'channelId' | 'destination'>;

/** A scheduled post's components, compiled before it is posted. */
export interface RoutinePostComponents {
  /** The table and display blocks that ride in the post, with their text fallback. */
  extras?: RenderedSlackReplyExtras;
  /** Every surface the post carries or posts under it; its thread is set once the post exists. */
  surfaces: UiSurfaceRecord[];
}

/**
 * Compile the components a scheduled post carries, under the ids their
 * surfaces take once it exists. Each display component must pass the Block
 * Kit check on its own; one that does not is left out and the post stands
 * without it. A post with files carries their links instead of display
 * blocks, as a reply does, so its display components keep only their text.
 */
export function prepareRoutinePostComponents(input: {
  components: RoutineResultComponentsV1;
  run: Pick<RoutineRun, 'id'>;
  routine: RoutinePlace;
  agentId: string;
  /** The runs-as member's Slack user: a requester-only question waits for them. */
  requesterUserId: string;
  message: string;
  withFiles: boolean;
  now: number;
}): RoutinePostComponents {
  const runKey = routineOccurrenceRunKey(input.run.id);
  const record = (id: string, spec: UiSurfaceSpec, createdAt: number): UiSurfaceRecord => ({
    id,
    namespace: 'ui',
    workspaceId: input.routine.workspaceId,
    channelId: input.routine.channelId,
    threadTs: '',
    conversationThreadTs: '',
    conversationKind: input.routine.destination.kind === 'direct_thread' ? 'im' : 'channel',
    agentId: input.agentId,
    turnJobId: runKey,
    requesterUserId: input.requesterUserId,
    spec,
    status: 'pending_delivery',
    createdAt,
    updatedAt: input.now,
    expiresAt: input.now + UI_SURFACE_TTL_MS,
  });
  const display = (input.components.display ?? []).flatMap((spec, index) => {
    // Slots keep call order: listing sorts by creation time.
    const surface = record(displaySurfaceId(runKey, index), spec, input.now + index);
    const rendered = renderDisplayComponents([surface]);
    return rendered ? [{ surface, rendered }] : [];
  });
  const extras = renderSlackReplyTable({
    ...(input.components.table ? { table: input.components.table } : {}),
    ...(display.length
      ? {
          components: {
            blocks: display.flatMap(({ rendered }) => rendered.blocks),
            fallbackText: display.map(({ rendered }) => rendered.fallbackText).join('\n\n'),
          },
        }
      : {}),
  }, input.message);
  const interactive = input.components.interactive;
  return {
    ...(extras ? { extras } : {}),
    surfaces: [
      ...(input.withFiles ? [] : display.map(({ surface }) => surface)),
      ...(interactive ? [record(uiSurfaceId(runKey, INTERACTIVE_SURFACE_SLOT), interactive, input.now)] : []),
    ],
  };
}

/** Whether a press on the surface comes back as a turn: a question, a form, or a button that opens no link. */
function takesPresses(spec: UiSurfaceSpec): boolean {
  switch (spec.kind) {
    case 'question':
    case 'form':
      return true;
    case 'actions':
      return spec.actions.actions.some((action) => !action.url);
    case 'cards':
      return spec.cards.cards.some(cardHasRequests);
    default:
      return false;
  }
}

/**
 * Once the scheduled post exists, record its surfaces in its thread: the
 * post's own for a top-level post, else the saved thread. The occurrence
 * owns them, and a requester-only question waits for the runs-as member.
 * Display components are bound to the post they ride in. A top-level
 * Channel post with a control a press comes back from (takesPresses) has
 * its thread routed to the Agent, so a click there, or a reply typed in it,
 * reaches the Agent as any message in its thread does; any other post
 * leaves its thread alone, as a post with no components does. The
 * interactive surface then posts under the post, as a reply's does.
 * Never throws: the post already stands.
 */
export async function recordRoutinePostSurfaces(input: {
  state: SlackStateStore;
  routes?: Pick<ConfigStore, 'putAgentThreadRoute'>;
  run: Pick<RoutineRun, 'id'>;
  routine: RoutinePlace;
  agent: Pick<CustomAgentConfig, 'id' | 'revision' | 'configurationGeneration'>;
  surfaces: readonly UiSurfaceRecord[];
  messageTs: string;
  /** The report date's post this one replied under, whose thread it is in. */
  threadTs?: string;
  /** Posts and edits in the post's thread as the bot and persona that posted it. */
  messenger: (threadTs: string) => UiSurfaceMessenger;
  answerText: string;
}): Promise<void> {
  const { state } = input;
  if (!state.executeUiSurface) return;
  const { workspaceId, channelId, destination } = input.routine;
  const threadTs = destination.threadTs ?? input.threadTs ?? input.messageTs;
  try {
    for (const surface of input.surfaces) {
      await state.executeUiSurface({ kind: 'put_surface', record: { ...surface, threadTs, conversationThreadTs: threadTs } });
      if (isDisplaySurface(surface.spec)) {
        await state.executeUiSurface({ kind: 'bind_surface_message', id: surface.id, messageTs: input.messageTs });
      }
    }
    if (destination.kind === 'channel' && !destination.threadTs && input.surfaces.some(({ spec }) => takesPresses(spec))) {
      await input.routes?.putAgentThreadRoute({
        workspaceId,
        channelId,
        threadTs,
        agentId: input.agent.id,
        agentGeneration: input.agent.configurationGeneration ?? input.agent.revision,
        ownerIncarnation: 1,
      }, 0);
    }
    await deliverInteractiveSurfaces({
      turn: { workspaceId, channelId, threadTs },
      agentId: input.agent.id,
      turnJobId: routineOccurrenceRunKey(input.run.id),
      state,
      messenger: input.messenger(threadTs),
      answerText: input.answerText,
    });
  } catch (error) {
    console.warn('[chickpea] scheduled post surfaces were not recorded', JSON.stringify({
      errorName: error instanceof Error ? error.name : 'unknown',
    }));
  }
}
