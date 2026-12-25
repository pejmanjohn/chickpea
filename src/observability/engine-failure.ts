import { exitCause, exitCauses } from './engine-exit.ts';
import { CoreError } from '../core-error.ts';
import type { EngineLinkRefusal, EngineReport } from '../sandbox/native/engine-contract.ts';
import { ENGINE_BLOCKS, ENGINE_STOPS, engineStop } from '../sandbox/native/engine-ending.ts';

// These tokens cross Flue as text. Keep them free of status numbers and retry hints.
const links = {
  capacity: 'engine_link_capacity',
  busy: 'engine_link_busy',
  no_grant: 'engine_link_no_grant',
  expired: 'engine_link_expired',
  lost: 'engine_link_lost',
  unavailable: 'engine_link_unavailable',
  launch_limit: 'engine_link_launch_limit',
} as const satisfies Record<EngineLinkRefusal, string>;
export const engineStepCauses = [
  'engine_tool_history_limit', 'engine_tool_binding_invalid', 'engine_session_ended', 'engine_erase_unconfirmed',
  'engine_text_part', 'engine_request_missing', 'engine_file_check_invalid', 'engine_turn_invalid',
  'engine_file_check_mismatch', 'engine_turn_missing', 'engine_access_ended', 'engine_single_launch',
  'engine_file_check_unexpected', 'engine_previous_answer_limit', 'engine_follow_up_expected',
  'engine_history_limit', 'engine_summary_incomplete', 'engine_summary_state', 'engine_summary_limit',
  'engine_result_mismatch', 'engine_request_changed', 'engine_memory_isolation', 'engine_tool_withdrawn',
  'engine_replacement_invalid', 'engine_restore_unavailable', 'engine_concurrent_step', 'engine_session_missing',
  'engine_answer_prefix', 'engine_follow_up_receipt', 'engine_answer_unpermitted', 'engine_answer_diverged',
  'engine_revocation_unconfirmed', 'engine_prefix_interrupted', 'engine_worker_stopped', 'engine_sequence',
  'engine_second_request', 'engine_tool_not_bound', 'engine_tool_no_permit', 'engine_tool_duplicate_call',
  'engine_tool_in_summary', 'engine_tool_placeholder_mounted', 'engine_routine_result', 'engine_routine_access', 'engine_stop_unconfirmed',
  'engine_usage_duplicate', 'engine_usage_missing', 'engine_final_text_invalid', 'engine_tool_invalid',
  'engine_usage_unknown', 'engine_usage_unreported', 'engine_summary_predecessor', 'engine_summary_closed',
  'engine_summary_usage', 'engine_summary_tool', 'engine_summary_blank', 'engine_launch_refused',
  'engine_report_unavailable', 'engine_credential_rejected', 'engine_credential_renewal', 'engine_reply_invalid',
  'engine_reply_foreign', 'engine_scope_missing', 'engine_purpose_refused',
  ...exitCauses, ...Object.values(links), 'other',
] as const;
export type EngineStepCause = typeof engineStepCauses[number];

export function knownStepCause(value: unknown) {
  return engineStepCauses.find(word => word === value);
}

export class EngineStepError extends CoreError {
  constructor(readonly reason: Exclude<EngineStepCause, 'other'>) {
    super('Slack worker failed.');
  }
}

export function linkCause(reason: EngineLinkRefusal, failure?: unknown) {
  if (reason === 'lost') return exitCause(failure) ?? links.lost;
  return Object.hasOwn(links, reason) ? links[reason] : 'other';
}

export function engineEnding(ending?: EngineReport['ending']) {
  const blocks = ENGINE_BLOCKS.filter(block => Array.isArray(ending?.blocks) && ending.blocks.includes(block));
  return { stopReason: engineStop(ending?.stop), blocks: blocks.join('+') || 'none' };
}
export type EngineEnding = ReturnType<typeof engineEnding>;

// Both the serialized settlement and the subsequent transition RPC are untrusted.
export function closedEnding(ending?: EngineEnding) {
  if (!ending) return;
  const { stopReason, blocks } = ending;
  if (!ENGINE_STOPS.includes(stopReason) || typeof blocks !== 'string' || blocks.length > 40) return;
  const words = blocks.split('+');
  if (blocks !== 'none' && ENGINE_BLOCKS.filter(b => words.includes(b)).join('+') !== blocks) return;
  return { stopReason, blocks };
}

export function withEnding(marker: string, ending?: EngineEnding) {
  const prefix = ending ? `Engine reply (${ending.stopReason}/${ending.blocks}). ` : '';
  return prefix + marker;
}

export function stepMarker(reason: EngineStepCause, ending?: EngineEnding) {
  const word = knownStepCause(reason) ?? 'other';
  return withEnding(`Slack worker failed (${word}).`, ending);
}

export function readStepMarker(text: unknown) {
  if (typeof text !== 'string') return;
  const match = /Slack worker failed \(([a-z_]+)\)\.$/.exec(text.slice(-180));
  if (!match) return;
  const cause = knownStepCause(match[1]);
  if (!cause) return;
  return { cause, ...replyFields(text) };
}

export function replyFields(text: unknown) {
  if (typeof text !== 'string') return {};
  const match = /Engine reply \(([a-z_]+)\/([a-z_+]+)\)\. Slack worker failed \([a-z_=0-9]+\)\.$/.exec(text.slice(-180));
  const ending = match && closedEnding({ stopReason: match[1] as EngineEnding['stopReason'], blocks: match[2]! });
  return ending ? { ending } : {};
}
