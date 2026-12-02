/**
 * Where a connection's key goes on a request, and what fills its slots: one
 * key, or a value per key part. A check, a turn and a key's save load this
 * module only when they need it, so Worker startup never pays for it.
 */
import { createHash } from 'node:crypto';

import {
  canonicalKeySending,
  isHeaderPart,
  keyPartsOf,
  keySlotCount,
  keySlotFamily,
  type ApiKeyPolicy,
  type KeyPolicy,
  type KeyQueryParam,
  type TypedKey,
} from './key-sending.ts';

const valuesOf = (key: TypedKey): readonly string[] => typeof key === 'string' ? [key] : key;

/**
 * A digest of the key parts a form shows, in order: each one's label and
 * where it goes. A form fills part N with its field N, so a setup page or Add
 * key form drawn before the parts changed is refused rather than send a value
 * where the form didn't say.
 */
export function keyPartsLayout(policy: KeyPolicy): string | undefined {
  const parts = keyPartsOf(policy);
  if (!parts) return undefined;
  const canonical = JSON.stringify(canonicalKeySending({ kind: 'parts', parts: [...parts] }));
  return createHash('sha256').update(canonical).digest('base64url').slice(0, 22);
}

/**
 * The values a key fills its policy's slots with, in slot order, trimmed: one
 * for the legacy slot or a one-key v2 policy, one per part for key parts.
 * Undefined when a value is missing or blank, or there are too many.
 */
export function keySlotValues(policy: KeyPolicy, key: TypedKey): string[] | undefined {
  const values = valuesOf(key).map((value) => value.trim());
  const count = keySlotFamily(policy) === 'v2' ? keySlotCount(policy) : 1;
  return values.length === count && values.every(Boolean) ? values : undefined;
}

/**
 * Where an API request carries a connection's key: the header its legacy
 * fields name, after their prefix; or each key part in its own header, after
 * its prefix, or query parameter. `keyValues` is the key as typed, which
 * redaction removes whatever prefix it was sent after. Undefined when the key
 * doesn't fit, so nothing is sent.
 */
export function apiKeyPlacement(
  policy: Pick<ApiKeyPolicy, 'headerName' | 'headerValuePrefix' | 'authMode' | 'keySending'>,
  key: TypedKey,
): { headerValue?: string; keyHeaders?: Record<string, string>; query?: KeyQueryParam[]; keyValues: readonly string[] } | undefined {
  const values = valuesOf(key);
  const { keySending } = policy;
  if (policy.authMode === 'oauth' || keySending?.kind !== 'parts') {
    return values.length === 1 && values[0]
      ? { headerValue: (policy.headerValuePrefix ?? '') + values[0], keyValues: values }
      : undefined;
  }
  if (values.length !== keySending.parts.length || !values.every(Boolean)) return undefined;
  const keyHeaders: Record<string, string> = {};
  const query: KeyQueryParam[] = [];
  keySending.parts.forEach((part, index) => {
    if (isHeaderPart(part)) keyHeaders[part.header] = (part.prefix ?? '') + values[index]!;
    else query.push({ name: part.query, value: values[index]! });
  });
  return { ...(Object.keys(keyHeaders).length ? { keyHeaders } : {}), ...(query.length ? { query } : {}), keyValues: values };
}
