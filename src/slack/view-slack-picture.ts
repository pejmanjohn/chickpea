import { currentPictureReceiver } from '../agents/native-engine-provider.ts';
import { toolPicture, tooLarge, unavailable, unsupported } from '../agents/tool-picture.ts';
import { sniffFileKind } from '../files/magic.ts';
import { readForAnalysis, safeFailureCode, validateReadEnvelope } from './attachment-normalization.ts';
import type { GatewayAttachmentRead } from './gateway/client.ts';
import type { ReadSlackFileToolOptions } from './slack-file-tool.ts';

/** A view never enters the opened-file cache. An ordinary file still gets its normal read. */
export async function viewSlackPicture(
  options: ReadSlackFileToolOptions, fileId: string, ordinal: number, callId: string, signal?: AbortSignal,
): Promise<string | GatewayAttachmentRead> {
  const receiver = currentPictureReceiver();
  if (!receiver) return unavailable;
  const { maxBytes } = receiver;
  try {
    const client = await options.client();
    let read: GatewayAttachmentRead;
    try {
      // Use the existing request first. Even gateways predating thumbnail
      // support can serve small originals without a new representation.
      read = await readForAnalysis(client, fileId, maxBytes, signal);
    } catch (error) {
      const code = safeFailureCode(error);
      if (code === 'unsupported_file_type') return unsupported;
      if (code !== 'attachment_byte_limit_exceeded' && code !== 'attachment_too_large') throw error;
      try {
        read = await client.readAttachment(fileId, maxBytes, signal, ['image_thumbnail']);
        if (read.representation !== 'image_thumbnail') return tooLarge;
      } catch {
        signal?.throwIfAborted();
        return tooLarge;
      }
    }
    validateReadEnvelope(read, fileId, maxBytes);
    const kind = sniffFileKind(read.filename, read.bytes);
    if (kind.kind !== 'image') return read.representation === 'image_thumbnail' ? tooLarge : read;
    return toolPicture(callId, read.bytes, ordinal);
  } catch {
    signal?.throwIfAborted();
    return unavailable;
  }
}
