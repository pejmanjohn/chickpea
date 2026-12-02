import { MAX_MANAGED_RESOURCE_LABEL_NAME } from '../../../config/types.ts';
import { isRecord } from '../../../security/content-validation.ts';
import type { GoogleFileReach } from '../../agent-reach.ts';
import { isGoogleFileCapabilityId, type GoogleFileCapabilityId } from '../../catalog/google-files.ts';
import {
  MAX_GOOGLE_FILES,
  googleFileLink,
  parseGoogleFileId,
  type FileCreation,
  type GoogleFileId,
  type GoogleFileLabel,
} from '../../google-files.ts';

/** The one refusal, whether a file is outside the Agent's choice or does not exist. */
export const GOOGLE_FILE_UNAVAILABLE =
  "That Google file isn't available to this Agent. Search lists the files it can use, and a person who manages the Agent can add more in Chickpea.";
export const GOOGLE_FOLDER_REFUSED =
  "This Agent is limited to chosen files, so it can't use a folder. Leave the folder out.";
export const GOOGLE_SEARCH_ARGUMENT_REFUSED =
  'This Agent is limited to chosen files. Search them by name, without a folder or drive.';
export const GOOGLE_FILES_FULL =
  `This Agent already uses ${MAX_GOOGLE_FILES} files from this connection. Remove some in Chickpea before it creates more.`;

export class GoogleFileRefusal extends Error {
  readonly name = 'GoogleFileRefusal';
}

const SHEET = 'application/vnd.google-apps.spreadsheet';
const DOC = 'application/vnd.google-apps.document';
const DECK = 'application/vnd.google-apps.presentation';

/** Answered from the chosen files, shaped as the provider's own result so the capability's projection runs as usual. */
interface SearchRule {
  phase: 'search';
  size: { argument: 'maxResults' | 'pageSize'; default: number };
  /** Arguments that reach past the chosen files; refused, never ignored. */
  refused: readonly string[];
  collection: 'spreadsheets' | 'documents' | 'files';
  nextPageToken: 'next_page_token' | 'nextPageToken';
  /** Every file this connector lists is of this kind. */
  mimeType?: string;
  idKey?: 'spreadsheetId' | 'documentId';
}

/** The argument names one chosen file, as a bare id or a link. */
interface FileRule {
  phase: 'file';
  argument: 'spreadsheetId' | 'documentId' | 'presentationId' | 'fileId';
}

/** Makes a new file, which joins the Agent's choice. */
interface CreateRule {
  phase: 'create';
  name: 'title' | 'fileName';
  /** A folder is not a chosen file. */
  folder?: 'folderId' | 'parentFolderId';
  /** The file it copies, which must be chosen. */
  from?: 'templatePresentationId';
  mimeType?: string;
}

export type GoogleFileRule = SearchRule | FileRule | CreateRule;

const PRODUCTIVITY_SEARCH = {
  phase: 'search', size: { argument: 'maxResults', default: 10 }, refused: [], nextPageToken: 'next_page_token',
} as const;

/** One rule per Google file capability; a capability without one does not compile. */
export const GOOGLE_FILE_RULES = {
  'sheets.spreadsheets.search': { ...PRODUCTIVITY_SEARCH, collection: 'spreadsheets', mimeType: SHEET, idKey: 'spreadsheetId' },
  'sheets.spreadsheets.metadata': { phase: 'file', argument: 'spreadsheetId' },
  'sheets.values.get': { phase: 'file', argument: 'spreadsheetId' },
  'sheets.tables.query': { phase: 'file', argument: 'spreadsheetId' },
  'sheets.spreadsheets.create': { phase: 'create', name: 'title', folder: 'folderId', mimeType: SHEET },
  'sheets.values.update': { phase: 'file', argument: 'spreadsheetId' },
  'sheets.values.append': { phase: 'file', argument: 'spreadsheetId' },
  'sheets.rows.upsert': { phase: 'file', argument: 'spreadsheetId' },
  'sheets.sheets.add': { phase: 'file', argument: 'spreadsheetId' },
  'docs.documents.search': { ...PRODUCTIVITY_SEARCH, collection: 'documents', mimeType: DOC, idKey: 'documentId' },
  'docs.documents.get': { phase: 'file', argument: 'documentId' },
  'docs.documents.text': { phase: 'file', argument: 'documentId' },
  'docs.documents.export_pdf': { phase: 'file', argument: 'documentId' },
  'docs.documents.create': { phase: 'create', name: 'title', mimeType: DOC },
  'docs.documents.create_markdown': { phase: 'create', name: 'title', mimeType: DOC },
  'docs.documents.insert_text': { phase: 'file', argument: 'documentId' },
  'docs.documents.update_markdown': { phase: 'file', argument: 'documentId' },
  'docs.documents.update_section_markdown': { phase: 'file', argument: 'documentId' },
  'slides.presentations.get': { phase: 'file', argument: 'presentationId' },
  'slides.pages.get': { phase: 'file', argument: 'presentationId' },
  'slides.pages.thumbnail': { phase: 'file', argument: 'presentationId' },
  'slides.presentations.create': { phase: 'create', name: 'title', mimeType: DECK },
  'slides.presentations.create_markdown': { phase: 'create', name: 'title', mimeType: DECK },
  'slides.presentations.copy_template': {
    phase: 'create', name: 'title', folder: 'parentFolderId', from: 'templatePresentationId', mimeType: DECK,
  },
  'slides.presentations.batch_update': { phase: 'file', argument: 'presentationId' },
  'drive.files.search': {
    phase: 'search', size: { argument: 'pageSize', default: 25 }, refused: ['folderId', 'driveId'],
    collection: 'files', nextPageToken: 'nextPageToken',
  },
  'drive.files.metadata': { phase: 'file', argument: 'fileId' },
  'drive.files.read': { phase: 'file', argument: 'fileId' },
  'drive.files.create': { phase: 'create', name: 'fileName' },
} as const satisfies Record<GoogleFileCapabilityId, GoogleFileRule>;

export type GoogleFileDecision =
  | { kind: 'answer'; data: Record<string, unknown> }
  | {
      kind: 'dispatch';
      arguments: Record<string, unknown>;
      /** For a create: the file its successful result names. */
      created?: (data: Record<string, unknown>) => FileCreation;
    };

/**
 * What one call may do under a Google file limit, from its catalog input
 * alone: answer from the chosen files, or dispatch with each file argument
 * rewritten to the id it checked. Throws GoogleFileRefusal.
 */
export function decideGoogleFileCall(
  capability: string,
  reach: GoogleFileReach,
  input: Record<string, unknown>,
): GoogleFileDecision {
  if (!isGoogleFileCapabilityId(capability)) throw new GoogleFileRefusal(GOOGLE_FILE_UNAVAILABLE);
  const rule: GoogleFileRule = GOOGLE_FILE_RULES[capability];
  switch (rule.phase) {
    case 'search':
      return { kind: 'answer', data: searchChosenFiles(rule, reach, input) };
    case 'file':
      return { kind: 'dispatch', arguments: { ...input, [rule.argument]: chosenFile(reach, input[rule.argument]) } };
    case 'create': {
      if (rule.folder && input[rule.folder] !== undefined) throw new GoogleFileRefusal(GOOGLE_FOLDER_REFUSED);
      const arguments_ = rule.from ? { ...input, [rule.from]: chosenFile(reach, input[rule.from]) } : input;
      // Refused before it runs, so a file the Agent creates can always join its choice.
      if (reach.files.size >= MAX_GOOGLE_FILES) throw new GoogleFileRefusal(GOOGLE_FILES_FULL);
      return { kind: 'dispatch', arguments: arguments_, created: (data) => createdFile(rule, data, arguments_) };
    }
  }
}

/** Where a create's result may carry the new file's id; the repo pins no output schema for these tools. */
const CREATED_FILE_ID_KEYS = [
  'spreadsheetId', 'spreadsheet_id', 'documentId', 'document_id', 'presentationId', 'presentation_id', 'id',
] as const;

/** The new file a create's result names, at its top level or one `data` or `response_data` envelope down. */
function createdFile(rule: CreateRule, data: Record<string, unknown>, input: Record<string, unknown>): FileCreation {
  const template = rule.from ? input[rule.from] : undefined;
  for (const record of [data, data.data, data.response_data]) {
    if (!isRecord(record)) continue;
    for (const key of CREATED_FILE_ID_KEYS) {
      const id = parseGoogleFileId(record[key]);
      if (!id || id !== record[key] || id === template) continue;
      const name = [
        record.title, record.name, isRecord(record.properties) ? record.properties.title : undefined, input[rule.name],
      ].find((value): value is string => typeof value === 'string' && value.trim().length > 0) ?? id;
      const mimeType = rule.mimeType ?? [record.mimeType, input.mimeType]
        .find((value): value is string => typeof value === 'string' && value.length > 0 && value.length <= 255) ??
        'text/plain';
      return {
        recognized: true,
        id,
        label: { name: name.trim().slice(0, MAX_MANAGED_RESOURCE_LABEL_NAME), mimeType, byAgent: true },
      };
    }
  }
  return { recognized: false };
}

function chosenFile(reach: GoogleFileReach, raw: unknown): GoogleFileId {
  const id = parseGoogleFileId(raw);
  if (!id || !reach.files.has(id)) throw new GoogleFileRefusal(GOOGLE_FILE_UNAVAILABLE);
  return id;
}

/**
 * Every chosen file, a page at a time: the query orders, never filters, so
 * a file whose name it misses is still on a later page. The page token is
 * the decimal offset of the next page.
 */
function searchChosenFiles(
  rule: SearchRule,
  reach: GoogleFileReach,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (rule.refused.some((argument) => input[argument] !== undefined)) {
    throw new GoogleFileRefusal(GOOGLE_SEARCH_ARGUMENT_REFUSED);
  }
  const size = boundedPageSize(input[rule.size.argument], rule.size);
  const offset = input.pageToken === undefined ? 0 : pageOffset(input.pageToken);
  const terms = searchTerms(input.query);
  const ranked = [...reach.files]
    .map(([id, label]) => ({ id, label, named: terms.length > 0 && namedBy(label?.name, terms) }))
    .sort((left, right) => Number(right.named) - Number(left.named) || byName(left, right));
  const next = offset + size;
  return {
    [rule.collection]: ranked.slice(offset, next).map(({ id, label }) => searchItem(rule, id, label)),
    ...(next < ranked.length ? { [rule.nextPageToken]: String(next) } : {}),
  };
}

function boundedPageSize(raw: unknown, size: SearchRule['size']): number {
  if (raw === undefined) return size.default;
  if (!Number.isInteger(raw) || (raw as number) < 1 || (raw as number) > 100) {
    throw new GoogleFileRefusal(`${size.argument} is invalid`);
  }
  return raw as number;
}

function pageOffset(raw: unknown): number {
  if (typeof raw !== 'string' || !/^(?:0|[1-9]\d{0,2})$/.test(raw) || Number(raw) > MAX_GOOGLE_FILES) {
    throw new GoogleFileRefusal('pageToken is invalid');
  }
  return Number(raw);
}

/** Quoted literals when the query has any, as Drive's query syntax does, else its words. */
function searchTerms(query: unknown): string[] {
  if (typeof query !== 'string') return [];
  const quoted = [...query.matchAll(/'([^']*)'|"([^"]*)"/g)].map((match) => match[1] ?? match[2] ?? '');
  return (quoted.length > 0 ? quoted : query.split(/\s+/))
    .map((term) => term.trim().toLowerCase())
    .filter(Boolean);
}

function namedBy(name: string | undefined, terms: readonly string[]): boolean {
  const lower = name?.toLowerCase();
  return lower !== undefined && terms.every((term) => lower.includes(term));
}

function byName(
  left: { id: GoogleFileId; label: GoogleFileLabel | undefined },
  right: { id: GoogleFileId; label: GoogleFileLabel | undefined },
): number {
  const [a, b] = [left.label?.name, right.label?.name];
  if (a !== b) {
    if (a === undefined) return 1;
    if (b === undefined) return -1;
    const order = a.localeCompare(b, 'en', { sensitivity: 'base' });
    if (order !== 0) return order;
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function searchItem(rule: SearchRule, id: GoogleFileId, label: GoogleFileLabel | undefined): Record<string, unknown> {
  const mimeType = label?.mimeType ?? rule.mimeType;
  return {
    id,
    ...(rule.idKey ? { [rule.idKey]: id } : {}),
    ...(label?.name ? { name: label.name } : {}),
    ...(mimeType ? { mimeType } : {}),
    webViewLink: googleFileLink(id, mimeType),
  };
}
