'use agent';

import { useDataWriter, useDelivery, useInitialData, useInstruction, useTool, type AgentProps } from '@flue/runtime';
import * as v from 'valibot';

import { parseRuntimePlanV2, type RuntimePlanV2 } from './runtime-plan.ts';
import { PART_SEPARATOR, slackAgentKind, slackSystemBaseParts, type SlackSystemPart } from './shared-prefix-layout.ts';
import { resolveAgentPlatformEnv, useRuntimePlanAgent } from './slack-thread.ts';
import { slackRunListToolNames, useSlackRunCapabilities, useSlackRunComponents } from './slack-run-capabilities.ts';
import { useRoutineResult } from './routine-result.ts';
import { creationPlanAgentExtension } from './cloudflare-extension.ts';
import { CHICKPEA_SUBMISSION_DURABILITY } from './submission-durability.ts';
import { MAX_MEMORY_BLOCK_BYTES } from './turn-input.ts';
import type { AgentKind } from '../config/types.ts';
import { practicePrincipal } from '../slack/run-principal.ts';
import { SLACK_TABLE_PRESENTATION_DATA_NAME, SlackTablePresentationSchema } from '../slack/table-presentation.ts';
import type { CapturedCardStore } from '../slack/ui/captured-card-store.ts';
import { parseCapturedSurfaces, SLACK_CAPTURED_SURFACES_DATA_NAME } from '../slack/ui/captured-surfaces.ts';
import { createUpdateCardTool } from '../slack/ui/card-outcome-tool.ts';
import { SLACK_DISPLAY_COMPONENTS_DATA_NAME, SlackDisplayComponentsSchema } from '../slack/ui/display-tools.ts';
import { SLACK_SCHEDULED_SURFACE_DATA_NAME, SlackScheduledSurfaceSchema } from '../slack/ui/interactive-tools.ts';
import { ADVISORY_MEMORY_FINAL_CHECK } from '../slack/web-client-context.ts';
import { requestTokens } from '../web/page.ts';
import { useWebTurn } from '../web/turn.ts';

const TestTurnDataSchema = v.strictObject({
  runtimePlan: v.unknown(),
  memoryBlock: v.optional(v.pipe(v.string(), v.minLength(1), v.maxBytes(MAX_MEMORY_BLOCK_BYTES))),
  requester: v.strictObject({
    name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
    timezone: v.pipe(v.string(), v.check((zone) => localTime(zone, 0) !== undefined, 'unknown timezone')),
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
  /** A schedule's preview: its framing, and its scheduled run's end. */
  routine: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(8_000))),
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
  return { ...data, runtimePlan };
}

/** One read-only practice run of an Agent on a question, as the caller, posting nowhere. */
export function ChickpeaTestTurn({ id }: AgentProps) {
  const data = parseTestTurnInitialData(useInitialData());
  const { runtimePlan: plan, requester, slack, routine, captured } = data;
  const principal = slack && practicePrincipal(plan, slack, requester, `practice:${id}`);
  const webTurn = useWebTurn(id);
  // The conversation's earlier components, which this turn carries on and whose cards it can settle.
  const writeCaptured = useDataWriter(SLACK_CAPTURED_SURFACES_DATA_NAME, { schema: v.array(v.unknown()) });
  const carried = parseCapturedSurfaces([captured ?? []]);
  const hasCards = carried.some(({ spec }) => spec.kind === 'cards');
  let cardSets: CapturedCardStore | undefined;
  const cardStore = async () => cardSets ??= new (await import('../slack/ui/captured-card-store.ts')).CapturedCardStore(carried, writeCaptured);
  // What the answer would carry in Slack, captured as a scheduled run's result carries it: shown to the caller, posted nowhere.
  const writeTable = useDataWriter(SLACK_TABLE_PRESENTATION_DATA_NAME, { schema: SlackTablePresentationSchema });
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
    ...(principal
      ? {
          slackCapabilities: { slackListToolNames: slackRunListToolNames(principal.origin), workspaceManagementMounted: false },
          mountBeforeTenantTools: () => {
            useSlackRunCapabilities(plan, principal, {
              resolveEnv: resolveAgentPlatformEnv, pageRead: webTurn.pageRead, familyGuidance: true,
            });
            useSlackRunComponents(plan, principal, {
              table: writeTable, display: writeDisplay, scheduledSurface: writeSurface, practiceUpdateCard: hasCards,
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
  if (hasCards) useInstruction(PRESSED_CARD_FRAMING);
  return testTurnSystemBase(slackAgentKind(plan.agentId));
}

export function testTurnInstructions(data: TestTurnInitialData, tools: 'standard' | 'mcp-only' = 'standard') {
  const { memoryBlock, routine, requester, quotesEarlierTurns } = data;
  return {
    memory: memoryBlock ? `${memoryBlock}\n\n${ADVISORY_MEMORY_FINAL_CHECK}` : undefined,
    framing: routine ?? testTurnFraming(requester, quotesEarlierTurns === true, tools),
  };
}

export const TEST_TURN_OMITTED_PARTS: ReadonlySet<SlackSystemPart> =
  new Set(['fileCompletion', 'agentAuthoring', 'management', 'memberTools']);

export function testTurnSystemBase(kind: AgentKind): string {
  return slackSystemBaseParts({ kind, managementMounted: true, memberToolsMounted: true })
    .flatMap(([part, text]) => TEST_TURN_OMITTED_PARTS.has(part) ? [] : [text]).join(PART_SEPARATOR);
}

/** The last instruction: what this run is, and whether the message quotes earlier turns. */
export function testTurnFraming(
  { name, timezone, askedAt }: TestTurnInitialData['requester'],
  followUp = false,
  tools: 'standard' | 'mcp-only' = 'standard',
): string {
  const available = tools === 'mcp-only'
    ? 'using only the listed read tools. Answer in plain text. Slack, web, files, shell and all writes are unavailable. '
    : 'and read what you need the way you normally would, Slack included. Only tools that read are available here, and ' +
      'the components a reply carries: a table, cards, a chart, details, a question, next steps or a form, which they see ' +
      'as Slack would show them, with nothing to press yet. Nothing can send, post, create, change, delete or remember ' +
      'anything, and files, images, the browser and coding workspaces are off. If the question needs one of those, do the ' +
      'reading part, then say in one sentence what you would do and that you can do it once they ask you in Slack. ';
  return `This is a practice run, not a Slack conversation. ${name} sent this question from an app they connected to ` +
    `Chickpea, to see how you answer. Your answer goes back to them there and is not posted anywhere. It is ` +
    `${localTime(timezone, askedAt)} in their timezone, ${timezone}.\n\nAnswer as you would in a direct message from them, ` +
    available +
    'Don\'t mention this practice run otherwise. ' +
    (followUp
      ? 'Earlier turns of this practice conversation are quoted in the message, each with a line naming what it read. ' +
        'What those reads returned is not included, so read again if you need it.'
      : 'There are no earlier messages.');
}

/** After the framing, when the conversation has cards a press can reach: what a press is here, and what to do about it. */
export const PRESSED_CARD_FRAMING = 'A message that says a button was pressed on one of your earlier cards is the person pressing it in this ' +
  'practice run, as they would in Slack. Act on it as far as reading goes, say in one sentence what you would do for real, and show ' +
  'that outcome on the card with update_card, as you would in Slack; the person sees the card change. Nothing is actually changed.';

/** "Monday, 9 November 2026, 14:05"; undefined for an unknown timezone. */
function localTime(timezone: string, at: number): string | undefined {
  try {
    const part = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(at).map(({ type, value }) => [type, value]));
    return `${part.weekday}, ${part.day} ${part.month} ${part.year}, ${part.hour}:${part.minute}`;
  } catch {
    return undefined;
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
