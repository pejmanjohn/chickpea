import { sniffFileKind } from '../files/magic.ts';
import { createByteBudget, openZip, printableZipPath, type ZipProblem } from '../files/zip.ts';
import { formatBytes } from './message-text.ts';
import type { FileHandle } from './thread-files.ts';

export const MAX_LISTED_ARCHIVE_ENTRIES = 200;
/** Long paths are cut for display; 200 such lines still fit one attachment's character limit. */
const MAX_DISPLAYED_PATH_CHARACTERS = 255;

/**
 * An entry path as models and people see it: unprintable characters replaced
 * and long paths cut. A read accepts this form as well as the exact path.
 */
export function displayPath(path: string): string {
  const characters = Array.from(printableZipPath(path));
  return characters.length > MAX_DISPLAYED_PATH_CHARACTERS
    ? `${characters.slice(0, MAX_DISPLAYED_PATH_CHARACTERS).join('')}…`
    : characters.join('');
}

/**
 * The archive's file list for the attachment analysis: path, kind by name, and
 * size for at most 200 files, then a count of the rest. Nothing is inflated.
 * When requested, collect only unambiguous original paths from these lines.
 */
export function archiveListing(
  bytes: Uint8Array, handle: FileHandle, preview?: { truncated: boolean }, listedPaths?: string[],
): string {
  const archive = openZip(bytes, { maxEntryBytes: 0, budget: createByteBudget(0) });
  const exact = listedPaths && new Map<string, boolean>();
  const lines = [`Zip archive ${handle}: its file list, not file contents.`];
  if (archive.entries.length === 0) lines.push('It has no files.');
  else lines.push(`${archive.entries.length.toLocaleString('en-US')} ${archive.entries.length === 1 ? 'file' : 'files'}:`);
  for (const entry of archive.entries.slice(0, MAX_LISTED_ARCHIVE_ENTRIES)) {
    const path = displayPath(entry.path);
    if (preview && path !== entry.path) preview.truncated = true;
    // Count every displayed name, including aliases. A later collision
    // disqualifies the earlier line even when that first path was literal.
    if (exact) exact.set(path, !exact.has(path) && path === entry.path && !/[\u2028\u2029\ufffd]/u.test(path));
    lines.push(`- ${path} (${sniffFileKind(entry.path).kind}, ${formatBytes(entry.size)})`);
  }
  if (exact && listedPaths) {
    for (const entry of archive.refused) exact.delete(entry.path);
    for (const [path, unique] of exact) if (unique) listedPaths.push(path);
  }
  const unlisted = archive.entries.length - MAX_LISTED_ARCHIVE_ENTRIES;
  if (preview && (unlisted > 0 || archive.refused.length)) preview.truncated = true;
  if (unlisted > 0) lines.push(`${unlisted.toLocaleString('en-US')} more files are not listed.`);
  if (archive.refused.length > 0) {
    lines.push(`${archive.refused.length.toLocaleString('en-US')} more entries were left out because they repeat a path, share data with another file, or have control characters in their names.`);
  }
  return lines.join('\n');
}

/** What the Agent can tell the person when an archive, or a file inside it, cannot be read. */
export function archiveProblemMessage(problem: ZipProblem): string {
  const rezip = 'Ask for the archive re-created with standard zip compression, or for the files attached directly.';
  switch (problem.code) {
    case 'encrypted':
      return 'This archive is password-protected. Ask for it again without a password, or for the files attached directly.';
    case 'not_a_zip':
    case 'zip64':
    case 'split':
    case 'damaged':
    case 'unsafe_path':
      return `This archive uses a zip format Chickpea cannot read. ${rezip}`;
    case 'too_many_entries':
      return `This archive has more than ${problem.limit.toLocaleString('en-US')} files. Ask for a smaller archive.`;
    case 'unsupported_method':
      return `This file uses zip compression method ${problem.method}, which Chickpea cannot read. ${rezip}`;
    case 'entry_too_large':
      return `This file unpacks to ${formatBytes(problem.size)}, over the ${formatBytes(problem.limit)} limit. Ask for it split or attached directly.`;
    case 'header_mismatch':
    case 'size_mismatch':
    case 'inflate_failed':
      return `This file is damaged inside the archive. ${rezip}`;
    case 'budget_exceeded':
      return 'This file is over the size limit for one read. Ask for it attached directly.';
  }
}
