import { sniffFileKind } from '../files/magic.ts';
import type { ImageArtifactResult } from '../sandbox/image-tool.ts';
import { currentPictureReceiver } from './native-engine-provider.ts';

export const tooLarge = 'This picture is too large to view. Please send a smaller copy or a screenshot of the part that matters.';
export const unsupported = 'I can’t view this picture format. Please send a PNG, JPEG, WebP or GIF.';
export const unavailable = 'I can’t view pictures right now. Please try again later.';
const full = 'I’ve viewed as many pictures as fit in one reply. Please ask about the rest in a new message.';

type AttachedImages = Extract<ImageArtifactResult, { attached: true }>;

/** Only the receipt goes back through Flue. The pending call owns the bytes. */
export function toolPicture(callId: string, data: Uint8Array, ordinal: number | string = 1, result?: AttachedImages): string {
  const receiver = currentPictureReceiver();
  if (!receiver) return unavailable;
  if (data.byteLength > receiver.maxBytes) return tooLarge;
  const kind = sniffFileKind('', data);
  if (kind.kind !== 'image') return unsupported;
  const label = typeof ordinal === 'number' ? `Picture ${ordinal}` : ordinal;
  const receipt = `${label} (${kind.mimeType.slice(6).toUpperCase()}) is attached to this result.`;
  try {
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
    const output = result ? { ...result, picture: receipt } : receipt;
    const status = receiver.attach(callId, { mediaType: kind.mimeType, bytes }, output);
    return status === 'attached' ? receipt : status === 'full' ? full : unavailable;
  } catch {
    // A failed preview cannot undo delivery or expose the picture in an error.
    return unavailable;
  }
}

/** Report a handoff, never a visual verdict. Keep checkpointed files intact. */
export function showGeneratedPicture(
  callId: string, result: AttachedImages, bytes: Uint8Array | undefined,
) {
  result.files = result.files.map(({ inspection, ...file }) => file);
  result.picture = bytes ? toolPicture(callId, bytes, 1, result) : unavailable;
}
