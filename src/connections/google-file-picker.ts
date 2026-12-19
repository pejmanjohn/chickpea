import type { ConfigStore } from '../config/store.ts';
import {
  MAX_MANAGED_RESOURCE_LABEL_NAME,
  resourceConstraintsUnreadable,
  type AgentConnectionBinding,
  type ConnectionAccount,
  type ConnectionAccountManagedPolicy,
} from '../config/types.ts';
import type { ManagedConnectorCatalog } from './catalog/index.ts';
import {
  GoogleFileChoiceError,
  applyGoogleFileChange,
  googleFileLink,
  parseGoogleFileId,
  updateGoogleFileChoice,
  type GoogleFileChange,
} from './google-file-choice.ts';
import {
  GOOGLE_FILE_ID_PATTERN,
  MAX_GOOGLE_FILES,
  readGoogleFileChoice,
  type GoogleFileChoice,
  type GoogleFileId,
  type GoogleFileLabel,
} from './google-files.ts';
import type { ManagedGoogleFileDescription, ManagedGoogleFileFinder } from './managed.ts';
import { ManagedResourceSelectionError } from './store.ts';

const SHEET = 'application/vnd.google-apps.spreadsheet';
const DOC = 'application/vnd.google-apps.document';
const DECK = 'application/vnd.google-apps.presentation';

/** The one kind of file each connector opens; Drive opens every kind. */
export const CONNECTOR_MIME_TYPES: Readonly<Record<string, string | undefined>> = {
  googlesheets: SHEET, googledocs: DOC, googleslides: DECK, googledrive: undefined,
};

const KINDS: Readonly<Record<string, GoogleFileKind>> = {
  [SHEET]: 'spreadsheet', [DOC]: 'document', [DECK]: 'presentation',
};

const NOUNS: Readonly<Record<string, string>> = {
  googlesheets: 'spreadsheet', googledocs: 'document', googleslides: 'presentation', googledrive: 'file',
};

const REFRESH_AT_MOST = 10;
const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;
const REFRESH_WITHIN_MS = 3_000;
const DESCRIBE_AT_ONCE = 5;

const GOOGLE_UNREACHABLE = "Chickpea couldn't reach Google. Try again.";

/** What the picker calls a file Google never named for it. */
const UNNAMED = 'Untitled';

const UNREADABLE_CHOICE =
  "Chickpea can't read the files chosen for this Agent. Disconnect this account, then connect it again to choose files.";

export type GoogleFileKind = 'spreadsheet' | 'document' | 'presentation' | 'file';

/** A file as the browser sees it: named by its Google link, never by its id. */
export interface ChosenGoogleFile {
  link: string;
  name: string;
  kind: GoogleFileKind;
  byAgent: boolean;
  unavailable?: true;
}

export interface AgentFiles {
  mode: 'all' | 'only';
  files: ChosenGoogleFile[];
  limit: number;
  canSearch: boolean;
  /** This Agent's other Google file connections that open these files with no limit. */
  alsoReachedThrough: string[];
}

export interface AgentFileSearch {
  results: Array<{ link: string; name: string; kind: GoogleFileKind; chosen: boolean }>;
  linkRefused?: 'unavailable' | 'not_a_file';
}

export type AgentFileChoice =
  | { mode: 'all' }
  | { mode: 'only'; add: readonly string[]; remove: readonly string[] };

/** One Agent's Google file connection, already authorized. */
export interface GoogleFileConnection {
  config: Pick<
    ConfigStore,
    | 'getAgentConnectionBindingForAccount'
    | 'putAgentConnectionBindingIfUnchanged'
    | 'listAgentConnectionBindings'
    | 'listConnectionAccounts'
  >;
  catalog: ManagedConnectorCatalog;
  account: ConnectionAccount;
  policy: ConnectionAccountManagedPolicy;
  binding: AgentConnectionBinding;
  finder: ManagedGoogleFileFinder | undefined;
}

export class GoogleFileSaveError extends Error {
  readonly name = 'GoogleFileSaveError';

  constructor(readonly code: 'unavailable' | 'not_a_file' | 'full', message: string, readonly link?: string) {
    super(message);
  }
}

type FileQuery =
  | { kind: 'words'; text: string }
  | { kind: 'id'; id: GoogleFileId }
  | { kind: 'link'; id: GoogleFileId; mimeType?: string }
  | { kind: 'not_a_file' };

function parseQuery(raw: string): FileQuery {
  const text = raw.trim();
  if (/^(?:[a-z][a-z0-9+.-]*:\/\/|(?:docs|drive)\.google\.com\/)/i.test(text)) {
    const id = parseGoogleFileId(text);
    if (!id) return { kind: 'not_a_file' };
    const kind = /\/(spreadsheets|document|presentation)\//.exec(text)?.[1];
    const mimeType = kind === 'spreadsheets' ? SHEET : kind === 'document' ? DOC : kind === 'presentation' ? DECK : undefined;
    return { kind: 'link', id, ...(mimeType ? { mimeType } : {}) };
  }
  return GOOGLE_FILE_ID_PATTERN.test(text) ? { kind: 'id', id: text as GoogleFileId } : { kind: 'words', text };
}

/** The stored choice. One the store could not read is refused, never read as all files. */
function storedChoice(connection: GoogleFileConnection): GoogleFileChoice {
  if (resourceConstraintsUnreadable(connection.binding)) throw new ManagedResourceSelectionError('invalid', UNREADABLE_CHOICE);
  return readGoogleFileChoice(connection.binding);
}

export async function agentFiles(connection: GoogleFileConnection, signal?: AbortSignal): Promise<AgentFiles> {
  const choice = storedChoice(connection);
  return view(connection, choice.mode === 'only' ? await refreshed(connection, choice, signal) : choice);
}

/** A bare id that names no file this account opens is searched as words, or, with no search, finds nothing. */
export async function searchAgentFiles(
  connection: GoogleFileConnection,
  raw: string,
  signal?: AbortSignal,
): Promise<AgentFileSearch> {
  const query = parseQuery(raw);
  if (query.kind === 'not_a_file') return { results: [], linkRefused: 'not_a_file' };
  const finder = requireFinder(connection);
  const canSearch = await finder.canSearch(connection.policy.toolkit);
  const choice = storedChoice(connection);
  const result = (id: GoogleFileId, name: string, mimeType: string) => ({
    link: googleFileLink(id, mimeType), name: boundedName(name), kind: kindOf(mimeType),
    chosen: choice.mode === 'only' && choice.files.has(id),
  });
  if (query.kind === 'link' || query.kind === 'id') {
    const described = await describe(connection, finder, query, signal).catch((error: unknown) => {
      if (query.kind === 'id') return undefined;
      throw error;
    });
    if (described?.kind === 'found') return { results: [result(query.id, described.name, described.mimeType)] };
    if (described && query.kind === 'link') return { results: [], linkRefused: described.kind };
  }
  const words = query.kind === 'words' ? query.text : query.id;
  if (!canSearch || !words) return { results: [] };
  const found = await finder.search({ policy: connection.policy, query: words, ...(signal ? { signal } : {}) })
    .catch(() => {
      throw new ManagedResourceSelectionError('unavailable', GOOGLE_UNREACHABLE);
    });
  return { results: found.map(({ id, name, mimeType }) => result(id, name, mimeType)) };
}

export async function setAgentFiles(
  connection: GoogleFileConnection,
  choice: AgentFileChoice,
  signal?: AbortSignal,
  expected?: { binding: AgentConnectionBinding; accountRevision: number },
): Promise<AgentFiles> {
  let change: GoogleFileChange = { kind: 'allow_all' };
  if (choice.mode === 'only') {
    const noun = NOUNS[connection.policy.toolkit] ?? 'file';
    const notAFile = (link: string) =>
      new GoogleFileSaveError('not_a_file', `A link you added isn't a ${noun}. Remove it and try again.`, link);
    const remove = new Set(choice.remove.map((link) => {
      const id = parseGoogleFileId(link);
      if (!id) throw new ManagedResourceSelectionError('invalid', 'A file to remove is not a Google file link');
      return id;
    }));
    const targets = choice.add.map((link) => {
      const query = parseQuery(link);
      if (query.kind !== 'link' && query.kind !== 'id') throw notAFile(link);
      return { link, ...query };
    });
    const finder = targets.length > 0 ? requireFinder(connection) : undefined;
    const add = new Map<GoogleFileId, GoogleFileLabel>();
    const now = Date.now();
    for (let start = 0; finder && start < targets.length; start += DESCRIBE_AT_ONCE) {
      await Promise.all(targets.slice(start, start + DESCRIBE_AT_ONCE).map(async (target) => {
        const described = await describe(connection, finder, target, signal);
        if (described.kind === 'not_a_file') throw notAFile(target.link);
        if (described.kind === 'unavailable') {
          throw new GoogleFileSaveError('unavailable',
            "This Google account can't open a file you added. Remove it and try again.", target.link);
        }
        add.set(target.id, label(described, now));
      }));
    }
    change = { kind: 'edit', add, remove };
  }
  try {
    return await view(connection, await updateGoogleFileChoice(connection.config, connection.account.id, change, expected));
  } catch (error) {
    if (!(error instanceof GoogleFileChoiceError)) throw error;
    if (error.code === 'full') {
      throw new GoogleFileSaveError('full',
        `An Agent can use at most ${MAX_GOOGLE_FILES} files from one connection. Remove some and try again.`);
    }
    if (error.code === 'unreadable') throw new ManagedResourceSelectionError('invalid', UNREADABLE_CHOICE);
    throw new ManagedResourceSelectionError('stale', error.message);
  }
}

async function describe(
  connection: GoogleFileConnection,
  finder: ManagedGoogleFileFinder,
  target: { id: GoogleFileId; mimeType?: string },
  signal: AbortSignal | undefined,
): Promise<ManagedGoogleFileDescription> {
  const opens = CONNECTOR_MIME_TYPES[connection.policy.toolkit];
  if (opens && target.mimeType && target.mimeType !== opens) return { kind: 'not_a_file' };
  let described: ManagedGoogleFileDescription;
  try {
    described = await finder.describe({ policy: connection.policy, file: target.id, ...(signal ? { signal } : {}) });
  } catch {
    throw new ManagedResourceSelectionError('unavailable', GOOGLE_UNREACHABLE);
  }
  return described.kind === 'found' && opens && described.mimeType !== opens ? { kind: 'not_a_file' } : described;
}

/**
 * A file is marked unavailable only when Google said so; no answer in time changes nothing.
 * A file marked unavailable is asked about on every open, so one that came back clears.
 */
async function refreshed(
  connection: GoogleFileConnection,
  choice: Extract<GoogleFileChoice, { mode: 'only' }>,
  signal: AbortSignal | undefined,
): Promise<GoogleFileChoice> {
  const now = Date.now();
  const due = [...choice.files]
    .filter(([, previous]) => previous?.checkedAt === undefined || previous.unavailable ||
      now - previous.checkedAt >= REFRESH_AFTER_MS)
    .sort(([, left], [, right]) => (left?.checkedAt ?? -1) - (right?.checkedAt ?? -1))
    .slice(0, REFRESH_AT_MOST);
  const finder = connection.finder;
  if (!finder || due.length === 0) return choice;
  const deadline = AbortSignal.timeout(REFRESH_WITHIN_MS);
  const expired = new Promise<undefined>((resolve) => deadline.addEventListener('abort', () => resolve(undefined)));
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const learned = new Map<GoogleFileId, GoogleFileLabel>();
  await Promise.all(due.map(async ([id, previous]) => {
    const described = await Promise.race([describe(connection, finder, { id }, bounded).catch(() => undefined), expired]);
    if (described?.kind === 'found') learned.set(id, label(described, now));
    else if (described) learned.set(id, { ...previous, name: previous?.name ?? UNNAMED, unavailable: true, checkedAt: now });
  }));
  if (learned.size > 0) {
    await updateGoogleFileChoice(connection.config, connection.account.id, { kind: 'refresh', labels: learned })
      .catch(() => undefined);
  }
  return applyGoogleFileChange(choice, { kind: 'refresh', labels: learned });
}

async function view(connection: GoogleFileConnection, choice: GoogleFileChoice): Promise<AgentFiles> {
  const opens = CONNECTOR_MIME_TYPES[connection.policy.toolkit];
  const files = choice.mode === 'all' ? [] : [...choice.files].map(([id, known]): ChosenGoogleFile => {
    const mimeType = known?.mimeType ?? opens;
    return {
      link: googleFileLink(id, mimeType),
      name: known?.name ?? UNNAMED,
      kind: kindOf(mimeType),
      byAgent: known?.byAgent === true,
      ...(known?.unavailable ? { unavailable: true as const } : {}),
    };
  }).sort((left, right) => left.name.localeCompare(right.name, 'en', { sensitivity: 'base' }));
  return {
    mode: choice.mode,
    files,
    limit: MAX_GOOGLE_FILES,
    canSearch: await connection.finder?.canSearch(connection.policy.toolkit) ?? false,
    alsoReachedThrough: await alsoReachedThrough(connection),
  };
}

/** Other Google file connections on this Agent with no file limit whose kind of file overlaps this one's. */
async function alsoReachedThrough(connection: GoogleFileConnection): Promise<string[]> {
  const opens = CONNECTOR_MIME_TYPES[connection.policy.toolkit];
  const [bindings, accounts] = await Promise.all([
    connection.config.listAgentConnectionBindings(connection.binding.agentId),
    connection.config.listConnectionAccounts(connection.account.workspaceId),
  ]);
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const labels = bindings.flatMap((binding) => {
    const account = byId.get(binding.connectionAccountId);
    if (!binding.enabled || !account || account.id === connection.account.id || account.lifecycle === 'revoked' ||
        account.policy.kind !== 'managed') return [];
    const connector = connection.catalog.connector(account.policy.toolkit);
    // A choice the store cannot read gives that connection no tools, so it opens nothing.
    if (connector?.reach !== 'googleFiles' || resourceConstraintsUnreadable(binding) ||
        readGoogleFileChoice(binding).mode !== 'all') return [];
    const other = CONNECTOR_MIME_TYPES[connector.toolkit];
    return opens === undefined || other === undefined || other === opens ? [connector.label] : [];
  });
  return [...new Set(labels)];
}

function requireFinder(connection: GoogleFileConnection): ManagedGoogleFileFinder {
  if (!connection.finder) throw new ManagedResourceSelectionError('unavailable', GOOGLE_UNREACHABLE);
  return connection.finder;
}

function label(described: Extract<ManagedGoogleFileDescription, { kind: 'found' }>, now: number): GoogleFileLabel {
  return { name: boundedName(described.name), mimeType: described.mimeType, checkedAt: now };
}

function boundedName(name: string): string {
  return name.trim().slice(0, MAX_MANAGED_RESOURCE_LABEL_NAME);
}

function kindOf(mimeType: string | undefined): GoogleFileKind {
  return (mimeType && KINDS[mimeType]) || 'file';
}
