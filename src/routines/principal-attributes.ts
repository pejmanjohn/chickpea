/**
 * The host facts a scheduled run's Slack principal carries, which the model
 * cannot write. Loaded with import() when an occurrence with a runs-as member
 * first dispatches, so Worker startup does not load it.
 */
import { serializeNamedPeople, slackUserMentions } from '../slack/requested-conversations/people.ts';
import { isUiResponseEventId } from '../slack/requester-text-source.ts';
import { collectAdmittedSlackListIds, serializeAdmittedSlackListIds } from '../slack/lists/admission.ts';
import type { PreparedRoutinePrompt } from './prompt.ts';
import type { RoutineRuntimeAccess } from './runtime.ts';
import { ROUTINE_SCHEDULE_SIGNAL_ATTRIBUTE_MAX_LENGTH } from './schedule-signal.ts';
import type {
  RoutineAgentDispatchEnvelopeV2,
  RoutineDefinition,
  RoutineRequestProvenance,
  RoutineRevision,
  RoutineRun,
  RoutineSaveSurface,
  RoutineStore,
} from './types.ts';

/**
 * Host facts a scheduled run's Slack principal needs that the model cannot
 * write: when the occurrence started, the Lists it may write, the bot it
 * speaks as, its timezone, and the people its runs-as member named. They
 * travel as schedule signal attributes, which an older Agent build ignores;
 * an envelope without them runs with no Slack tools.
 */
export type RoutinePrincipalAttributes = Pick<
  RoutineAgentDispatchEnvelopeV2['message']['attributes'],
  'startedAt' | 'admittedListIds' | 'speakerBotUserId' | 'requesterTimezone' | 'namedPeople'
>;

export async function routinePrincipalAttributes(
  store: RoutineStore,
  run: RoutineRun,
  routine: RoutineDefinition,
  access: RoutineRuntimeAccess,
  prompt: PreparedRoutinePrompt,
  startedAt: number,
): Promise<RoutinePrincipalAttributes> {
  const speaker = access.speaker?.kind === 'own_bot' ? { speakerBotUserId: access.speaker.botUserId } : {};
  // The model reads every attribute, and an event run may write no List and
  // name nobody, so it is not told what the person who saved it typed.
  if (run.triggerSource === 'event') return { startedAt: String(startedAt), ...speaker, requesterTimezone: routine.timezone };
  const revisions = await store.listRevisions(routine.id);
  // After a take-over, what the previous member typed and named counts for
  // nothing until the new runs-as member saves the task themselves.
  const save = runsAsMemberSave(revisions, run, routine, access);
  // Controls carry a save's provenance forward, so the run's revision has its save's.
  // A revision that cannot be read names nobody and admits nothing it typed.
  const runRevision = save && revisions.find((revision) => revision.version === run.routineVersion);
  const provenance = runRevision?.provenance;
  const typed = provenance && typedRequest(provenance) ? provenance : undefined;
  const keptFrom = save?.saveSurface === 'slack' && typed
    ? requestsTaskKeptFrom(revisions, typed, save.version, access)
    : [];
  const taskText = run.revision?.taskText ?? '';
  const savedThread = routine.destination.threadTs;
  const admitted = collectAdmittedSlackListIds({
    workspaceId: routine.workspaceId,
    // The model may drop a link when it writes the saved task, so the requests the person typed count too.
    currentText: [taskText, typed?.requestText, ...keptFrom].filter(Boolean).join('\n'),
    // A run that posts a new message has no thread whose history could name a List.
    activeRootTs: savedThread ?? '',
    contextMessages: save && savedThread ? prompt.context?.messages ?? [] : [],
    instructions: access.config.instructions,
    memoryPromptBlock: prompt.memoryPromptBlock,
    agentId: access.config.agentId,
  });
  const admittedListIds = scheduleListIdsAttribute(admitted);
  const namedPeople = save && runRevision
    ? scheduleNamedPeople(taskText, save.saveSurface, typed, keptFrom)
    : undefined;
  return {
    startedAt: String(startedAt),
    ...(admittedListIds ? { admittedListIds } : {}),
    ...speaker,
    requesterTimezone: routine.timezone,
    ...(namedPeople ? { namedPeople: serializeNamedPeople(namedPeople) } : {}),
  };
}

/**
 * The routine's last save, when the run executes it and the runs-as member
 * made it. A take-over moves the runs-as member and keeps the task the
 * previous member saved.
 */
function runsAsMemberSave(
  revisions: readonly RoutineRevision[],
  run: RoutineRun,
  routine: RoutineDefinition,
  access: RoutineRuntimeAccess,
): RoutineRevision | undefined {
  const bound = routine.authorityBindingVersion;
  if (bound === undefined || bound > run.routineVersion) return undefined;
  const save = revisions.find((revision) => revision.version === bound);
  return save && savedByRunsAs(save, access) ? save : undefined;
}

/** Saves name their member by Chickpea user, and older Slack saves by Slack user. */
function savedByRunsAs(revision: RoutineRevision, access: RoutineRuntimeAccess): boolean {
  return revision.actorId != null &&
    (revision.actorId === access.actorUserId || revision.actorId === access.actorSlackUserId);
}

type TypedRequest = RoutineRequestProvenance & { requestText: string };

/** A request a person typed and that is still kept. A click's request text is the host's. */
function typedRequest(provenance: RoutineRequestProvenance): provenance is TypedRequest {
  return provenance.requestText !== null && !isUiResponseEventId(provenance.eventId);
}

/**
 * The typed requests whose task an edit kept. Such an edit records only its
 * own words ("move it to 10am"), so each earlier request the task came from
 * counts too, back while the runs-as member typed it in Slack. A save by
 * another member (a take-over) or from elsewhere, or a request nobody typed,
 * ends the walk.
 */
function requestsTaskKeptFrom(
  revisions: readonly RoutineRevision[],
  from: TypedRequest,
  fromVersion: number,
  access: RoutineRuntimeAccess,
): string[] {
  const texts: string[] = [];
  let request = from;
  let below = fromVersion;
  while (request.authoritySource === 'previous_revision' && request.sourceRoutineVersion !== null) {
    const kept = saveOfRequestAt(revisions, request.sourceRoutineVersion);
    if (!kept || kept.version >= below || kept.saveSurface !== 'slack' || !savedByRunsAs(kept, access) ||
        !kept.provenance || !typedRequest(kept.provenance)) break;
    texts.push(kept.provenance.requestText);
    request = kept.provenance;
    below = kept.version;
  }
  return texts;
}

/**
 * The save whose task and request the revision at `version` carries. A
 * control copies its save's request and records no surface, so that save is
 * the last one at or below `version` to hold the request. One message can
 * save twice, so an earlier save may hold the same request for another task.
 */
function saveOfRequestAt(revisions: readonly RoutineRevision[], version: number): RoutineRevision | undefined {
  const eventId = revisions.find((revision) => revision.version === version)?.provenance?.eventId;
  return eventId === undefined ? undefined : revisions.findLast((revision) =>
    revision.version <= version && revision.saveSurface !== undefined && revision.provenance?.eventId === eventId);
}

/**
 * The people the runs-as member named for this schedule, whom a group DM or
 * new channel may include. An MCP or Admin save's task is the member's own
 * text. A Slack save's task is the model's reading of their request, so an
 * @-mention in it counts only if they typed it too, in that request or in
 * one whose task it kept (`keptFrom`). A Slack save with no typed request on
 * record names nobody (a retry no longer carries it; a click's text is the
 * host's), and so does a save from before saves recorded where they were made.
 */
function scheduleNamedPeople(
  taskText: string,
  surface: RoutineSaveSurface | undefined,
  typed: TypedRequest | undefined,
  keptFrom: readonly string[],
): string[] | undefined {
  if (surface === 'mcp' || surface === 'admin') return slackUserMentions(taskText);
  if (surface !== 'slack' || !typed) return undefined;
  const typedPeople = new Set([typed.requestText, ...keptFrom].flatMap((text) => slackUserMentions(text)));
  return slackUserMentions(taskText).filter((id) => typedPeople.has(id));
}

/** As many admitted List IDs as one schedule signal attribute holds. */
function scheduleListIdsAttribute(ids: readonly string[]): string | undefined {
  for (let count = ids.length; count > 0; count -= 1) {
    const serialized = serializeAdmittedSlackListIds(ids.slice(0, count));
    if (serialized && serialized.length <= ROUTINE_SCHEDULE_SIGNAL_ATTRIBUTE_MAX_LENGTH) return serialized;
  }
  return undefined;
}
