import { cardButtonIndex, cardRequestButtonAt, cardSetSettled, cardSettlementsOf, findCard } from '../slack/ui/card-set.ts';
import { encodeFormValues } from '../slack/ui/render-form.ts';
import { uiResponseTurnText } from '../slack/ui/render.ts';
import { MAX_DISPLAY_COMPONENTS } from '../slack/ui/display-tools.ts';
import { displaySurfaceId, postSurfaceSlot, uiSurfaceId, type UiSurfaceRecord } from '../slack/ui/surface.ts';
import type { PracticePress } from './test-run-types.ts';

/**
 * A press in a practice conversation, applied as Slack admission applies one
 * (channels/slack.ts admitUiAnswer, slack/ui/surface-store.ts claim): the
 * component is found among the latest answer's captured surfaces, the press
 * settles its card or resolves it, first-wins, and the turn's message is the
 * host's own press text, never the caller's words. Nothing here reads or
 * writes a store: the state store applies the result in the turn's own
 * transaction.
 */

export type PressedCapture =
  | { ok: true; captured: UiSurfaceRecord[]; question: string }
  | { ok: false; reason: string };

export function pressCaptured(captured: readonly UiSurfaceRecord[], press: PracticePress, at: number): PressedCapture {
  const asked = [press.card !== undefined || press.button !== undefined, press.option !== undefined, press.nextStep !== undefined, press.form !== undefined]
    .filter(Boolean).length;
  if (asked + Number(!!press.onPost) !== 1) return refuse('Name one press: a card and its button, an option, a nextStep, or a form\'s values.');
  if (press.onPost) {
    // Match the slots assigned by repliedComponents, including a card set after a chart.
    const { post, ...choice } = press.onPost;
    const kind = choice.option !== undefined ? 'question' : choice.nextStep !== undefined ? 'actions' : choice.form ? 'form' : 'cards';
    const matches = captured.filter(({ id, turnJobId, spec }) => {
      if (spec.kind !== kind) return false;
      if (kind !== 'cards') return id === uiSurfaceId(turnJobId, postSurfaceSlot(post, 'interactive'));
      for (let i = 0; i < MAX_DISPLAY_COMPONENTS; i++) if (id === displaySurfaceId(turnJobId, i, post)) return true;
      return false;
    });
    if (matches.length !== 1) return refuse('That post has no unique matching component.');
    const settled = pressCaptured(matches, { ...choice, byUserId: press.byUserId }, at);
    if (!settled.ok) return settled;
    return {
      ok: true, question: `On post ${post}: ${settled.question}`,
      captured: captured.map(item => item === matches[0] ? settled.captured[0]! : item),
    };
  }
  if (press.card !== undefined || press.button !== undefined) return pressCard(captured, press, at);
  if (press.option !== undefined) return pressOption(captured, press.option, press.byUserId, at);
  if (press.nextStep !== undefined) return pressNextStep(captured, press.nextStep, press.byUserId, at);
  return submitForm(captured, press.form ?? {}, press.byUserId, at);
}

function refuse(reason: string): PressedCapture {
  return { ok: false, reason };
}

/** The latest answer's one surface of a kind: a reply carries at most one card set and one question, next steps or form. */
function surfaceOf<K extends UiSurfaceRecord['spec']['kind']>(captured: readonly UiSurfaceRecord[], kind: K) {
  return captured.find((surface): surface is UiSurfaceRecord & { spec: Extract<UiSurfaceRecord['spec'], { kind: K }> } => surface.spec.kind === kind);
}

function pressCard(captured: readonly UiSurfaceRecord[], press: PracticePress, at: number): PressedCapture {
  if (press.card === undefined || press.button === undefined) return refuse('A card press names the card and its button.');
  const set = surfaceOf(captured, 'cards');
  if (!set) return refuse('The latest answer showed no cards.');
  const spec = set.spec.cards;
  const card = findCard(spec, press.card);
  if (card === undefined) return refuse(`No card "${press.card}" in the latest answer. Name it by its exact title or its number, 1 to ${spec.cards.length}.`);
  const buttons = (spec.cards[card]!.actions ?? []).map((action, index) => ({ action, slot: cardButtonIndex(card, index + 1) }));
  const wanted = press.button.trim().toLowerCase();
  const pressed = buttons.find(({ action }) => action.label.toLowerCase() === wanted);
  if (!pressed) {
    const labels = buttons.map(({ action }) => `"${action.label}"`).join(', ');
    return refuse(labels ? `No button "${press.button}" on card ${card + 1}. Its buttons are ${labels}.` : `Card ${card + 1} has no button.`);
  }
  if (pressed.action.url) return refuse(`"${pressed.action.label}" opens a link; it starts no run.`);
  if (set.status !== 'open' && set.status !== 'pending_delivery') return refuse('These cards have closed.');
  const settlements = cardSettlementsOf(set);
  if (settlements[card]) return refuse(`Card ${card + 1} was already pressed.`);
  if (!cardRequestButtonAt(spec, pressed.slot)) return refuse(`"${pressed.action.label}" starts no run.`);
  const next = { ...settlements, [card]: { pick: { slot: pressed.slot, byUserId: press.byUserId, at } } };
  const settled: UiSurfaceRecord = {
    ...set,
    requesterUserId: press.byUserId,
    cardSettlements: next,
    status: cardSetSettled(spec, next) ? 'resolved' : 'open',
    updatedAt: at,
  };
  return {
    ok: true,
    captured: captured.map((surface) => (surface === set ? settled : surface)),
    question: uiResponseTurnText(settled, { choice: pressed.slot }, press.byUserId),
  };
}

function pressOption(captured: readonly UiSurfaceRecord[], option: string, byUserId: string, at: number): PressedCapture {
  const surface = surfaceOf(captured, 'question');
  if (!surface) return refuse('The latest answer asked no question.');
  if (surface.status !== 'open' && surface.status !== 'pending_delivery') return refuse('That question was already answered.');
  const question = surface.spec.question;
  if (question.pick) return refuse('That question takes a person, Channel or date from a picker, which a practice run cannot choose.');
  const options = question.options ?? [];
  const wanted = option.trim().toLowerCase();
  const choice = options.findIndex(({ label }) => label.toLowerCase() === wanted);
  if (choice < 0) return refuse(`No option "${option}". The options are ${options.map(({ label }) => `"${label}"`).join(', ')}.`);
  return resolved(captured, surface, { choice, values: [String(choice)] }, byUserId, at);
}

function pressNextStep(captured: readonly UiSurfaceRecord[], label: string, byUserId: string, at: number): PressedCapture {
  const surface = surfaceOf(captured, 'actions');
  if (!surface) return refuse('The latest answer offered no next steps.');
  if (surface.status !== 'open' && surface.status !== 'pending_delivery') return refuse('A next step was already taken.');
  const actions = surface.spec.actions.actions;
  const wanted = label.trim().toLowerCase();
  const choice = actions.findIndex((action) => action.label.toLowerCase() === wanted);
  if (choice < 0) return refuse(`No next step "${label}". They are ${actions.map((action) => `"${action.label}"`).join(', ')}.`);
  if (actions[choice]!.url) return refuse(`"${actions[choice]!.label}" opens a link; it starts no run.`);
  return resolved(captured, surface, { choice }, byUserId, at);
}

function submitForm(captured: readonly UiSurfaceRecord[], values: Record<string, string>, byUserId: string, at: number): PressedCapture {
  const surface = surfaceOf(captured, 'form');
  if (!surface) return refuse('The latest answer asked for no form.');
  if (surface.status !== 'open' && surface.status !== 'pending_delivery') return refuse('That form was already submitted.');
  const fields = surface.spec.form.fields;
  const unknown = Object.keys(values).filter((key) => !fields.some((field) => field.key === key));
  if (unknown.length) return refuse(`No field ${unknown.map((key) => `"${key}"`).join(', ')}. The fields are ${fields.map(({ key }) => `"${key}"`).join(', ')}.`);
  const missing = fields.filter((field) => field.required && !values[field.key]?.trim());
  if (missing.length) return refuse(`${missing.map(({ label }) => `"${label}"`).join(', ')} ${missing.length === 1 ? 'is' : 'are'} required.`);
  return resolved(captured, surface, { choice: 0, values: encodeFormValues(values) }, byUserId, at);
}

function resolved(
  captured: readonly UiSurfaceRecord[],
  surface: UiSurfaceRecord,
  answer: { choice: number; values?: string[] },
  byUserId: string,
  at: number,
): PressedCapture {
  const next: UiSurfaceRecord = {
    ...surface,
    requesterUserId: byUserId,
    status: 'resolved',
    resolution: { byUserId, at, choice: answer.choice, ...(answer.values ? { values: answer.values } : {}) },
    updatedAt: at,
  };
  return {
    ok: true,
    captured: captured.map((entry) => (entry === surface ? next : entry)),
    question: uiResponseTurnText(next, answer, byUserId),
  };
}
