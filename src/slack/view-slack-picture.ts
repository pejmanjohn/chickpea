import { currentPictureReceiver } from '../agents/native-engine-provider.ts';
import { sniffFileKind } from '../files/magic.ts';
import { MAX_ENGINE_IMAGE_BYTES } from '../sandbox/native/practice-worker.ts';
import { readForAnalysis, safeFailureCode, validateReadEnvelope } from './attachment-normalization.ts';
import type { GatewayAttachmentRead } from './gateway/client.ts';
import type { ReadSlackFileToolOptions } from './slack-file-tool.ts';

const tooLarge = 'This picture is too large to view. Please send a smaller copy or a screenshot of the part that matters.';
const unsupported = 'I can’t view this picture format. Please send a PNG, JPEG, WebP or GIF.';
const unavailable = 'I can’t view pictures right now. Please try again later.';
const full = 'I’ve viewed as many pictures as fit in one reply. Please ask about the rest in a new message.';

/** A view never enters the opened-file cache. An ordinary file still gets its normal read. */
export async function viewSlackPicture(
  options: ReadSlackFileToolOptions, fileId: string, ordinal: number, callId: string, signal?: AbortSignal,
): Promise<string | GatewayAttachmentRead> {
  const receive = currentPictureReceiver();
  if (!receive) return unavailable;
  try {
    const client = await options.client();
    let read: GatewayAttachmentRead;
    try {
      // Use the existing request first. Even gateways predating thumbnail
      // support can serve small originals without a new representation.
      read = await readForAnalysis(client, fileId, MAX_ENGINE_IMAGE_BYTES, signal);
    } catch (error) {
      const code = safeFailureCode(error);
      if (code === 'unsupported_file_type') return unsupported;
      if (code !== 'attachment_byte_limit_exceeded' && code !== 'attachment_too_large') throw error;
      try {
        read = await client.readAttachment(fileId, MAX_ENGINE_IMAGE_BYTES, signal, ['image_thumbnail']);
        if (read.representation !== 'image_thumbnail') return tooLarge;
      } catch {
        signal?.throwIfAborted();
        return tooLarge;
      }
    }
    validateReadEnvelope(read, fileId, MAX_ENGINE_IMAGE_BYTES);
    const kind = sniffFileKind(read.filename, read.bytes);
    if (kind.kind !== 'image') return read.representation === 'image_thumbnail' ? tooLarge : read;
    const receipt = `Picture ${ordinal} (${kind.mimeType.slice(6).toUpperCase()}) is attached to this result.`;
    const status = receive(callId, { mediaType: kind.mimeType, bytes: Buffer.from(read.bytes).toString('base64') }, receipt);
    return status === 'attached' ? receipt : status === 'full' ? full : unavailable;
  } catch {
    signal?.throwIfAborted();
    return unavailable;
  }
}
