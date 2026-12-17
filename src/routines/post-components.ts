import type { CustomAgentConfig } from '../config/types.ts';
import type { SlackStateStore } from '../slack/claim-store.ts';
import { renderSlackReplyTable, type RenderedSlackReplyExtras } from '../slack/reply-continuations.ts';
import { routineOccurrenceRunKey } from './schedule-signal.ts';
import { parseSlackTablePresentations, SLACK_TABLE_PRESENTATION_DATA_NAME } from '../slack/table-presentation.ts';
import { MAX_DISPLAY_COMPONENTS, parseDisplayComponents, SLACK_DISPLAY_COMPONENTS_DATA_NAME } from '../slack/ui/display-tools.ts';
import { deliverInteractiveSurfaces, renderDisplayComponents, type UiSurfaceMessenger } from '../slack/ui/host-surfaces.ts';
import {
  INTERACTIVE_SURFACE_SLOT,
  parseScheduledSurface,
  SLACK_SCHEDULED_SURFACE_DATA_NAME,
} from '../slack/ui/interactive-tools.ts';
import {
  displaySurfaceId,
  isDisplaySurface,
  postSurfaceSlot,
  UI_SURFACE_TTL_MS,
  uiSurfaceId,
  type UiSurfaceRecord,
  type UiSurfaceSpec,
} from '../slack/ui/surface.ts';
import type { ComponentPost } from '../slack/ui/presentation-tools.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import type { RoutineDefinition, RoutineResultComponentsV1, RoutineRun } from './types.ts';

type RunData = Readonly<Record<string, readonly unknown[] | undefined>>;

/** The components a scheduled run recorded beside its result for one of its posts, validated again; undefined when it recorded none. */
export function routineResultComponents(data: RunData, post: ComponentPost = 1): RoutineResultComponentsV1 | undefined {
  const display = parseDisplayComponents(data[SLACK_DISPLAY_COMPONENTS_DATA_NAME], post);
  let table;
  try {
    table = parseSlackTablePresentations(data[SLACK_TABLE_PRESENTATION_DATA_NAME], post)[0];
  } catch {
    // The post stands on its text without a table Slack would not take.
  }
  const interactive = parseScheduledSurface(data[SLACK_SCHEDULED_SURFACE_DATA_NAME], post);
  if (!display.length && !table && !interactive) return undefined;
  return {
    ...(display.length ? { display } : {}),
    ...(table ? { table } : {}),
    ...(interactive ? { interactive } : {}),
  };
}

/**
 * The components a run recorded, on the posts its result makes. `posts` are
 * the post numbers the run gave that remain once blank ones are dropped, in
 * order, so a component goes with the post it named wherever that post now
 * falls. A component on a blank post, or on a post the result did not
 * return, is dropped.
 */
export function placeRoutineResultComponents(data: RunData, posts: readonly ComponentPost[]): {
  components?: RoutineResultComponentsV1;
  moreComponents?: Array<RoutineResultComponentsV1 | null>;
} {
  const named = Array.from({ length: ROUTINE_LIMITS.maxPostsPerRun }, (_, index) => routineResultComponents(data, index + 1));
  const [first, ...more] = posts.map((post) => named[post - 1] ?? null);
  while (more.length && more.at(-1) === null) more.pop();
  const dropped = named.filter((components, index) => components && !posts.includes(index + 1)).length;
  if (dropped) {
    console.warn('[chickpea] scheduled post components named a post the result does not make', JSON.stringify({
      dropped, posts: posts.length,
    }));
  }
  return {
    ...(first ? { components: first } : {}),
    ...(more.length ? { moreComponents: more } : {}),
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
  /** Which of the run's posts carries them, from 1. */
  post?: number;
}): RoutinePostComponents {
  const runKey = routineOccurrenceRunKey(input.run.id);
  const post = input.post ?? 1;
  // Listing sorts by creation time, so a later post's components list after an earlier post's.
  const at = input.now + (post - 1) * MAX_DISPLAY_COMPONENTS;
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
    const surface = record(displaySurfaceId(runKey, index, post), spec, at + index);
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
      ...(interactive ? [record(uiSurfaceId(runKey, postSurfaceSlot(post, INTERACTIVE_SURFACE_SLOT)), interactive, at)] : []),
    ],
  };
}

/**
 * Once the scheduled post exists, record its surfaces in its thread: the
 * post's own for a top-level post, else the saved thread. The occurrence
 * owns them, and a requester-only question waits for the runs-as member.
 * Display components are bound to the post they ride in. The interactive
 * surface then posts under the post, as a reply's does.
 * Never throws: the post already stands.
 */
export async function recordRoutinePostSurfaces(input: {
  state: SlackStateStore;
  run: Pick<RoutineRun, 'id'>;
  routine: RoutinePlace;
  agent: Pick<CustomAgentConfig, 'id'>;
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
    // The run's other posts keep theirs under the same turn, so this post's are handed on as stored here.
    const own: UiSurfaceRecord[] = [];
    for (const surface of input.surfaces) {
      const stored = await state.executeUiSurface({ kind: 'put_surface', record: { ...surface, threadTs, conversationThreadTs: threadTs } });
      if (isDisplaySurface(surface.spec)) {
        await state.executeUiSurface({ kind: 'bind_surface_message', id: surface.id, messageTs: input.messageTs });
      } else if (stored.kind === 'surface' && stored.surface) {
        own.push(stored.surface);
      }
    }
    await deliverInteractiveSurfaces({
      turn: { workspaceId, channelId, threadTs },
      agentId: input.agent.id,
      turnJobId: routineOccurrenceRunKey(input.run.id),
      state,
      messenger: input.messenger(threadTs),
      answerText: input.answerText,
      own,
    });
  } catch (error) {
    console.warn('[chickpea] scheduled post surfaces were not recorded', JSON.stringify({
      errorName: error instanceof Error ? error.name : 'unknown',
    }));
  }
}
