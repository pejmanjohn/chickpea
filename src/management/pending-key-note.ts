/**
 * The wake note for a key a person typed that Chickpea saved but doesn't use
 * yet. Loaded only when such a key wakes an Agent, so Worker startup never
 * pays for it.
 */
import type { ConnectionReason } from '../connections/connection-reason.ts';
/** Where the person typed a key: Slack's Add key form, or a setup page from a link. */
export type KeyDoor = 'form' | 'link';

/** What makes a saved key that failed its check work, by why it failed. */
function pendingKeyFix(code: ConnectionReason['code'], connector: string, door: KeyDoor): string {
  const retry = door === 'form' ? 'the form offers Try again' : 'the setup page they have open takes another key';
  switch (code) {
    case 'key_rejected':
    case 'not_permitted':
      return `If the connection's header, value prefix or transport may be wrong, check them against the service's docs and change them with apply_workspace_changes: Chickpea checks the saved key again with the new settings, and the connection is in use once it works, with no new key. If the key itself is wrong, ${retry}.`;
    case 'needs_sign_in':
      return `${retry.charAt(0).toUpperCase()}${retry.slice(1)}, but another key helps only if the service's docs say this server also takes keys or tokens.`;
    case 'path_not_found':
    case 'inconclusive':
      return `To check it where a key can read, call save_connection_key for ${connector} without key and with path set to a read endpoint inside the connection, such as a list endpoint, never the bare prefix: Chickpea checks the saved key there, and the connection is in use once it works, with nothing typed again. If that still fails, call request_setup for ${connector} again with that path, and tell the person in one sentence to use what Chickpea gives them.`;
    case 'mcp_protocol_too_new':
      return 'Another key won\'t help: the server speaks only a newer MCP version than Chickpea does.';
    default:
      return `${retry.charAt(0).toUpperCase()}${retry.slice(1)} once the service answers.`;
  }
}

/**
 * The wake note for a key a person typed that Chickpea saved but doesn't use
 * yet, because its check didn't answer 2xx. Like setupWakeNote, it never holds
 * the key.
 */
export function pendingKeyWakeNote(input: {
  person: string;
  connector: string;
  host: string;
  reason: ConnectionReason;
  door: KeyDoor;
  /** The form was in a web conversation, not in Slack. */
  web?: boolean;
}): string {
  const { person, connector, host, reason, door } = input;
  const where = door === 'form' ? `with Chickpea's Add key form${input.web ? '' : ' in Slack'}` : 'on its setup page';
  const got = reason.evidence.status === undefined ? '' : ` and got HTTP ${reason.evidence.status}`;
  return [
    `Chickpea note, not typed by ${person}: ${person} gave a key for ${connector} ${where}. Chickpea checked it with one request to ${host}${got}: ${reason.summary} Chickpea saved the key, but it is not in use until a check of it works.`,
    `Next step: ${reason.nextStep}`,
    `${pendingKeyFix(reason.code, connector, door)} Reply here in one or two sentences with what you found and what happens next, and never ask them to paste a key here.`,
  ].join('\n\n');
}
