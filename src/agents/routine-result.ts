/**
 * How a scheduled run ends: its one result, through `submit_routine_result`,
 * kept as the reply's data for the host to deliver. A schedule's preview
 * (test-turn.ts) ends the same way, and its host only reads the result. Kept
 * apart from the routine agent, so a test run never loads routine delivery.
 */
import { useDataWriter, useInstruction, useTool } from '@flue/runtime';
import * as v from 'valibot';

import { ROUTINE_LIMITS } from '../routines/limits.ts';
import { ROUTINE_RESULT_DATA_NAME } from './routine-execution-data.ts';

export const RoutineModelResultSchema = v.strictObject({
  outcome: v.picklist(['succeeded', 'no_op']),
  message: v.string(),
  /** Each posted on its own after `message`, in order. */
  moreMessages: v.optional(v.pipe(v.array(v.string()), v.maxLength(ROUTINE_LIMITS.maxPostsPerRun - 1))),
  changeKey: v.optional(v.string()),
  /** `partial` when a source the task names was unavailable and the message says so. Omitted means complete. */
  completeness: v.optional(v.picklist(['complete', 'partial'])),
});

export type RoutineModelResult = v.InferOutput<typeof RoutineModelResultSchema>;

/** The posts a result makes, by the number the run gave each (1 is message), in order: a blank entry is no post. */
export function routinePostNumbers(result: Pick<RoutineModelResult, 'message' | 'moreMessages'>): number[] {
  return [result.message, ...result.moreMessages ?? []].flatMap((text, index) => text.trim() ? [index + 1] : []);
}

/** A scheduled report is read without anyone checking it first, so a gap must read as a gap. */
export const ROUTINE_UNREAD_SOURCE_INSTRUCTION =
  'When the saved task names a source, such as a Slack List, channel, canvas, document or connected service, and you could not read it or did not read it, report that source as unknown and say why. Never report an unread source as empty, as having nothing due, or as having nothing to report. ' +
  'If other sources still gave verified findings that are useful on their own, deliver them with outcome="succeeded" and completeness="partial": say which source was unavailable and how the gap affects what the reader can decide, and leave out any recommendation that depends on the missing evidence.';

export function useRoutineResult(finish?: (result: RoutineModelResult, callId: string) => Promise<void>): void {
  useInstruction(ROUTINE_UNREAD_SOURCE_INSTRUCTION);
  useInstruction(
    'Finish by calling submit_routine_result. If an internal file-delivery check continues this response, check the files and submit the complete corrected result again. Only the latest submitted result is delivered. Ordinary assistant text and JSON are not a result.',
  );
  const writeResultData = useDataWriter(ROUTINE_RESULT_DATA_NAME, {
    schema: RoutineModelResultSchema,
  });
  useTool({
    name: 'submit_routine_result',
    description: 'Submit the one final result for this routine occurrence. message is its post. Only when the instructions ask for separate posts, each entry of moreMessages is one more post, in order.',
    input: RoutineModelResultSchema,
    output: v.string(),
    run: async ({ data: result, toolCallId }) => {
      if (finish) await finish(result, toolCallId);
      writeResultData(result);
      return { output: 'Routine result submitted.', terminate: true };
    },
  });
}
