import { sniffFileKind } from '../files/magic.ts';
import { currentPictureReceiver } from './native-engine-provider.ts';

export const tooLarge = 'This picture is too large to view. Please send a smaller copy or a screenshot of the part that matters.';
export const unsupported = 'I can’t view this picture format. Please send a PNG, JPEG, WebP or GIF.';
export const unavailable = 'I can’t view pictures right now. Please try again later.';
const full = 'I’ve viewed as many pictures as fit in one reply. Please ask about the rest in a new message.';

/** Only the receipt goes back through Flue. The pending call owns the bytes. */
export function toolPicture(callId: string, data: Uint8Array, ordinal = 1): string {
  const receiver = currentPictureReceiver();
  if (!receiver) return unavailable;
  if (data.byteLength > receiver.maxBytes) return tooLarge;
  const kind = sniffFileKind('', data);
  if (kind.kind !== 'image') return unsupported;
  const receipt = `Picture ${ordinal} (${kind.mimeType.slice(6).toUpperCase()}) is attached to this result.`;
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
  const status = receiver.attach(callId, { mediaType: kind.mimeType, bytes }, receipt);
  return status === 'attached' ? receipt : status === 'full' ? full : unavailable;
}
