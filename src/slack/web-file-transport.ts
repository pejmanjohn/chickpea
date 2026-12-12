import { isStreamedFile, type SlackFileContent } from '../sandbox/artifact-tool.ts';
import { WEB_CHAT_FILE_MAX_BYTES, webChatFileChunks } from '../web-chat/file-chunks.ts';
import type { WebChatFileRef, WebChatStore } from '../web-chat/types.ts';

/**
 * Where a web conversation's files go in place of a Slack upload: the
 * conversation's own store. It holds no Slack client, so nothing it is handed
 * can reach Slack. The store checks the generation live in the transaction
 * that keeps the file, and a store from before files refuses the request.
 */
export interface WebFileTransport {
  /** The largest file a web conversation keeps. */
  maxBytes: number;
  /** `refused` is the store's code: `file_too_large`, `files_full`, or why the conversation takes no write. */
  keep(input: { filename: string; bytes: SlackFileContent }): Promise<WebChatFileRef | { refused: string }>;
}

export function isWebFileTransport(transport: object): transport is WebFileTransport {
  return 'keep' in transport;
}

export function createWebFileTransport(binding: { workspaceId: string; channelId: string; store: WebChatStore }): WebFileTransport {
  const { workspaceId, channelId, store } = binding;
  return {
    maxBytes: WEB_CHAT_FILE_MAX_BYTES,
    async keep({ filename, bytes }) {
      if (bytes.byteLength > WEB_CHAT_FILE_MAX_BYTES) return { refused: 'file_too_large' };
      const held = isStreamedFile(bytes) ? new Uint8Array(await new Response(bytes.stream).arrayBuffer()) : bytes;
      const response = await store.execute({ op: 'stage_file', workspaceId, channelId, name: filename, chunks: webChatFileChunks(held) });
      if (!response.ok) return { refused: response.error };
      return response.file ?? { refused: 'channel_not_found' };
    },
  };
}
