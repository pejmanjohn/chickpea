import type { ConfigStore } from '../config/store.ts';
import type {
  AgentConnectionBinding,
  AgentConnectionBindingInput,
  ManagedBindingResourceLabel,
} from '../config/types.ts';

declare const googleFileIdBrand: unique symbol;

/** A Google Drive file id as Google spells it: case-sensitive, 10 to 80 of [A-Za-z0-9_-]. */
export type GoogleFileId = string & { readonly [googleFileIdBrand]: true };

/** What Chickpea knows about a chosen file: its name, kind and last check. */
export type GoogleFileLabel = ManagedBindingResourceLabel;

/** The binding resource-constraint key that holds an Agent's chosen Google files. */
export const GOOGLE_FILES_KEY = 'googleFiles';

/** At most this many files in one Agent's choice for one connection. */
export const MAX_GOOGLE_FILES = 256;

const GOOGLE_FILE_ID = /^[A-Za-z0-9_-]{10,80}$/;

/** All files the account can open, or only the listed ones; an empty list reaches only files the Agent creates. */
export type GoogleFileChoice =
  | { mode: 'all' }
  | { mode: 'only'; files: ReadonlyMap<GoogleFileId, GoogleFileLabel | undefined> };

/** A bare file id, or a docs.google.com or drive.google.com link to one file. A folder link is not a file. */
export function parseGoogleFileId(raw: unknown): GoogleFileId | undefined {
  if (typeof raw !== 'string' || raw.length > 2_000) return undefined;
  const value = raw.trim();
  if (GOOGLE_FILE_ID.test(value)) return value as GoogleFileId;
  const link = /^(?:https?:\/\/)?(?:docs|drive)\.google\.com\//i.test(value)
    ? fileIdFromLink(/^https?:\/\//i.test(value) ? value : `https://${value}`)
    : undefined;
  return link !== undefined && GOOGLE_FILE_ID.test(link) ? link as GoogleFileId : undefined;
}

/** The link a person opens for a file, from its kind. */
export function googleFileLink(id: GoogleFileId, mimeType: string | undefined): string {
  switch (mimeType) {
    case 'application/vnd.google-apps.spreadsheet': return `https://docs.google.com/spreadsheets/d/${id}/edit`;
    case 'application/vnd.google-apps.document': return `https://docs.google.com/document/d/${id}/edit`;
    case 'application/vnd.google-apps.presentation': return `https://docs.google.com/presentation/d/${id}/edit`;
    default: return `https://drive.google.com/file/d/${id}/view`;
  }
}

function fileIdFromLink(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  if (host === 'docs.google.com') {
    return /^\/(?:spreadsheets|document|presentation)(?:\/u\/\d+)?\/d\/([^/]+)/.exec(url.pathname)?.[1];
  }
  if (host === 'drive.google.com') {
    if (url.pathname === '/open') return url.searchParams.get('id') ?? undefined;
    return /^\/file(?:\/u\/\d+)?\/d\/([^/]+)/.exec(url.pathname)?.[1];
  }
  return undefined;
}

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

/** The id an entry encodes, when it encodes exactly one. */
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
  return GOOGLE_FILE_ID.test(id) && googleFileEntry(id as GoogleFileId) === entry ? id as GoogleFileId : undefined;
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

function withGoogleFileChoice(binding: AgentConnectionBinding, choice: GoogleFileChoice): AgentConnectionBindingInput {
  const { [GOOGLE_FILES_KEY]: _entries, ...constraints } = binding.resourceConstraints ?? {};
  const { [GOOGLE_FILES_KEY]: _labels, ...labels } = binding.resourceLabels ?? {};
  if (choice.mode === 'all') return { ...binding, resourceConstraints: constraints, resourceLabels: labels };
  const entries: string[] = [];
  const fileLabels: Record<string, GoogleFileLabel> = {};
  for (const [id, label] of choice.files) {
    const entry = googleFileEntry(id);
    entries.push(entry);
    if (label) fileLabels[entry] = label;
  }
  return {
    ...binding,
    resourceConstraints: { ...constraints, [GOOGLE_FILES_KEY]: entries },
    resourceLabels: Object.keys(fileLabels).length > 0 ? { ...labels, [GOOGLE_FILES_KEY]: fileLabels } : labels,
  };
}

/** Every way a choice changes. Each is a delta, so an Admin save and a file the Agent created never undo each other. */
export type GoogleFileChange =
  | { kind: 'allow_all' }
  | { kind: 'edit'; add: ReadonlyMap<GoogleFileId, GoogleFileLabel>; remove: ReadonlySet<GoogleFileId> }
  | { kind: 'keep_created'; id: GoogleFileId; label: GoogleFileLabel }
  | { kind: 'refresh'; labels: ReadonlyMap<GoogleFileId, GoogleFileLabel> };

export class GoogleFileChoiceError extends Error {
  readonly name = 'GoogleFileChoiceError';

  constructor(readonly code: 'full' | 'unreadable' | 'changed') {
    super(code === 'full'
      ? `An Agent can use at most ${MAX_GOOGLE_FILES} files from one connection`
      : code === 'unreadable' ? 'The Google file choice cannot be read' : 'The Google file choice kept changing');
  }
}

/** A new label for a listed file keeps the record that the Agent created it. */
function relabel(previous: GoogleFileLabel | undefined, label: GoogleFileLabel): GoogleFileLabel {
  return previous?.byAgent ? { ...label, byAgent: true } : label;
}

/** The choice after one change: the same object when the change leaves it as it is. */
export function applyGoogleFileChange(choice: GoogleFileChoice, change: GoogleFileChange): GoogleFileChoice {
  switch (change.kind) {
    case 'allow_all':
      return choice.mode === 'all' ? choice : { mode: 'all' };
    case 'edit': {
      const files = new Map(choice.mode === 'only' ? choice.files : []);
      for (const id of change.remove) files.delete(id);
      for (const [id, label] of change.add) files.set(id, relabel(files.get(id), label));
      if (files.size > MAX_GOOGLE_FILES) throw new GoogleFileChoiceError('full');
      return { mode: 'only', files };
    }
    case 'keep_created': {
      if (choice.mode === 'all' || choice.files.has(change.id)) return choice;
      if (choice.files.size >= MAX_GOOGLE_FILES) throw new GoogleFileChoiceError('full');
      return { mode: 'only', files: new Map(choice.files).set(change.id, change.label) };
    }
    case 'refresh': {
      if (choice.mode === 'all') return choice;
      const files = new Map(choice.files);
      for (const [id, label] of change.labels) if (files.has(id)) files.set(id, relabel(files.get(id), label));
      return { mode: 'only', files };
    }
  }
}

type BindingAccess = Pick<ConfigStore, 'getAgentConnectionBindingForAccount' | 'putAgentConnectionBindingIfUnchanged'>;

/**
 * The one writer of a file choice: reads the binding, applies the change,
 * and writes only over the binding it read, reading again after a lost race.
 */
export async function updateGoogleFileChoice(
  config: BindingAccess,
  connectionAccountId: string,
  change: GoogleFileChange,
): Promise<GoogleFileChoice> {
  for (let attempt = 1; ; attempt += 1) {
    const binding = await config.getAgentConnectionBindingForAccount(connectionAccountId);
    if (!binding) throw new GoogleFileChoiceError('changed');
    // A stored map that could not be read must not be saved back as if it were a choice.
    if (binding.resourceConstraints && 'unreadable' in binding.resourceConstraints) {
      throw new GoogleFileChoiceError('unreadable');
    }
    const current = readGoogleFileChoice(binding);
    const next = applyGoogleFileChange(current, change);
    if (next === current) return current;
    if (await config.putAgentConnectionBindingIfUnchanged(binding, withGoogleFileChoice(binding, next))) return next;
    if (attempt === 3) throw new GoogleFileChoiceError('changed');
  }
}

/** What a limited Agent's create made: the file, or that its result did not name one. */
export type FileCreation =
  | { recognized: true; id: GoogleFileId; label: GoogleFileLabel }
  | { recognized: false };

/** What the Agent reads when the file it created could not join its choice. */
export const CREATED_FILE_NOT_KEPT =
  "Created, but this Agent can't open the new file again until someone adds it to its files in Chickpea.";

/**
 * Adds a file the Agent just created to its choice. Never throws, since the
 * file already exists; false when the Agent cannot open it again.
 */
export async function keepCreatedFile(
  config: BindingAccess,
  connectionAccountId: string,
  creation: FileCreation,
): Promise<boolean> {
  if (creation.recognized) {
    try {
      await updateGoogleFileChoice(config, connectionAccountId, {
        kind: 'keep_created', id: creation.id, label: creation.label,
      });
      return true;
    } catch {
      // Reported below; the tool result still succeeds.
    }
  }
  console.warn(JSON.stringify({
    event: 'chickpea.managed_connection.created_file_keep_deferred',
    connectionAccountId,
  }));
  return false;
}
