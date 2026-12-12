import { isZipSignature } from '../files/zip.ts';
import { AttachmentReadError } from '../slack/attachment-client.ts';
import type { GatewayAttachmentClient } from '../slack/gateway/client.ts';
import { DEFAULT_ATTACHMENT_ACCEPT } from '../slack/gateway/protocol.ts';
import { webChatFileBytes } from './file-chunks.ts';
import type { WebChatStore } from './types.ts';

/** The DM normalizer reads only files shared in this live conversation. */
export function webAttachmentClient(store: WebChatStore, workspaceId: string, channelId: string, agentId: string): GatewayAttachmentClient {
  return {
    async readAttachment(fileId, maxBytes, signal, accept = DEFAULT_ATTACHMENT_ACCEPT) {
      signal?.throwIfAborted();
      if (!fileId.startsWith(channelId + '.upload.')) throw new AttachmentReadError('file_not_found');
      const live = await store.execute({ op: 'describe', workspaceId, channelId });
      if (!live.ok || live.conversation.agentId !== agentId) throw new AttachmentReadError('file_not_found');
      const read = await store.panel?.({
        op: 'file', workspaceId, channelId, viewerSlackUserId: live.conversation.slackUserId, fileId,
      });
      signal?.throwIfAborted();
      if (!read?.ok || read.op !== 'file' || !read.file) throw new AttachmentReadError('file_not_found');
      const { name: filename, type, size, chunks } = read.file;
      if (size > maxBytes) throw new AttachmentReadError('attachment_byte_limit_exceeded');
      const bytes = webChatFileBytes(chunks, size);
      if (!bytes) throw new AttachmentReadError('attachment_incomplete');
      const representation = type.startsWith('image/') ? 'image_original'
        : type === 'application/pdf' ? 'pdf_original'
        : /\.(zip|skill)$/i.test(filename) && isZipSignature(bytes) ? 'zip_original'
        : type === 'text/plain' ? 'text_original' : undefined;
      if (!representation || !accept.includes(representation)) throw new AttachmentReadError('unsupported_file_type');
      return { fileId, filename, bytes, representation, contentType: representation === 'zip_original' ? 'application/zip' : type };
    },
  };
}
