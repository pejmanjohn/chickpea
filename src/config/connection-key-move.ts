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
import { getSettingsStore, type PlatformEnv } from './state-backend.ts';
import type { ConnectionAccountPolicy } from './types.ts';

/**
 * Move a saved key between the slot families when its connection changes how
 * it sends that one key: read it from the family `from` names and write it to
 * the one `to` names, fenced on the value read, deleting every other slot. A
 * key that changed meanwhile isn't moved. Answers whether a key moved.
 */
export async function moveConnectionAccountKey(
  secretRefId: string,
  from: ConnectionAccountPolicy,
  to: ConnectionAccountPolicy,
  env?: PlatformEnv,
  store?: SettingsStore,
): Promise<boolean> {
  const slotOf = (policy: ConnectionAccountPolicy) =>
    v2Policy(policy) ? connectionAccountKeySlotSettingKey(secretRefId, 1) : connectionAccountSecretSettingKey(secretRefId);
  const source = slotOf(from);
  const target = slotOf(to);
  const settings = store ?? getSettingsStore(env);
  const value = nonEmpty(await settings.getSetting(source));
  if (!value) return false;
  if (source === target) return true;
  return settings.applySettingsPatch({
    expected: { key: source, value },
    set: [{ key: target, value }],
    delete: connectionAccountSlotSettingKeys(secretRefId).filter((slot) => slot !== target),
  });
}

