import type { z } from 'zod';

import { redactCredentialLikeContent } from '../../security/content-validation.ts';
import { cardOfSlot, cardRequestButtonAt, cardSettlementsOf } from '../../slack/ui/card-set.ts';
import type { AskUserSpec } from '../../slack/ui/presentation-tools.ts';
import { QUESTION_OTHER_CHOICE, type InteractiveAnswer } from '../../slack/ui/render-interactive.ts';
import { uiResponseTurnText } from '../../slack/ui/render.ts';
import type { SlackTablePresentation } from '../../slack/table-presentation.ts';
import type { CardSettlement, UiSurfaceRecord, UiSurfaceSpec } from '../../slack/ui/surface.ts';
import { SLACK_QUOTE_LABEL, type zRunButton, type zRunCard, type zRunComponent, type zRunPress, type zStartedBy } from './run-history-schemas.ts';

/**
 * What a run left in Slack, read from its surfaces into the one component
 * shape get_agent_run, get_practice_run and preview_schedule share. Every
 * title, text and label is the Agent's or a person's words, cut and with keys
 * taken out; no surface, block or action id and no Slack timestamp leaves.
 */

export type RunComponent = z.output<typeof zRunComponent>;
export type RunCard = z.output<typeof zRunCard>;
export type RunButton = z.output<typeof zRunButton>;
export type RunPress = z.output<typeof zRunPress>;
export type RunWho = RunPress['by'];
export type RunStartedBy = z.output<typeof zStartedBy>;
type ComponentKind = RunComponent['kind'];
type ComponentState = NonNullable<RunComponent['state']>;
/**
 * What a component read needs of a surface: a stored record, or a practice
 * run's captured component, which no store holds and nobody has pressed.
 */
export type RunSurface = Pick<UiSurfaceRecord, 'id' | 'namespace' | 'spec' | 'status' | 'createdAt' | 'expiresAt' | 'turnJobId'> &
  Partial<Pick<UiSurfaceRecord, 'resolution' | 'cardSettlements'>>;

/** How each read names and places the people and runs it finds. */
export interface ComponentReader {
  /** Who a Slack user is to the caller: themself, a named member, or nobody named. */
  who(slackUserId: string): Promise<RunWho>;
  /** The runId handle of a turn, by its TurnJob id; undefined where the run cannot be named. */
  runId(turnJobId: string): Promise<string | undefined>;
  now: number;
}

const CUT = { title: 150, text: 550, label: 75, outcome: 150 } as const;

/** Only model-chosen components are a run's; host cards (approvals, the front desk, key cards) are not. */
const COMPONENT_KIND: Partial<Record<UiSurfaceSpec['kind'], ComponentKind>> = {
  cards: 'cards',
  question: 'question',
  actions: 'next_steps',
  form: 'form',
  chart: 'chart',
  details: 'details',
};

export function isRunComponent(surface: RunSurface): boolean {
  return surface.namespace === 'ui' && COMPONENT_KIND[surface.spec.kind] !== undefined;
}

export async function runComponents(surfaces: readonly RunSurface[], reader: ComponentReader): Promise<RunComponent[]> {
  const own = surfaces.filter(isRunComponent).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return Promise.all(own.map((surface) => componentOf(surface, reader)));
}

/**
 * The components a practice run or schedule preview captured, as a real run
 * in that place would have posted them: every one open, nothing pressed. A
 * table is not a surface in a real run, so it appears only here. A preview
 * whose run makes several posts lists each post's in turn, a later post's
 * naming it.
 */
export async function capturedComponents(input: {
  /** The conversation's surfaces as they stand, with any press or outcome on them. */
  surfaces: readonly RunSurface[];
  /** Each post's table, its post from 1. */
  tables?: ReadonlyArray<{ table: SlackTablePresentation; post: number }>;
  /** The post a later post's surface goes with, by its id; any other goes with the first. */
  posts?: ReadonlyMap<string, number>;
  now: number;
}): Promise<RunComponent[]> {
  // The one person who can press in a practice run is its caller.
  const reader: ComponentReader = { now: input.now, who: async () => ({ you: true }), runId: async () => undefined };
  const postOf = (surface: RunSurface) => input.posts?.get(surface.id) ?? 1;
  const tables = input.tables ?? [];
  const posts = [...new Set([1, ...input.surfaces.map(postOf), ...tables.map(({ post }) => post)])].sort((a, b) => a - b);
  const listed: RunComponent[] = [];
  for (const post of posts) {
    const table = tables.filter((entry) => entry.post === post).map(({ table: { caption } }): RunComponent =>
      ({ kind: 'table', shows: 'post', ...(caption ? { title: quote(caption, CUT.title) } : {}) }));
    const components = await runComponents(input.surfaces.filter((surface) => postOf(surface) === post), reader);
    listed.push(...[...table, ...components].map((component) => post > 1 ? { ...component, post } : component));
  }
  return listed;
}

async function componentOf(surface: RunSurface, reader: ComponentReader): Promise<RunComponent> {
  const spec = surface.spec;
  const kind = COMPONENT_KIND[spec.kind]!;
  const shows = kind === 'cards' || kind === 'chart' || kind === 'details' ? 'post' : 'thread';
  switch (spec.kind) {
    case 'cards': {
      const settlements = cardSettlementsOf(surface);
      const cards = await Promise.all(spec.cards.cards.map(async (card, index): Promise<RunCard> => {
        const settlement = settlements[index];
        const buttons: RunButton[] = [
          ...(card.link ? [{ label: 'Open', opens: 'link' as const }] : []),
          ...(card.actions ?? []).map((action) => ({ label: quote(action.label, CUT.label), opens: action.url ? 'link' as const : 'press' as const })),
        ];
        const text = [card.subtitle, card.body, card.footnote].filter((part): part is string => Boolean(part)).join('\n');
        return {
          title: quote(card.title, CUT.title),
          ...(text ? { text: quote(text, CUT.text) } : {}),
          buttons,
          state: cardState(surface, settlement, reader.now),
          ...(settlement?.pick ? { press: await cardPress(spec.cards, settlement, reader) } : {}),
          ...(settlement?.outcome ? {
            outcome: {
              tone: settlement.outcome.tone,
              text: quote(settlement.outcome.text, CUT.outcome),
              at: iso(settlement.outcome.at),
              ...(settlement.outcome.shown === undefined ? {} : { shown: settlement.outcome.shown }),
            },
          } : {}),
        };
      }));
      return { kind, shows, ...(spec.cards.caption ? { title: quote(spec.cards.caption, CUT.title) } : {}), cards };
    }
    case 'question':
      return {
        kind, shows,
        title: quote(spec.question.question, CUT.title),
        buttons: (spec.question.options ?? []).map((option) => ({ label: quote(option.label, CUT.label), opens: 'press' as const })),
        state: surfaceState(surface, reader.now),
        ...(await surfacePress(surface, reader)),
      };
    case 'actions':
      return {
        kind, shows,
        buttons: spec.actions.actions.map((action) => ({ label: quote(action.label, CUT.label), opens: action.url ? 'link' as const : 'press' as const })),
        state: surfaceState(surface, reader.now),
        ...(await surfacePress(surface, reader)),
      };
    case 'form':
      return {
        kind, shows,
        title: quote(spec.form.title, CUT.title),
        buttons: [{ label: quote(spec.form.submitLabel ?? 'Submit', CUT.label), opens: 'press' }],
        state: surfaceState(surface, reader.now),
        ...(await surfacePress(surface, reader)),
      };
    case 'chart':
      return { kind, shows, title: quote(spec.chart.title, CUT.title) };
    case 'details':
      return { kind, shows, title: quote(spec.details.title, CUT.title) };
    default:
      throw new Error(`Not a run component: ${spec.kind}`);
  }
}

/** A card settles on its own: an outcome settles it, a press holds it, else the set says whether its buttons still work. */
function cardState(surface: RunSurface, settlement: CardSettlement | undefined, now: number): ComponentState {
  if (settlement?.outcome) return 'settled';
  if (settlement?.pick) return 'pressed';
  return surfaceState(surface, now, true);
}

function surfaceState(surface: RunSurface, now: number, card = false): ComponentState {
  switch (surface.status) {
    case 'open':
    case 'pending_delivery':
      return surface.expiresAt > now ? 'open' : 'expired';
    case 'resolved':
      // A set resolves once every request card is settled; a card still here only ever had links.
      return card ? (surface.expiresAt > now ? 'open' : 'expired') : 'pressed';
    case 'expired':
      return 'expired';
    case 'superseded':
    case 'failed':
      return 'closed';
    default:
      return 'closed';
  }
}

async function cardPress(
  spec: Extract<UiSurfaceSpec, { kind: 'cards' }>['cards'],
  settlement: CardSettlement & { pick: NonNullable<CardSettlement['pick']> },
  reader: ComponentReader,
): Promise<RunPress> {
  const { pick } = settlement;
  const button = cardRequestButtonAt(spec, pick.slot)?.label;
  const runId = pick.turnJobId ? await reader.runId(pick.turnJobId) : undefined;
  return {
    ...(button ? { button: quote(button, CUT.label) } : {}),
    by: await reader.who(pick.byUserId),
    at: iso(pick.at),
    ...(runId ? { runId } : {}),
  };
}

async function surfacePress(surface: RunSurface, reader: ComponentReader): Promise<{ press?: RunPress }> {
  const resolution = surface.resolution;
  if (surface.status !== 'resolved' || !resolution) return {};
  const runId = resolution.turnJobId ? await reader.runId(resolution.turnJobId) : undefined;
  return {
    press: {
      ...pressed(surface.spec, { choice: resolution.choice, ...(resolution.values ? { values: resolution.values } : {}) }),
      by: await reader.who(resolution.byUserId),
      at: iso(resolution.at),
      ...(runId ? { runId } : {}),
    },
  };
}

/** The button or answer a press was, from the stored spec and choice: labels, never a Slack id or typed text. */
function pressed(spec: UiSurfaceSpec, answer: InteractiveAnswer): Pick<RunPress, 'button' | 'answer'> {
  switch (spec.kind) {
    case 'cards': {
      const button = cardRequestButtonAt(spec.cards, answer.choice)?.label;
      return button ? { button: quote(button, CUT.label) } : {};
    }
    case 'actions': {
      const label = spec.actions.actions[answer.choice]?.label;
      return label ? { button: quote(label, CUT.label) } : {};
    }
    case 'question':
      return { answer: questionAnswer(spec.question, answer) };
    case 'form':
      return { answer: 'submitted' };
    default:
      return {};
  }
}

function questionAnswer(question: AskUserSpec, answer: InteractiveAnswer): string {
  if (answer.choice === QUESTION_OTHER_CHOICE) return 'in their own words';
  if (question.pick === 'person') return (answer.values?.length ?? 1) === 1 ? 'a person' : `${answer.values!.length} people`;
  if (question.pick === 'channel') return (answer.values?.length ?? 1) === 1 ? 'a Channel' : `${answer.values!.length} Channels`;
  if (question.pick === 'date') return quote(answer.values?.[0] ?? '', CUT.label);
  const options = question.options ?? [];
  const values = answer.values ?? [String(answer.choice)];
  return values.map((value) => quote(options[Number(value)]?.label ?? 'an option', CUT.label)).join(', ');
}

/**
 * How a press started a run: the component, what was pressed and by whom,
 * and the text the press told the Agent, the host's own words. The surface
 * carries the press as its resolution, or as one card's pick.
 */
export async function pressStartedBy(
  surface: UiSurfaceRecord,
  turnJobId: string,
  reader: ComponentReader,
): Promise<{ startedBy: Extract<RunStartedBy, { kind: 'press' }>; ask: string } | undefined> {
  const spec = surface.spec;
  const component = COMPONENT_KIND[spec.kind];
  if (!component || component === 'chart' || component === 'details' || component === 'table') return undefined;
  const found = pressOn(surface, turnJobId);
  if (!found) return undefined;
  const fromRunId = await reader.runId(surface.turnJobId);
  const title = spec.kind === 'cards'
    ? spec.cards.cards[cardOfSlot(found.answer.choice)]?.title
    : spec.kind === 'question' ? spec.question.question : spec.kind === 'form' ? spec.form.title : undefined;
  return {
    startedBy: {
      kind: 'press',
      label: SLACK_QUOTE_LABEL,
      component,
      ...(title ? { title: quote(title, CUT.title) } : {}),
      ...pressed(spec, found.answer),
      by: await reader.who(found.byUserId),
      ...(fromRunId ? { fromRunId } : {}),
    },
    ask: pressAsk(surface, found.answer, found.byUserId),
  };
}

/**
 * The text the press told the Agent, the host's own words, except what the
 * person typed into a modal: a form's values and a question answered in their
 * own words stay out, as `answer` keeps them out. Nobody else in the Channel
 * saw them in Slack.
 */
function pressAsk(surface: UiSurfaceRecord, answer: InteractiveAnswer, byUserId: string): string {
  const spec = surface.spec;
  if (spec.kind === 'form') return `Submitted the form "${spec.form.title}".`;
  if (spec.kind === 'question' && answer.choice === QUESTION_OTHER_CHOICE) {
    return `Answered the question "${spec.question.question}" in their own words.`;
  }
  return uiResponseTurnText(surface, answer, byUserId);
}

/** The press on this surface that started the turn, if any. */
export function pressOn(surface: UiSurfaceRecord, turnJobId: string): { answer: InteractiveAnswer; byUserId: string } | undefined {
  if (surface.spec.kind === 'cards') {
    const settlements = cardSettlementsOf(surface);
    for (const settlement of Object.values(settlements)) {
      const pick = settlement?.pick;
      if (pick?.turnJobId === turnJobId) return { answer: { choice: pick.slot }, byUserId: pick.byUserId };
    }
    return undefined;
  }
  const resolution = surface.resolution;
  if (!resolution || resolution.turnJobId !== turnJobId) return undefined;
  return { answer: { choice: resolution.choice, ...(resolution.values ? { values: resolution.values } : {}) }, byUserId: resolution.byUserId };
}

function iso(at: number): string {
  return new Date(at).toISOString();
}

/** Slack text as data: keys taken out, cut by code point. */
export function quote(text: string, most: number): string {
  const points = Array.from(redactCredentialLikeContent(text));
  return points.length <= most ? points.join('') : `${points.slice(0, most).join('')}…`;
}
