import {
  hasCredentialLikeContent,
  hasDisallowedControlCharacter,
} from '../security/content-validation.ts';
import { stripLeadingUserMentions } from '../slack/command-address.ts';
import { isOpaqueRoutineId } from './ids.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import {
  RoutineStateError,
  type RoutineRequestProvenance,
  type RoutineRequestProvenanceInput,
} from './types.ts';

const SLACK_TIMESTAMP = /^\d{1,16}\.\d{1,9}$/;

/**
 * The event id a request typed in a web chat is kept under: this prefix and a
 * digest of the web event. It is the request's mark: no Slack event id starts so.
 */
export const WEB_CHAT_REQUEST_EVENT_PREFIX = 'web_';

export function typedInWebChat(provenance: Pick<RoutineRequestProvenance, 'eventId'>): boolean {
  return provenance.eventId.startsWith(WEB_CHAT_REQUEST_EVENT_PREFIX);
}

// Only an event known to have been typed in the destination Channel is
// quotable. Older Slack saves cannot distinguish a DM approval from a
// Channel request. Keep those private, including their guessable hash.
export const CHANNEL_REQUEST_EVENT_PREFIX = 'channel_';

/** A request typed in a DM and answered by an Agent it was handed to, or by the second Agent it names. Never quotable. */
export const DM_REQUEST_EVENT_PREFIX = 'dm_';

export function quotableProvenance(
  provenance: RoutineRequestProvenance | null,
): RoutineRequestProvenance | Omit<RoutineRequestProvenance, 'requestHash'> | null {
  if (!provenance || provenance.eventId.startsWith(CHANNEL_REQUEST_EVENT_PREFIX) || provenance.sourceKind === 'slack_clone') return provenance;
  const { requestHash: _kept, ...quotable } = provenance;
  return { ...quotable, requestText: null };
}

export function validateRoutineRequestProvenanceInput(
  input: RoutineRequestProvenanceInput,
): RoutineRequestProvenanceInput {
  const requestText = input.requestText.trim();
  if (
    !['slack_request', 'slack_clone'].includes(input.sourceKind) ||
    !['current_request', 'previous_revision', 'cloned_revision'].includes(input.authoritySource) ||
    !isOpaqueRoutineId(input.eventId) ||
    !SLACK_TIMESTAMP.test(input.messageTs) ||
    !SLACK_TIMESTAMP.test(input.threadTs) ||
    !requestText
  ) {
    throw invalid('routine_provenance_invalid', 'Routine request provenance is invalid.');
  }
  if (
    new TextEncoder().encode(requestText).byteLength > ROUTINE_LIMITS.maxSourceRequestBytes ||
    hasDisallowedControlCharacter(requestText)
  ) {
    throw invalid('routine_provenance_invalid', 'The original routine request is not safe to retain.');
  }
  if (hasCredentialLikeContent(requestText)) {
    throw invalid(
      'routine_credential_rejected',
      'Routine requests cannot contain credentials. Configure a channel connection instead.',
    );
  }
  const sourceRoutineId = input.sourceRoutineId ?? null;
  const sourceRoutineVersion = input.sourceRoutineVersion ?? null;
  if (
    (sourceRoutineId !== null && !isOpaqueRoutineId(sourceRoutineId)) ||
    (sourceRoutineVersion !== null && (!Number.isSafeInteger(sourceRoutineVersion) || sourceRoutineVersion < 1)) ||
    ((sourceRoutineId === null) !== (sourceRoutineVersion === null))
  ) {
    throw invalid('routine_provenance_invalid', 'Routine request provenance is invalid.');
  }
  return {
    ...input,
    requestText,
    sourceRoutineId,
    sourceRoutineVersion,
  };
}

/**
 * Previous authority is available only for edits whose intent deliberately
 * omits taskText. The command layer selects this source only in that case.
 */
export function assertRoutineTaskBoundToPrevious(
  taskText: string,
  previousTaskText: string,
  _requestText: string,
): void {
  if (normalizeAuthorityText(taskText) !== normalizeAuthorityText(previousTaskText)) {
    throw invalid(
      'routine_source_authority_mismatch',
      'The normalized routine task must exactly match its prior task.',
    );
  }
}

export function normalizeAuthorityText(text: string): string {
  return stripLeadingUserMentions(text)
    .trim()
    .replace(/\s+/g, ' ');
}

function invalid(code: string, message: string): RoutineStateError {
  return new RoutineStateError(code, message);
}
