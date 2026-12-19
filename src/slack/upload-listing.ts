import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import type { SlackAttachmentTurnContext } from './attachment-context.ts';
import { manifestFileLabel } from './message-text.ts';
import { fileHandle, fileHandleIds, retainThreadFiles } from './thread-files.ts';
import type { SlackTurnContext } from './thread-context.ts';
import type { NormalizedSlackTurn } from './types.ts';
import { parseThreadImageRecords, slackThreadImageConversationKey, threadImageRef } from './thread-images.ts';

/** Reuse the thread's existing image records, including bare uploads. Only
 * the current upload labels need to travel with the attachment signal. */
export function pictureFiles(context: SlackTurnContext, turn: NormalizedSlackTurn) {
  const uploads = context.images?.filter(image => image.origin === 'person') ?? [];
  const files = retainThreadFiles([
    ...(context.files ?? []),
    ...uploads.map(image => ({ ...threadImageRef(image), messageTs: image.messageTs })),
  ], true);
  const images = uploads.filter(image => turn.attachments?.some(file => file.fileId === image.fileId));
  return { files, images };
}

/** No file requests here. Use the same handle order as the mounted reader. */
export function uploadListing(
  plan: RuntimePlanV2, turn: SlackAttachmentTurnContext, threadFileIds: readonly string[], uploads: readonly string[],
) {
  const ids = fileHandleIds(threadFileIds, uploads);
  const images = parseThreadImageRecords(turn.attributes.threadImages, slackThreadImageConversationKey(plan.conversation));
  const lines = uploads.map((id, index) => {
    const image = images.find(item => item.fileId === id);
    const label = image ? `${manifestFileLabel(image.filename)} | ${image.mimeType}` : `Upload ${index + 1} | file`;
    return `- ${fileHandle(ids.indexOf(id) + 1)} | ${label}`;
  });
  const { workspaceId, channelId, threadTs } = plan.conversation;
  return {
    attributes: {
      ...turn.attributes, workspaceId, channelId, threadTs,
      attachmentStatus: 'available', attachmentCount: String(uploads.length),
    },
    body: [
      'New uploads. Read the files you need with read_slack_file. Use view: true for pictures.',
      ...lines, turn.currentRequestEnvelope,
    ].filter(Boolean).join('\n'),
  };
}
