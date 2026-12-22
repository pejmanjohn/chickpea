import { escapeSlackControlCharacters } from '../message-format.ts';
import { replyPlace } from '../web-conversation-id.ts';
import type { SlackUiAction } from './interaction-payload.ts';
import type { AskUserSpec, OfferActionsSpec } from './presentation-tools.ts';
import { cardOfSlot, cardRequestButtonAt } from './card-set.ts';
import {
  cardSetRef,
  parseUiOptionValue,
  POST_STEP_KIND,
  uiActionId,
  uiPostStepValue,
  uiBlockId,
  uiValue,
  type ActionsSurfaceSpec,
  type ParsedUiControl,
  type QuestionSurfaceSpec,
  type UiSurfaceRecord,
} from './surface.ts';
import {
  clampDisplay,
  escapeMrkdwn,
  ISO_DATE,
  mrkdwn,
  plain,
  SLACK_CHANNEL_ID,
  SLACK_USER_ID,
  slackTime,
} from './text.ts';

/**
 * Host-owned widgets for model-chosen questions and next steps. The model says
 * what it needs (ask_user / offer_actions); the host picks buttons, a select,
 * checkboxes or a picker, applies the mobile rules, and writes the fallback
 * text that notifications and screen readers see.
 */

type Block = Record<string, unknown>;

export interface RenderedInteractive {
  text: string;
  blocks: Block[];
}

/** The answer index of a "Something else…" reply; option indexes stay below it. */
export const QUESTION_OTHER_CHOICE = 100;
const OTHER_BLOCK = 30;
const SHORT_LABEL = 30;
const MAX_ROW_BUTTONS = 5;
const MAX_CHECKBOXES = 10;

// ── questions ─────────────────────────────────────────────────────────────

export type QuestionWidget =
  | 'buttons'
  | 'option_rows'
  | 'select'
  | 'checkboxes'
  | 'multi_select'
  | 'person'
  | 'people'
  | 'channel'
  | 'channels'
  | 'date';

/** The one widget-mapping decision, shared by render, click and tests. */
export function questionWidget(question: AskUserSpec): QuestionWidget {
  if (question.pick === 'person') return question.multiSelect ? 'people' : 'person';
  if (question.pick === 'channel') return question.multiSelect ? 'channels' : 'channel';
  if (question.pick === 'date') return 'date';
  const options = question.options ?? [];
  if (question.multiSelect) return options.length <= MAX_CHECKBOXES ? 'checkboxes' : 'multi_select';
  if (options.length > MAX_ROW_BUTTONS) return 'select';
  const compact = options.every((option) => !option.description && option.label.length <= SHORT_LABEL);
  return compact ? 'buttons' : 'option_rows';
}

function confirmFor(label: string) {
  return {
    title: plain('Are you sure?', 100),
    text: plain(`${clampDisplay(label, 200)}. This can't be undone.`, 300),
    confirm: plain('Yes, continue', 30),
    deny: plain('Go back', 30),
    style: 'danger',
  };
}

function answerButton(record: UiSurfaceRecord, index: number, label: string, option: {
  recommended?: true;
  destructive?: true;
}): Block {
  return {
    type: 'button',
    action_id: uiActionId('ui', 'question', index),
    text: plain(label),
    value: uiValue(record.id, index),
    ...(option.destructive ? { style: 'danger', confirm: confirmFor(label) } : option.recommended ? { style: 'primary' } : {}),
  };
}

function questionHeader(record: UiSurfaceRecord, question: AskUserSpec): Block {
  return {
    type: 'section',
    block_id: uiBlockId('ui', record.id, 0),
    text: mrkdwn(`*${escapeMrkdwn(question.question)}*`),
  };
}

function whoAnswers(record: UiSurfaceRecord, question: AskUserSpec): Block {
  const who = question.answerFrom === 'thread'
    ? 'Anyone in this thread can answer'
    : `Only <@${record.requesterUserId}> can answer`;
  return { type: 'context', elements: [mrkdwn(`${who} · or reply in this ${replyPlace(record.channelId)}`)] };
}

/** Opens a one-field modal for an answer the options don't cover. */
function otherButton(record: UiSurfaceRecord): Block {
  return {
    type: 'button',
    action_id: uiActionId('ui', 'question_other', 0),
    text: plain('Something else…'),
    value: uiValue(record.id, 0),
  };
}

/** Questions with options take a free-text answer too; pickers already are the answer. */
export function questionTakesOtherAnswer(question: AskUserSpec): boolean {
  return !question.pick && (question.options?.length ?? 0) > 0;
}

function submitButton(record: UiSurfaceRecord): Block {
  return {
    type: 'button',
    action_id: uiActionId('ui', 'question_submit', 0),
    text: plain('Submit'),
    style: 'primary',
    value: uiValue(record.id, 0),
  };
}

function optionObject(record: UiSurfaceRecord, index: number, option: { label: string; description?: string }) {
  return {
    text: plain(option.label),
    value: uiValue(record.id, index),
    ...(option.description ? { description: plain(option.description) } : {}),
  };
}

function questionFallback(record: UiSurfaceRecord, question: AskUserSpec): string {
  const options = question.options ?? [];
  if (options.length) {
    const listed = options.map((option, index) => `${index + 1}. ${escapeMrkdwn(option.label)}`).join(' ');
    const how = question.multiSelect ? 'Reply with the numbers' : 'Reply with a number';
    return `${escapeMrkdwn(question.question)} ${listed}. ${how}, or use the buttons.`;
  }
  const what = question.pick === 'person' ? 'a person' : question.pick === 'channel' ? 'a channel' : 'a date';
  return `${escapeMrkdwn(question.question)} Pick ${what} below, or reply in this ${replyPlace(record.channelId)}.`;
}

function renderOpenQuestion(record: UiSurfaceRecord, question: AskUserSpec, withHeader: boolean): RenderedInteractive {
  const widget = questionWidget(question);
  const options = question.options ?? [];
  const header = questionHeader(record, question);
  const blocks: Block[] = [];
  const controls = uiBlockId('ui', record.id, 1);
  switch (widget) {
    case 'buttons':
      if (withHeader) blocks.push(header);
      blocks.push({
        type: 'actions',
        block_id: controls,
        elements: [
          ...options.map((option, index) => answerButton(record, index, option.label, option)),
          otherButton(record),
        ],
      });
      break;
    case 'option_rows':
      if (withHeader) blocks.push(header);
      options.forEach((option, index) => {
        const description = option.description ? `\n${escapeMrkdwn(option.description)}` : '';
        blocks.push({
          type: 'section',
          block_id: uiBlockId('ui', record.id, index + 1),
          text: mrkdwn(`*${index + 1}. ${escapeMrkdwn(option.label)}*${description}`),
          accessory: answerButton(record, index, 'Choose', option),
        });
      });
      break;
    case 'select':
      blocks.push({
        ...header,
        ...(withHeader ? {} : { text: mrkdwn('Choose one:') }),
        accessory: {
          type: 'static_select',
          action_id: uiActionId('ui', 'question_select', 0),
          placeholder: plain('Choose an option', 150),
          options: options.map((option, index) => optionObject(record, index, option)),
        },
      });
      break;
    case 'checkboxes':
    case 'multi_select':
      if (withHeader) blocks.push(header);
      blocks.push({
        type: 'actions',
        block_id: controls,
        elements: [
          widget === 'checkboxes'
            ? {
                type: 'checkboxes',
                action_id: uiActionId('ui', 'question_multi', 0),
                options: options.map((option, index) => optionObject(record, index, option)),
              }
            : {
                type: 'multi_static_select',
                action_id: uiActionId('ui', 'question_multi', 0),
                placeholder: plain('Choose options', 150),
                options: options.map((option, index) => optionObject(record, index, option)),
              },
          submitButton(record),
          otherButton(record),
        ],
      });
      break;
    case 'person':
    case 'channel':
      blocks.push({
        ...header,
        ...(withHeader ? {} : { text: mrkdwn(widget === 'person' ? 'Choose a person:' : 'Choose a channel:') }),
        accessory: widget === 'person'
          ? { type: 'users_select', action_id: uiActionId('ui', 'question_pick', 0), placeholder: plain('Choose a person', 150) }
          : {
              type: 'conversations_select',
              action_id: uiActionId('ui', 'question_pick', 0),
              placeholder: plain('Choose a channel', 150),
              filter: { include: ['public', 'private'], exclude_external_shared_channels: true, exclude_bot_users: true },
            },
      });
      break;
    case 'people':
    case 'channels':
    case 'date':
      if (withHeader) blocks.push(header);
      blocks.push({
        type: 'actions',
        block_id: controls,
        elements: [
          widget === 'people'
            ? { type: 'multi_users_select', action_id: uiActionId('ui', 'question_pick', 0), placeholder: plain('Choose people', 150) }
            : widget === 'channels'
            ? {
                type: 'multi_conversations_select',
                action_id: uiActionId('ui', 'question_pick', 0),
                placeholder: plain('Choose channels', 150),
                filter: { include: ['public', 'private'], exclude_external_shared_channels: true, exclude_bot_users: true },
              }
            : { type: 'datepicker', action_id: uiActionId('ui', 'question_pick', 0), placeholder: plain('Choose a date', 150) },
          submitButton(record),
        ],
      });
      break;
  }
  if (widget === 'option_rows' || widget === 'select') {
    blocks.push({ type: 'actions', block_id: uiBlockId('ui', record.id, OTHER_BLOCK), elements: [otherButton(record)] });
  }
  blocks.push(whoAnswers(record, question));
  return { text: questionFallback(record, question), blocks };
}

/** Display text for a resolved answer, from the stored spec and values only. */
export function questionAnswerLabel(question: AskUserSpec, values: readonly string[]): string {
  if (question.pick === 'person') return values.map((id) => `<@${id}>`).join(', ');
  if (question.pick === 'channel') return values.map((id) => `<#${id}>`).join(', ');
  if (question.pick === 'date') return values.join(', ');
  const options = question.options ?? [];
  return values.map((value) => options[Number(value)]?.label ?? '?').join(', ');
}

function renderQuestion(record: UiSurfaceRecord, question: AskUserSpec, withHeader: boolean): RenderedInteractive {
  if (record.status === 'open' || record.status === 'pending_delivery') {
    return renderOpenQuestion(record, question, withHeader);
  }
  const header = questionHeader(record, question);
  if (record.status === 'resolved' && record.resolution) {
    const { resolution } = record;
    const values = resolution.values ?? [String(resolution.choice)];
    const other = resolution.choice === QUESTION_OTHER_CHOICE;
    const answer = other ? clampDisplay(values[0] ?? '', 300) : questionAnswerLabel(question, values);
    const shown = question.pick ? answer : other ? `“${escapeMrkdwn(answer)}”` : `*${escapeMrkdwn(answer)}*`;
    const onBehalf = resolution.byUserId !== record.requesterUserId ? ` for <@${record.requesterUserId}>` : '';
    const via = resolution.typed ? ' (typed reply)' : '';
    return {
      text: `${escapeMrkdwn(question.question)} Answered: ${question.pick ? answer : escapeMrkdwn(answer)}.`,
      blocks: [header, {
        type: 'context',
        elements: [mrkdwn(`:white_check_mark: ${shown}, answered by <@${resolution.byUserId}>${onBehalf}${via} · ${slackTime(resolution.at)}`)],
      }],
    };
  }
  return {
    text: `${escapeMrkdwn(question.question)} This question is closed.`,
    blocks: [header, { type: 'context', elements: [mrkdwn('This question is closed.')] }],
  };
}

// ── next-step actions ─────────────────────────────────────────────────────

function renderActions(record: UiSurfaceRecord, { actions: spec, inMessage }: ActionsSurfaceSpec): RenderedInteractive {
  const links = spec.actions
    .map((action, index) => ({ action, index }))
    .filter(({ action }) => action.url);
  const linkButton = ({ action, index }: { action: OfferActionsSpec['actions'][number]; index: number }) => ({
    type: 'button',
    action_id: uiActionId('ui', 'link', index),
    text: plain(action.label),
    url: action.url,
    ...(action.recommended ? { style: 'primary' } : {}),
  });
  const labels = spec.actions.map((action) => escapeMrkdwn(action.label)).join(' · ');
  if (record.status === 'open' || record.status === 'pending_delivery') {
    return {
      text: `Next steps: ${labels}`,
      blocks: [{
        type: 'actions',
        block_id: uiBlockId('ui', record.id, 1),
        elements: spec.actions.map((action, index) => action.url
          ? linkButton({ action, index })
          : {
              type: 'button',
              action_id: uiActionId('ui', inMessage ? POST_STEP_KIND : 'actions', index),
              text: plain(action.label),
              value: (inMessage ? uiPostStepValue : uiValue)(record.id, index),
              ...(action.recommended ? { style: 'primary' } : {}),
            }),
      }],
    };
  }
  const blocks: Block[] = [];
  let text = 'Next steps closed.';
  if (record.status === 'resolved' && record.resolution) {
    const chosen = spec.actions[record.resolution.choice];
    const label = chosen ? escapeMrkdwn(chosen.label) : 'a next step';
    text = `${label}, requested by <@${record.resolution.byUserId}>.`;
    blocks.push({ type: 'context', elements: [mrkdwn(`:leftwards_arrow_with_hook: <@${record.resolution.byUserId}>: ${label}`)] });
  }
  if (!blocks.length && (inMessage || !links.length)) {
    blocks.push({ type: 'context', elements: [mrkdwn('_Suggested next steps closed._')] });
  }
  if (inMessage) blocks[0]!.block_id = uiBlockId('ui', record.id, 1);
  // Link buttons stay usable after the requests close.
  if (links.length) {
    blocks.push({ type: 'actions', block_id: uiBlockId('ui', record.id, 2), elements: links.map(linkButton) });
  }
  return { text, blocks };
}

export function renderInteractiveSurface(
  record: UiSurfaceRecord,
  spec: QuestionSurfaceSpec | ActionsSurfaceSpec,
  options: { withHeader?: boolean } = {},
): RenderedInteractive {
  return spec.kind === 'question'
    ? renderQuestion(record, spec.question, options.withHeader ?? true)
    : renderActions(record, spec);
}

// ── clicks ────────────────────────────────────────────────────────────────

export interface InteractiveAnswer {
  choice: number;
  values?: string[];
}

/**
 * What a click answers, read from the stored spec and the click's own
 * selections. `undefined` means the control is not an answer yet (a checkbox
 * toggled before Submit) or does not belong to this surface; neither consumes.
 */
export function interactiveAnswer(
  record: UiSurfaceRecord,
  control: ParsedUiControl,
  action: Pick<SlackUiAction, 'selected' | 'state' | 'value'>,
): InteractiveAnswer | undefined {
  const spec = record.spec;
  if (spec.kind === 'cards') {
    const slot = control.valueIndex;
    if (control.kind !== 'cards' || slot === undefined) return undefined;
    return cardRequestButtonAt(spec.cards, slot) ? { choice: slot } : undefined;
  }
  if (spec.kind === 'actions') {
    const index = control.valueIndex;
    if ((control.kind !== 'actions' && control.kind !== POST_STEP_KIND) || index === undefined) return undefined;
    const chosen = spec.actions.actions[index];
    return chosen && !chosen.url ? { choice: index } : undefined;
  }
  if (spec.kind !== 'question') return undefined;
  const question = spec.question;
  const widget = questionWidget(question);
  const optionCount = question.options?.length ?? 0;
  const optionIndexes = (values: readonly string[]) => {
    const indexes = values.map((value) => parseUiOptionValue(record.id, value));
    return indexes.every((index) => index !== undefined && index < optionCount)
      ? [...new Set(indexes as number[])].sort((a, b) => a - b)
      : undefined;
  };
  const stateSelection = () => {
    const block = action.state[uiBlockId('ui', record.id, 1)] ?? action.state[uiBlockId('ui', record.id, 0)];
    const element = block?.[uiActionId('ui', widget === 'checkboxes' || widget === 'multi_select' ? 'question_multi' : 'question_pick', 0)];
    return element?.selected ?? [];
  };
  switch (widget) {
    case 'buttons':
    case 'option_rows': {
      const index = control.valueIndex;
      if (control.kind !== 'question' || index === undefined || index >= optionCount) return undefined;
      return { choice: index, values: [String(index)] };
    }
    case 'select': {
      if (control.kind !== 'question_select') return undefined;
      const indexes = optionIndexes(action.selected);
      return indexes?.length === 1 ? { choice: indexes[0]!, values: [String(indexes[0])] } : undefined;
    }
    case 'checkboxes':
    case 'multi_select': {
      if (control.kind !== 'question_submit') return undefined;
      const indexes = optionIndexes(stateSelection());
      return indexes?.length ? { choice: indexes[0]!, values: indexes.map(String) } : undefined;
    }
    case 'person':
    case 'channel': {
      if (control.kind !== 'question_pick') return undefined;
      const pattern = widget === 'person' ? SLACK_USER_ID : SLACK_CHANNEL_ID;
      return action.selected.length === 1 && pattern.test(action.selected[0]!)
        ? { choice: 0, values: [action.selected[0]!] }
        : undefined;
    }
    case 'people':
    case 'channels':
    case 'date': {
      if (control.kind !== 'question_submit') return undefined;
      const selected = stateSelection();
      const pattern = widget === 'people' ? SLACK_USER_ID : widget === 'channels' ? SLACK_CHANNEL_ID : ISO_DATE;
      if (!selected.length || selected.length > 25 || !selected.every((value) => pattern.test(value))) {
        return undefined;
      }
      return { choice: 0, values: widget === 'date' ? [selected[0]!] : [...new Set(selected)] };
    }
  }
}

/**
 * The host-authored turn a click becomes. It quotes the stored question and
 * labels, never text from the click payload, and names who answered.
 */
export function interactiveTurnText(
  record: UiSurfaceRecord,
  spec: QuestionSurfaceSpec | ActionsSurfaceSpec,
  answer: InteractiveAnswer,
  byUserId: string,
): string {
  const reference = `(${spec.kind} ${record.id.slice(0, 8)})`;
  if (spec.kind === 'actions') {
    const label = spec.actions.actions[answer.choice]?.label ?? 'a suggested next step';
    const place = !spec.inMessage ? 'under your previous reply'
      : spec.postStart ? `on your earlier post that begins "${escapeSlackControlCharacters(spec.postStart)}"`
      : 'on your earlier post';
    return `Pressed the suggested next step "${label}" ${place} ${reference}.`;
  }
  const question = spec.question;
  const values = answer.values ?? [String(answer.choice)];
  const forWhom = byUserId !== record.requesterUserId ? ` for <@${record.requesterUserId}>` : '';
  if (answer.choice === QUESTION_OTHER_CHOICE) {
    // Their own words, escaped the way Slack escapes a typed message.
    return `Answered your question "${question.question}"${forWhom} ${reference} in their own words: ${escapeSlackControlCharacters(values[0] ?? '')}`;
  }
  const answered = questionAnswerLabel(question, values);
  return `Answered your question "${question.question}"${forWhom} ${reference}: ${answered}`;
}

/**
 * A card request button: the stored card title and button label, never
 * payload text. The card may sit in any earlier reply; its set ref and number
 * are what update_card takes.
 */
export function cardTurnText(
  record: UiSurfaceRecord,
  spec: Extract<UiSurfaceRecord['spec'], { kind: 'cards' }>,
  answer: InteractiveAnswer,
): string {
  const button = cardRequestButtonAt(spec.cards, answer.choice);
  return `Pressed "${button?.label ?? 'a button'}" on the card "${button?.card.title ?? 'a card'}" (cards ${cardSetRef(record.id)}, card ${cardOfSlot(answer.choice) + 1}).`;
}
