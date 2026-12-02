import type { AgentConnectionBinding, ManagedBindingResourceLabel } from '../config/types.ts';

declare const googleFileIdBrand: unique symbol;

/** A Google Drive file id as Google spells it: case-sensitive, 10 to 80 of [A-Za-z0-9_-]. */
export type GoogleFileId = string & { readonly [googleFileIdBrand]: true };

/** What Chickpea knows about a chosen file: its name, kind and last check. */
export type GoogleFileLabel = ManagedBindingResourceLabel;

/** The binding resource-constraint key that holds an Agent's chosen Google files. */
export const GOOGLE_FILES_KEY = 'googleFiles';

/** At most this many files in one Agent's choice for one connection. */
export const MAX_GOOGLE_FILES = 256;

export const GOOGLE_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{10,80}$/;

/** All files the account can open, or only the listed ones; an empty list reaches only files the Agent creates. */
export type GoogleFileChoice =
  | { mode: 'all' }
  | { mode: 'only'; files: ReadonlyMap<GoogleFileId, GoogleFileLabel | undefined> };

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/**
 * A file's binding entry: the lowercase, unpadded base32 of its id. Ids are
 * case-sensitive and binding entries are lowercase, and an 80-character id
 * still fits the 128-character entry, so an older reader keeps the entry
 * as it is and refuses the connection for the key it does not know.
 */
export function googleFileEntry(id: GoogleFileId): string {
  let entry = '';
  let bits = 0;
  let buffer = 0;
  for (const byte of new TextEncoder().encode(id)) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      entry += BASE32[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  return bits > 0 ? entry + BASE32[(buffer << (5 - bits)) & 31] : entry;
}

function googleFileIdFromEntry(entry: unknown): GoogleFileId | undefined {
  if (typeof entry !== 'string' || !/^[a-z2-7]{16,128}$/.test(entry)) return undefined;
  let id = '';
  let bits = 0;
  let buffer = 0;
  for (const char of entry) {
    buffer = (buffer << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      id += String.fromCharCode((buffer >>> (bits - 8)) & 255);
      bits -= 8;
      buffer &= (1 << bits) - 1;
    }
  }
  return GOOGLE_FILE_ID_PATTERN.test(id) && googleFileEntry(id as GoogleFileId) === entry ? id as GoogleFileId : undefined;
}

/** An Agent's file choice on one binding. An entry that does not decode is dropped, which only narrows. */
export function readGoogleFileChoice(
  binding: Pick<AgentConnectionBinding, 'resourceConstraints' | 'resourceLabels'>,
): GoogleFileChoice {
  const entries: unknown = binding.resourceConstraints?.[GOOGLE_FILES_KEY];
  if (entries === undefined) return { mode: 'all' };
  const labels = binding.resourceLabels?.[GOOGLE_FILES_KEY] ?? {};
  const files = new Map<GoogleFileId, GoogleFileLabel | undefined>();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const id = googleFileIdFromEntry(entry);
    if (id && !files.has(id)) files.set(id, Object.hasOwn(labels, entry) ? labels[entry] : undefined);
  }
  return { mode: 'only', files };
}
