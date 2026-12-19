/**
 * Moves a pending key between the slot families with its connection. Only an
 * Agent edit that changes how the one key is sent loads it.
 */
import { nonEmpty } from '../security/content-validation.ts';
import {
  connectionAccountKeySlotSettingKey,
  connectionAccountSecretSettingKey,
  connectionAccountSlotSettingKeys,
  v2Policy,
} from './connector-secrets.ts';
import type { SettingsStore } from './settings-store.ts';
import type { ConnectionAccountPolicy } from './types.ts';

/**
 * Move a saved key between the slot families when its connection changes how
 * it sends that one key: from the family `from` names to the one `to` names,
 * fenced on the value read, deleting every other slot. A key that changed
 * meanwhile, or none, stays where it is.
 */
export async function moveConnectionAccountKey(
  secretRefId: string,
  from: ConnectionAccountPolicy,
  to: ConnectionAccountPolicy,
  settings: SettingsStore,
  agentEdit: import('./settings-store.ts').AgentSettingsEdit,
): Promise<void> {
  const slotOf = (policy: ConnectionAccountPolicy) =>
    v2Policy(policy) ? connectionAccountKeySlotSettingKey(secretRefId, 1) : connectionAccountSecretSettingKey(secretRefId);
  const source = slotOf(from);
  const target = slotOf(to);
  const value = nonEmpty(await settings.getSetting(source));
  if (!value || source === target) return;
  await settings.applySettingsPatch({
    agentEdit,
    expected: { key: source, value },
    set: [{ key: target, value }],
    delete: connectionAccountSlotSettingKeys(secretRefId).filter((slot) => slot !== target),
  });
}
