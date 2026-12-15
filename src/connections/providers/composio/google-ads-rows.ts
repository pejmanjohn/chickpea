import { isRecord } from '../../../security/content-validation.ts';

/** The rows of a GAQL answer that carry `key`, from a `results` list or a stream of batches. */
export function googleAdsRows(value: unknown, key: string, depth = 0): Record<string, unknown>[] {
  if (depth > 6) return [];
  if (Array.isArray(value)) return value.flatMap((entry) => googleAdsRows(entry, key, depth + 1));
  if (!isRecord(value)) return [];
  if (googleAdsRecord(value, key)) return [value];
  return Object.values(value).flatMap((entry) => googleAdsRows(entry, key, depth + 1));
}

// Google's answer holds its rows in `results` lists, and searchStream leaves the list out of a stream
// element with no rows: that element carries only these query details. With no row found, only
// empty lists and such elements mean the query matched nothing.
const GOOGLE_ADS_QUERY_DETAILS = new Set(
  ['fieldMask', 'requestId', 'queryResourceConsumption'].flatMap((name) => [name, snakeCase(name)]),
);

export function googleAdsResultLists(value: unknown, depth = 0): unknown[][] {
  if (depth > 6) return [];
  if (Array.isArray(value)) return value.flatMap((entry) => googleAdsResultLists(entry, depth + 1));
  if (!isRecord(value)) return [];
  if (googleAdsString(value, 'fieldMask') && Object.keys(value).every((key) => GOOGLE_ADS_QUERY_DETAILS.has(key))) {
    return [[]];
  }
  return Object.entries(value).flatMap(([key, entry]) => key === 'results' && Array.isArray(entry)
    ? [entry]
    : googleAdsResultLists(entry, depth + 1));
}

/** True when an answer with no row is Google saying the query matched nothing. */
export function googleAdsMatchedNothing(value: unknown): boolean {
  const lists = googleAdsResultLists(value);
  return lists.length > 0 && lists.every((list) => list.length === 0);
}

/** A field in Google's JSON (camelCase) or in a snake_case rendering of the same answer. */
export function googleAdsField(record: Record<string, unknown> | undefined, name: string): unknown {
  return record?.[name] ?? record?.[snakeCase(name)];
}

export function googleAdsRecord(record: Record<string, unknown> | undefined, name: string): Record<string, unknown> | undefined {
  const value = googleAdsField(record, name);
  return isRecord(value) ? value : undefined;
}

export function googleAdsString(record: Record<string, unknown> | undefined, name: string): string | undefined {
  const value = googleAdsField(record, name);
  return typeof value === 'string' && value ? value : undefined;
}

// JSON carries int64 as a string; a number is accepted only while it is exact.
export function googleAdsInt64(value: unknown): string | undefined {
  if (typeof value === 'string') return /^-?\d{1,20}$/.test(value) ? value : undefined;
  return Number.isSafeInteger(value) ? String(value) : undefined;
}

export function snakeCase(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}
