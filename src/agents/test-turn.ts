'use agent';

import '../observability/flue-console.ts';
import { useDataWriter, useDelivery, useInitialData, useInstruction, useTool, type AgentProps } from '@flue/runtime';
import * as v from 'valibot';

import { parseRuntimePlanV2, type RuntimePlanV2 } from './runtime-plan.ts';
import { practiceCodeAccess, practiceCodeSentence, practiceOffList, type PracticeCodeAccess } from './practice-code-framing.ts';
import { PART_SEPARATOR, slackAgentKind, slackSystemBaseParts, type SlackSystemPart } from './shared-prefix-layout.ts';
import { resolveAgentPlatformEnv, useRuntimePlanAgent } from './slack-thread.ts';
import { eventRunSlackMount, slackRunListToolNames, useSlackRunCapabilities, useSlackRunComponents } from './slack-run-capabilities.ts';
import { eventRunPlanAllowed } from './routine-execution-data.ts';
import { useRoutineResult } from './routine-result.ts';
import { creationPlanAgentExtension } from './cloudflare-extension.ts';
import { CHICKPEA_SUBMISSION_DURABILITY } from './submission-durability.ts';
import { MAX_MEMORY_BLOCK_BYTES } from './turn-input.ts';
import type { AgentKind } from '../config/types.ts';
import { MANAGED_CONNECTOR_CATALOG, practiceUse } from '../connections/catalog/index.ts';
import { practicePrincipal } from '../slack/run-principal.ts';
import { SLACK_TABLE_PRESENTATION_DATA_NAME, SlackTablePresentationPartSchema } from '../slack/table-presentation.ts';
import type { CapturedCardStore } from '../slack/ui/captured-card-store.ts';
import { parseCapturedSurfaces, SLACK_CAPTURED_SURFACES_DATA_NAME } from '../slack/ui/captured-surfaces.ts';
import { createUpdateCardTool } from '../slack/ui/card-outcome-tool.ts';
import { SLACK_DISPLAY_COMPONENTS_DATA_NAME, SlackDisplayComponentsSchema } from '../slack/ui/display-tools.ts';
import { SLACK_SCHEDULED_SURFACE_DATA_NAME, SlackScheduledSurfaceSchema } from '../slack/ui/interactive-tools.ts';
import { ROUTINE_LIMITS } from '../routines/limits.ts';
import { ADVISORY_MEMORY_FINAL_CHECK } from '../slack/web-client-context.ts';
import { requestTokens } from '../web/page.ts';
import { useWebTurn } from '../web/turn.ts';

const TestTurnDataSchema = v.strictObject({
  runtimePlan: v.unknown(),
  memoryBlock: v.optional(v.pipe(v.string(), v.minLength(1), v.maxBytes(MAX_MEMORY_BLOCK_BYTES))),
  requester: v.strictObject({
    name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
    timezone: v.pipe(v.string(), v.check(knownTimezone, 'unknown timezone')),
    askedAt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  }),
  /** Set by the state store alone: the message quotes earlier turns of the practice conversation. */
  quotesEarlierTurns: v.optional(v.literal(true)),
  /**
   * The caller as admission found them in Slack (practiceSlackFacts), so the
   * run reads Slack as them. A run admitted before practice read Slack has none.
   */
  slack: v.optional(v.strictObject({
    userId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
    admittedListIds: v.optional(v.pipe(v.array(v.pipe(v.string(), v.regex(/^F[A-Z0-9]{1,64}$/))), v.minLength(1), v.maxLength(16))),
    speakerBotUserId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(256))),
  })),
  /** A schedule's or a trigger's preview: its framing, and its real run's end. */
  routine: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(8_000))),
  /**
   * How many events the prompt holds: a trigger's preview, which may use what
   * its real run may and no more. A release that does not know it refuses these
   * data, as it does a real run's.
   */
  events: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(ROUTINE_LIMITS.eventsPerRun))),
  /**
   * Set by the state store alone: the conversation's components as surfaces,
   * a press applied, so update_card can show an outcome on one of its cards.
   */
  captured: v.optional(v.array(v.unknown())),
});

export type TestTurnInitialData = Omit<v.InferOutput<typeof TestTurnDataSchema>, 'runtimePlan'> & {
  runtimePlan: RuntimePlanV2;
};

export function parseTestTurnInitialData(value: unknown): TestTurnInitialData {
  const data = v.parse(TestTurnDataSchema, value);
  const runtimePlan = parseRuntimePlanV2(data.runtimePlan);
  if (runtimePlan.conversation.surface !== 'test') throw new Error('A test run needs a test run plan.');
  if (data.events && (!data.routine || data.slack || data.memoryBlock || data.captured || data.quotesEarlierTurns || !eventRunPlanAllowed(runtimePlan))) {
    throw new Error('A trigger\'s preview cannot use what its real run may not.');
  }
  return { ...data, runtimePlan };
}

/** One read-only practice run of an Agent on a question, as the caller, posting nowhere. */
export function ChickpeaTestTurn({ id }: AgentProps) {
  const data = parseTestTurnInitialData(useInitialData());
  const { runtimePlan: plan, requester, slack, routine, events, captured } = data;
  const principal = slack && practicePrincipal(plan, slack, requester, `practice:${id}`);
  const webTurn = useWebTurn(id);
  // The conversation's earlier components, which this turn carries on and whose cards it can settle.
  const writeCaptured = useDataWriter(SLACK_CAPTURED_SURFACES_DATA_NAME, { schema: v.array(v.unknown()) });
  const carried = parseCapturedSurfaces([captured ?? []]);
  const hasCards = carried.some(({ spec }) => spec.kind === 'cards');
  let cardSets: CapturedCardStore | undefined;
  const cardStore = async () => cardSets ??= new (await import('../slack/ui/captured-card-store.ts')).CapturedCardStore(carried, writeCaptured);
  // What the answer would carry in Slack, captured as a scheduled run's result carries it: shown to the caller, posted nowhere.
  const writeTable = useDataWriter(SLACK_TABLE_PRESENTATION_DATA_NAME, { schema: SlackTablePresentationPartSchema });
  const writeDisplay = useDataWriter(SLACK_DISPLAY_COMPONENTS_DATA_NAME, { schema: SlackDisplayComponentsSchema });
  const writeSurface = useDataWriter(SLACK_SCHEDULED_SURFACE_DATA_NAME, { schema: SlackScheduledSurfaceSchema });
  useInstruction(plan.instructions);
  useRuntimePlanAgent(plan, id, {
    responseMetadataModel: plan.model,
    artifactToolsDisabled: true,
    instructionsInSystemBase: true,
    // A model wrote the ask, so none of its URLs counts as typed by a person.
    web: { turn: webTurn, request: { typed: [], tokens: requestTokens(useDelivery().body) } },
    // Slack's read families, read as the caller; its system base leaves out their guidance.
    ...(events
      ? eventRunSlackMount(plan, { table: writeTable, display: writeDisplay }, resolveAgentPlatformEnv)
      : principal
      ? {
          slackCapabilities: { slackListToolNames: slackRunListToolNames(principal.origin), workspaceManagementMounted: false },
          mountBeforeTenantTools: () => {
            useSlackRunCapabilities(plan, principal, {
              resolveEnv: resolveAgentPlatformEnv, pageRead: webTurn.pageRead, familyGuidance: true,
            });
            useSlackRunComponents(plan, principal, {
              table: writeTable, display: writeDisplay, scheduledSurface: writeSurface, practiceUpdateCard: hasCards,
              // A preview's result can make several posts, as its scheduled run's can.
              ...(routine ? { posts: true } : {}),
            }, resolveAgentPlatformEnv);
            if (hasCards) {
              // The outcome shows on the captured card, as a redraw would show it in Slack.
              useTool(createUpdateCardTool({
                store: cardStore,
                scope: { workspaceId: plan.conversation.workspaceId, channelId: plan.conversation.channelId, threadTs: '', agentId: plan.agentId },
                redraw: async () => true,
              }));
            }
          },
        }
      : {}),
  });
  const closing = testTurnInstructions(data);
  if (closing.memory) useInstruction(closing.memory);
  if (routine) useRoutineResult();
  useInstruction(closing.framing);
  if (runsChecks(plan)) useInstruction(CHECKED_CHANGES_FRAMING);
  if (hasCards) useInstruction(PRESSED_CARD_FRAMING);
  return testTurnSystemBase(slackAgentKind(plan.agentId));
}

export function testTurnInstructions(data: TestTurnInitialData, tools: 'standard' | 'mcp-only' = 'standard') {
  const { memoryBlock, routine, requester, quotesEarlierTurns, runtimePlan } = data;
  return {
    memory: memoryBlock ? `${memoryBlock}\n\n${ADVISORY_MEMORY_FINAL_CHECK}` : undefined,
    framing: routine ?? testTurnFraming(requester, quotesEarlierTurns === true, practiceCodeAccess(runtimePlan), tools),
  };
}

export const TEST_TURN_OMITTED_PARTS: ReadonlySet<SlackSystemPart> =
  new Set(['fileCompletion', 'agentAuthoring', 'management', 'memberTools']);

export function testTurnSystemBase(kind: AgentKind): string {
  return slackSystemBaseParts({ kind, managementMounted: true, memberToolsMounted: true })
    .flatMap(([part, text]) => TEST_TURN_OMITTED_PARTS.has(part) ? [] : [text]).join(PART_SEPARATOR);
}

/**
 * The last instruction: what this run is, whether the message quotes
 * earlier turns, and what it can do with code. The message gives the time it
 * was asked, as a direct message's request does (agents/practice-history.ts).
 */
export function testTurnFraming(
  { name }: Pick<TestTurnInitialData['requester'], 'name'>,
  followUp = false,
  code: PracticeCodeAccess = 'none',
  tools: 'standard' | 'mcp-only' = 'standard',
): string {
  const available = tools === 'mcp-only'
    ? 'using only the listed read tools. Answer in plain text. Slack, web, files, shell and all writes are unavailable.'
    : 'and read what you need the way you normally would, Slack included. Only tools that read are available here, and ' +
      'the components a reply carries: a table, cards, a chart, details, a question, next steps or a form, which they see ' +
      'as Slack would show them, with nothing to press yet. Nothing can send, post, create, change, delete or remember ' +
      `anything, and ${practiceOffList(code)}. If the question needs one of those, do the ` +
      'reading part, then say in one sentence what you would do and that you can do it once they ask you in Slack.' +
      practiceCodeSentence(code);
  return `This is a practice run, not a Slack conversation. ${name} sent this question from an app they connected to ` +
    'Chickpea, to see how you answer. Your answer goes back to them there and is not posted anywhere.' +
    '\n\nAnswer as you would in a direct message from them, ' +
    available +
    ' Don\'t mention this practice run otherwise. ' +
    (followUp
      ? 'Earlier turns of this practice conversation are quoted in the message, each with a line naming what it read. ' +
        'What those reads returned is not included, so read again if you need it.'
      : 'There are no earlier messages.');
}

/** Whether the plan mounts a write that runs as a check (practiceUse). */
function runsChecks(plan: RuntimePlanV2): boolean {
  return (plan.managedConnections ?? []).some(({ allowedCapabilities }) =>
    allowedCapabilities.some((id) => practiceUse(MANAGED_CONNECTOR_CATALOG.capability(id)) === 'check'));
}

/** After a practice run's or a preview's framing, when a tool that changes things runs here as a check. */
export const CHECKED_CHANGES_FRAMING = 'One exception: a tool here that changes things in a service runs as a check. The service validates ' +
  'the change and makes none, and the tool answers with status checked. Call it only when you would in Slack, so ask first wherever ' +
  'you would ask first, and say plainly that the change was checked, not made. A check creates nothing, so it gives no new ID: ' +
  'never make one up for a later step, and say instead what you would do next in Slack.';

/** After the framing, when the conversation has cards a press can reach: what a press is here, and what to do about it. */
export const PRESSED_CARD_FRAMING = 'A message that says a button was pressed on one of your earlier cards is the person pressing it in this ' +
  'practice run, as they would in Slack. Act on it as you would in Slack: reads run, and a change runs only where a tool can check it. ' +
  'Say in one sentence what you would do for real, or what the check found, and show that outcome on the card with update_card, as you ' +
  'would in Slack; the person sees the card change. Nothing is actually changed.';

/** Whether Intl knows the timezone. */
function knownTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

// Must stay a static literal — see the note on ChickpeaRoutineExecution.
ChickpeaTestTurn.agentName = 'chickpea-test-turn-v1';
export const cloudflare = creationPlanAgentExtension;
// A direct message's own durability: a practice run is bounded only as a direct message to the same Agent is.
ChickpeaTestTurn.durability = CHICKPEA_SUBMISSION_DURABILITY;
ChickpeaTestTurn.initialData = v.custom<TestTurnInitialData>((value) => {
  try {
    parseTestTurnInitialData(value);
    return true;
  } catch {
    return false;
  }
}, 'Test run creation data is invalid.');
