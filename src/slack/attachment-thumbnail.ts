import { sniffFileKind } from '../files/magic.ts';

/** Slack's previews can be a different format from the upload. A stale or
 * oversized preview doesn't prevent a smaller one from being useful. */
export async function slackThumbnail(
  file: Record<string, unknown>,
  download: (source: string) => Promise<Uint8Array>,
  signal: AbortSignal,
) {
  for (const size of [1024, 960, 800, 720, 480, 360]) {
    const source = file['thumb_' + size];
    if (typeof source !== 'string') continue;
    try {
      const bytes = await download(source);
      const kind = sniffFileKind('', bytes);
      if (kind.kind === 'image') return { bytes, contentType: kind.mimeType };
    } catch {
      signal.throwIfAborted();
    }
  }
}
