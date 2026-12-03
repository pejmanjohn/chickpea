/**
 * Every Slack message the Work Board posts carries a block whose `block_id`
 * starts with this prefix. Only host code sets block ids, so a model cannot
 * make its own reply read as a board post. Readers check it only on messages
 * from this installation's own bots (thread-context.ts), where it marks host
 * text (a task card, a question, a completion) that no Agent wrote.
 */
export const BOARD_BLOCK_ID_PREFIX = 'chickpea.board.v1.';

/** A board block's id: the post's kind, its task, and which part of it; structural tokens only, like every host id. */
export const BOARD_BLOCK_ID_PATTERN =
  /^chickpea\.board\.v1\.(?:card|complete|ask)\.bt_[0-9a-f-]{36}(?:\.(?:progress|labels|meta|outcome|answer|actions|status))?$/;

/**
 * The Answer button on a question's card, and the form it opens. Host code
 * answers both, never an Agent's turn; the shared gateway forwards only
 * `chickpea.host.v1.` clicks and `chickpea.ui.v1.` forms.
 */
export const BOARD_ANSWER_ACTION_ID = 'chickpea.host.v1.board_answer.0';
export const BOARD_ANSWER_CALLBACK_ID = 'chickpea.ui.v1.board_answer';

/** The Answer button's value: its task and its question, structural tokens only. */
export const BOARD_ANSWER_VALUE_PATTERN = /^(bt_[0-9a-f-]{36}):(bq_[0-9a-f-]{36})$/;

export function isBoardAnswerAction(actionId: string): boolean {
  return actionId === BOARD_ANSWER_ACTION_ID;
}

/** Whether a Slack message's blocks mark it as a Work Board post. */
export function isBoardPost(blocks: unknown): boolean {
  return Array.isArray(blocks) && blocks.some((block) => {
    const id = typeof block === 'object' && block !== null ? (block as { block_id?: unknown }).block_id : undefined;
    return typeof id === 'string' && id.startsWith(BOARD_BLOCK_ID_PREFIX);
  });
}
