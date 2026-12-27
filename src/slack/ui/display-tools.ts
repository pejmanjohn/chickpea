import * as v from 'valibot';

import { ROUTINE_LIMITS } from '../../routines/limits.ts';
import {
  ComponentPostSchema,
  PresentCardsSchema,
  PresentChartSchema,
  PresentDetailsSchema,
  type ComponentPost,
  type ComponentPostRules,
  SLACK_PRESENT_CARDS_TOOL_NAME,
  SLACK_PRESENT_CHART_TOOL_NAME,
  SLACK_PRESENT_DETAILS_TOOL_NAME,
  SLACK_PRESENTATION_TOOL_DEFINITIONS,
  SlackPresentationInputError,
  validatePresentCards,
  validatePresentChart,
  validatePresentDetails,
  withComponentPost,
  onPost,
  type Posted,
  type PresentCardsInput,
  type PresentCardsSpec,
  type PresentChartInput,
  type PresentDetailsInput,
} from './presentation-tools.ts';
import { cardSetRef, displaySurfaceId, UI_SURFACE_MAX_SPEC_BYTES, type DisplaySurfaceSpec } from './surface.ts';
import { SLACK_UPDATE_CARD_TOOL_NAME } from './card-outcome-tool.ts';

/**
 * present_cards, present_chart and present_details: display components that
 * ride in the answer message. Each call is validated at once (a teaching error
 * on bad input) and written as a data part; the host re-validates, stores and
 * compiles them at delivery. Two per reply, cards at most once.
 */
export const SLACK_DISPLAY_COMPONENTS_DATA_NAME = 'slackDisplayComponents';
export const MAX_DISPLAY_COMPONENTS = 2;

export const SlackDisplayComponentSchema = v.strictObject({
  kind: v.picklist(['cards', 'chart', 'details']),
  spec: v.unknown(),
  post: v.optional(ComponentPostSchema),
});
export type SlackDisplayComponentPart = v.InferOutput<typeof SlackDisplayComponentSchema>;
/** The data part's value: every display component this reply recorded, in call order, each post's two included. */
export const SlackDisplayComponentsSchema = v.pipe(
  v.array(SlackDisplayComponentSchema),
  v.maxLength(MAX_DISPLAY_COMPONENTS * ROUTINE_LIMITS.maxPostsPerRun),
);
type DisplayKind = SlackDisplayComponentPart['kind'];
/** The component each display tool records; the policy rebuilds a reply's history by it. */
export const DISPLAY_TOOL_KINDS: Readonly<Record<string, DisplayKind>> = {
  [SLACK_PRESENT_CARDS_TOOL_NAME]: 'cards',
  [SLACK_PRESENT_CHART_TOOL_NAME]: 'chart',
  [SLACK_PRESENT_DETAILS_TOOL_NAME]: 'details',
};

function describe(name: string): string {
  return SLACK_PRESENTATION_TOOL_DEFINITIONS.find((tool) => tool.name === name)!.description;
}

/** The record the host stores for a component; the surface store caps a spec's size. */
function storedSpecBytes(kind: DisplayKind, spec: unknown): number {
  return new TextEncoder().encode(JSON.stringify({ kind, [kind]: spec })).byteLength;
}

function displaySurfaceSpec(kind: DisplayKind, spec: unknown): DisplaySurfaceSpec {
  switch (kind) {
    case 'cards': return { kind, cards: validatePresentCards(v.parse(PresentCardsSchema, spec)) };
    case 'chart': return { kind, chart: validatePresentChart(v.parse(PresentChartSchema, spec)) };
    case 'details': return { kind, details: validatePresentDetails(v.parse(PresentDetailsSchema, spec)) };
  }
}

/**
 * Re-validate stored or written components under the tools' own rules: two
 * per reply, cards once, and only a spec the store can keep. Anything else is
 * left out and the prose stands alone. A scheduled run's components are read
 * for one post at a time; a reply's are its first post's.
 */
export function parseDisplayComponents(value: unknown, post: ComponentPost = 1): DisplaySurfaceSpec[] {
  // A data part keeps its latest write, and each write is the reply's whole
  // list; take the last list written (a lone part is still accepted).
  const entries = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const latest = [...entries].reverse().find(Array.isArray) as unknown[] | undefined;
  const parts = latest ?? entries;
  const components: DisplaySurfaceSpec[] = [];
  for (const part of parts) {
    if (components.length === MAX_DISPLAY_COMPONENTS) break;
    const parsed = v.safeParse(SlackDisplayComponentSchema, part);
    if (!parsed.success || (parsed.output.post ?? 1) !== post) continue;
    const { kind, spec } = parsed.output;
    if (kind === 'cards' && components.some((component) => component.kind === 'cards')) continue;
    if (storedSpecBytes(kind, spec) > UI_SURFACE_MAX_SPEC_BYTES) continue;
    try {
      components.push(displaySurfaceSpec(kind, spec));
    } catch {
      // A component that no longer validates is left out.
    }
  }
  return components;
}

const DISPLAY_NOUNS = { cards: 'Cards', chart: 'Chart', details: 'Details' } as const;

/**
 * The production result a display tool returns; the eval returns the same
 * text. A card set named by its ref can take an outcome later, through
 * update_card, named only where this turn mounts it.
 */
export function displayToolAcknowledgement(
  kind: DisplayKind, left: number, cardsRef?: string, updateCard = Boolean(cardsRef), post: ComponentPost = 1,
): string {
  const named = cardsRef ? ` as cards ${cardsRef}` : '';
  const later = cardsRef && updateCard ? ` After you act on one of these cards later, show the outcome on it with ${SLACK_UPDATE_CARD_TOOL_NAME}.` : '';
  const where = post > 1 ? `post ${post}` : 'your answer';
  const more = left ? `; ${left} more display component allowed${post > 1 ? ' in that post' : ''}` : '';
  return `${DISPLAY_NOUNS[kind]} recorded under ${where}${named}${more}. Don't repeat its contents in prose.${later}`;
}

/** A display component this reply already recorded, keyed by the tool call that recorded it. */
export interface RecordedDisplayComponent extends SlackDisplayComponentPart {
  toolCallId: string;
}

const part = ({ kind, spec, post }: RecordedDisplayComponent): SlackDisplayComponentPart => onPost({ kind, spec }, post ?? 1);

/** "Buttons:" opening a field, a line or a phrase; "fix two buttons: save and cancel" is ordinary text. */
const TYPED_BUTTONS = /(?:^\W*|[^\w\s-]\s*)buttons?[*_\]]*\s*:/im;

/**
 * Button labels typed into a card's text ("Buttons: Review | Skip"),
 * which Slack draws as words nobody can click. Names the field.
 */
function typedButtonsField({ cards }: PresentCardsSpec): string | undefined {
  for (const [index, card] of cards.entries()) {
    const field = (['subtitle', 'body', 'footnote'] as const).find((name) => TYPED_BUTTONS.test(card[name] ?? ''));
    if (field) return `cards[${index}].${field}`;
  }
  return undefined;
}

export function createDisplayTools(
  /** Receives the reply's whole list each time: a later write replaces the part. */
  write: (parts: SlackDisplayComponentPart[]) => void,
  options: {
    /** Whether a card button without a url can be clicked here (see interactiveSurfaceScope). */
    requestButtons?: boolean;
    /** The turn whose reply the components ride in, where its cards can take an outcome. */
    turnJobId?: string;
    /** Whether this turn mounts update_card; the acknowledgement names it only then. True where a turn is named. */
    updateCard?: boolean;
    /**
     * Components this reply recorded through earlier tool closures, rebuilt
     * from the durable transcript. Flue renders the agent (and so these tools)
     * again before every model turn, so a closure only ever sees its own batch.
     */
    history?: () => readonly RecordedDisplayComponent[];
    /** A run that ends with submit_routine_result: each component names its post, and the limits hold per post. */
    posts?: ComponentPostRules;
  } = {},
) {
  /** This closure's own calls: the ones the transcript cannot show yet. */
  const written: RecordedDisplayComponent[] = [];
  /** Earlier turns first (the transcript), then this closure's own, once each. */
  const recorded = (): RecordedDisplayComponent[] => {
    const earlier = options.history?.() ?? [];
    const seen = new Set(earlier.map((component) => component.toolCallId));
    return [...earlier, ...written.filter((component) => !seen.has(component.toolCallId))];
  };
  const record = (kind: DisplayKind, spec: unknown, toolCallId: string, post: ComponentPost = 1): { output: string } => {
    options.posts?.admit(post, false);
    const all = recorded();
    const prior = all.filter((component) => (component.post ?? 1) === post);
    if (prior.length >= MAX_DISPLAY_COMPONENTS) {
      throw new Error(post > 1
        ? `Post ${post} already has two display components; put anything else in its text.`
        : 'This reply already has two display components; put anything else in prose.');
    }
    if (kind === 'cards' && prior.some((component) => component.kind === 'cards')) {
      throw new Error(post > 1 ? 'Use present_cards once per post.' : 'Use present_cards once per reply.');
    }
    if (storedSpecBytes(kind, spec) > UI_SURFACE_MAX_SPEC_BYTES) {
      throw new Error(
        `This component is too large to keep (over ${UI_SURFACE_MAX_SPEC_BYTES / 1024} KiB); shorten its text and links or show fewer items.`,
      );
    }
    const component = onPost({ toolCallId, kind, spec }, post);
    written.push(component);
    write([...all, component].map(part));
    // Delivery stores a post's components by call order, so this is the set's surface id.
    const cardsRef = kind === 'cards' && options.turnJobId
      ? cardSetRef(displaySurfaceId(options.turnJobId, prior.length, post))
      : undefined;
    return {
      output: displayToolAcknowledgement(
        kind, MAX_DISPLAY_COMPONENTS - prior.length - 1, cardsRef, options.updateCard ?? Boolean(cardsRef), post,
      ),
    };
  };
  const teaching = <T>(run: () => T): T => {
    try {
      return run();
    } catch (error) {
      if (error instanceof SlackPresentationInputError) throw new Error(error.message);
      throw error;
    }
  };
  return {
    cards: {
      name: SLACK_PRESENT_CARDS_TOOL_NAME,
      description: describe(SLACK_PRESENT_CARDS_TOOL_NAME),
      input: options.posts ? withComponentPost(PresentCardsSchema) : PresentCardsSchema,
      output: v.string(),
      run: ({ data: { post, ...data }, toolCallId }: { data: Posted<PresentCardsInput>; toolCallId: string }) => teaching(() => {
        const cards = validatePresentCards(data);
        const typed = typedButtonsField(cards);
        if (typed) {
          throw new Error(`${typed} lists buttons as text, which nobody can click. Take them out of the text and ${
            options.requestButtons === false
              ? 'give the card only buttons that open a link, each in its actions with a url.'
              : 'put each label in that card\'s actions.'}`);
        }
        // A request button nobody could ever press is refused while the model can still fix it.
        if (options.requestButtons === false &&
            cards.cards.some((card) => card.actions?.some((action) => !action.url))) {
          throw new Error('Card buttons here can only open links: give each button a url, or leave it out.');
        }
        return record('cards', cards, toolCallId, post);
      }),
    },
    chart: {
      name: SLACK_PRESENT_CHART_TOOL_NAME,
      description: describe(SLACK_PRESENT_CHART_TOOL_NAME),
      input: options.posts ? withComponentPost(PresentChartSchema) : PresentChartSchema,
      output: v.string(),
      run: ({ data: { post, ...data }, toolCallId }: { data: Posted<PresentChartInput>; toolCallId: string }) =>
        teaching(() => record('chart', validatePresentChart(data), toolCallId, post)),
    },
    details: {
      name: SLACK_PRESENT_DETAILS_TOOL_NAME,
      description: describe(SLACK_PRESENT_DETAILS_TOOL_NAME),
      input: options.posts ? withComponentPost(PresentDetailsSchema) : PresentDetailsSchema,
      output: v.string(),
      run: ({ data: { post, ...data }, toolCallId }: { data: Posted<PresentDetailsInput>; toolCallId: string }) =>
        teaching(() => record('details', validatePresentDetails(data), toolCallId, post)),
    },
  };
}
