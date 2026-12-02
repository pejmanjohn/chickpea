import { isRecord } from '../../../security/content-validation.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../../catalog/index.ts';
import { isGoogleFileCapabilityId, type GoogleFileCapabilityId } from '../../catalog/google-files.ts';
import { GOOGLE_FILE_ID_PATTERN, type GoogleFileId } from '../../google-files.ts';
import type { ManagedGoogleFile, ManagedGoogleFileDescription } from '../../managed.ts';
import { GOOGLE_FILE_RULES, type GoogleFileRule } from './google-file-gate.ts';

const FOLDER = 'application/vnd.google-apps.folder';
const MAX_RESULTS = 25;

/**
 * A 403 whose text says the file refuses this account. Google also answers 403 for rate limits, quotas,
 * missing scopes and a disabled API, so a 403 that names no refusal is no answer about the file.
 */
const FILE_REFUSED =
  /does\s+not\s+have\s+(?:sufficient\s+)?permissions?\b|insufficientFilePermissions|appNotAuthorizedToFile|file\s+not\s+found|\bnotFound\b/i;

/** Runs a capability's own tool and argument mapping, with `overrides` in place of what it maps. */
export type GoogleFileToolRunner = (
  capability: GoogleFileCapabilityId,
  input: Record<string, unknown>,
  overrides?: Record<string, unknown>,
) => Promise<{ data: Record<string, unknown>; failed: boolean; providerStatus?: number; error?: string }>;

type SearchRule = Extract<GoogleFileRule, { phase: 'search' }>;
type DescribeRule = Extract<GoogleFileRule, { phase: 'file' }> & { describe: { fields?: string } };

function rulesOf(toolkit: string): Array<[GoogleFileCapabilityId, GoogleFileRule]> {
  return (MANAGED_CONNECTOR_CATALOG.connector(toolkit)?.capabilities ?? [])
    .flatMap(({ id }): Array<[GoogleFileCapabilityId, GoogleFileRule]> =>
      isGoogleFileCapabilityId(id) ? [[id, GOOGLE_FILE_RULES[id]]] : []);
}

function searchRule(toolkit: string): [GoogleFileCapabilityId, SearchRule] | undefined {
  return rulesOf(toolkit).find((entry): entry is [GoogleFileCapabilityId, SearchRule] => entry[1].phase === 'search');
}

/** The one kind of file this connector opens, or undefined for every kind. */
function connectorMimeType(toolkit: string): string | undefined {
  for (const [, rule] of rulesOf(toolkit)) if ('mimeType' in rule && rule.mimeType) return rule.mimeType;
  return undefined;
}

export function canSearchGoogleFiles(toolkit: string): boolean {
  return searchRule(toolkit) !== undefined;
}

export async function searchGoogleFiles(
  run: GoogleFileToolRunner,
  toolkit: string,
  query: string,
): Promise<ManagedGoogleFile[]> {
  const found = searchRule(toolkit);
  if (!found) throw new Error('This connector does not search files');
  const [capability, rule] = found;
  const result = await run(capability, {
    query: rule.driveQuery ? driveNameQuery(query) : query,
    [rule.size.argument]: MAX_RESULTS,
  });
  if (result.failed) throw new Error('Google file search failed');
  const items = [result.data, result.data.data, result.data.response_data]
    .map((record) => isRecord(record) ? record[rule.collection] : undefined)
    .find(Array.isArray) ?? [];
  return items.flatMap((item): ManagedGoogleFile[] => {
    if (!isRecord(item) || item.trashed === true) return [];
    const id = [item.id, rule.idKey && item[rule.idKey]].find(isGoogleFileId);
    const name = text(item.name) ?? text(item.title);
    const mimeType = text(item.mimeType) ?? rule.mimeType;
    return id && name && mimeType && mimeType !== FOLDER && mimeType.length <= 255 ? [{ id, name, mimeType }] : [];
  }).slice(0, MAX_RESULTS);
}

export async function describeGoogleFile(
  run: GoogleFileToolRunner,
  toolkit: string,
  file: GoogleFileId,
): Promise<ManagedGoogleFileDescription> {
  const found = rulesOf(toolkit)
    .find((entry): entry is [GoogleFileCapabilityId, DescribeRule] => entry[1].phase === 'file' && !!entry[1].describe);
  if (!found) throw new Error('This connector does not describe files');
  const [capability, rule] = found;
  const result = await run(capability, { [rule.argument]: file }, rule.describe.fields ? { fields: rule.describe.fields } : {});
  if (result.failed) {
    if (result.providerStatus === 404 ||
        (result.providerStatus === 403 && FILE_REFUSED.test(result.error ?? ''))) return { kind: 'unavailable' };
    throw new Error('Google did not describe the file');
  }
  const metadata = [result.data, result.data.data, result.data.response_data]
    .find((record) => isRecord(record) && (isRecord(record.properties) || 'title' in record || 'name' in record));
  if (!isRecord(metadata)) throw new Error('Google did not describe the file');
  if (metadata.trashed === true) return { kind: 'unavailable' };
  const name = text(isRecord(metadata.properties) ? metadata.properties.title : undefined) ??
    text(metadata.title) ?? text(metadata.name);
  const mimeType = connectorMimeType(toolkit) ?? text(metadata.mimeType);
  if (!name || !mimeType || mimeType.length > 255) throw new Error('Google did not describe the file');
  return mimeType === FOLDER ? { kind: 'not_a_file' } : { kind: 'found', name, mimeType };
}

/** Drive's query language: a quoted literal escapes its quote and backslash. */
function driveNameQuery(query: string): string {
  const literal = query.replace(/[\\']/g, (char) => `\\${char}`);
  return `name contains '${literal}' and trashed = false and mimeType != '${FOLDER}'`;
}

function isGoogleFileId(value: unknown): value is GoogleFileId {
  return typeof value === 'string' && GOOGLE_FILE_ID_PATTERN.test(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
