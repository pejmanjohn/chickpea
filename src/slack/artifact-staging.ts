import type {
  SlackArtifactStageInput,
  SlackArtifactStageOutcome,
  SlackArtifactStagingDetail,
} from '../sandbox/artifact-tool.ts';
import * as v from 'valibot';
import {
  createArtifactReceiptAccumulator,
  isCompletedSlackArtifactReceipt,
  isSlackFilePermalink,
  isWebFileReceipt,
  SlackArtifactReceiptSchema,
  type CompletedSlackArtifactReceipt,
  type DeliverableArtifactReceipt,
  type SlackArtifactReceipt,
  type SlackArtifactReceipts,
} from './artifact-receipts.ts';
import type { SlackFileTransport } from './file-transport.ts';
import { MAX_GATEWAY_ARTIFACT_BYTES } from './gateway/protocol.ts';
import { SlackTransportError } from './transport/types.ts';
import { isMissingFilesScopeError } from './web-client-presenter.ts';
import { slackThreadImageConversationKey, type ThreadImageRecord } from './thread-images.ts';
import { isWebConversationId } from './web-conversation-id.ts';
import { isWebFileTransport, type WebFileTransport } from './web-file-transport.ts';

const FILENAME_LIMIT = 256;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** Validate before an upload attempt so correcting a name is safe to retry. */
export function validateArtifactPresentation(input: { filename: string; title?: string | undefined }): { filename: string; title?: string } {
  const filename = input.filename.trim();
  if (!filename || filename.length > FILENAME_LIMIT || CONTROL_CHARACTERS.test(filename)) {
    throw new Error(`filename must be 1-${FILENAME_LIMIT} characters without control characters`);
  }
  const title = input.title?.trim();
  if (title !== undefined && (title.length > FILENAME_LIMIT || CONTROL_CHARACTERS.test(title))) {
    throw new Error(`title must be at most ${FILENAME_LIMIT} characters without control characters`);
  }
  return { filename, ...(title ? { title } : {}) };
}

/** Reuse an accessible conversation file instead of creating an upload that
 * Slack may re-encode. The filename is a link label; the existing Slack file
 * and its download name remain unchanged. The caller verifies current access.
 */
export function reuseImageWithReceipt(input: {
  record: ThreadImageRecord;
  filename: string;
  byteLength: number;
  destination: SlackArtifactReceipt['destination'];
  accumulator: ReturnType<typeof createArtifactReceiptAccumulator>;
  writeReceipts: (receipts: SlackArtifactReceipts) => void;
  now?: () => number;
}): SlackArtifactStageOutcome {
  const { record, destination } = input;
  const key = slackThreadImageConversationKey({ ...destination, threadTs: destination.threadTs ?? 'dm' });
  const filename = input.filename.trim();
  if (record.conversationKey !== key || !isSlackFilePermalink(record.permalink, record.fileId) ||
      !filename || filename.length > FILENAME_LIMIT || CONTROL_CHARACTERS.test(filename)) {
    return stagingUnavailable('private_receipt_invalid');
  }
  const now = (input.now ?? Date.now)();
  const receipt = v.parse(SlackArtifactReceiptSchema, {
    schemaVersion: 2, fileId: record.fileId, permalink: record.permalink,
    filename, kind: 'image', byteLength: input.byteLength,
    stagedAt: now, completedAt: now, destination: { ...destination },
  });
  input.writeReceipts({ schemaVersion: 1, receipts: input.accumulator.add(receipt) });
  return { attached: true, byteLength: receipt.byteLength, permalink: record.permalink };
}

/**
 * Stage one model-chosen file for the frozen destination and record the
 * host-owned receipt. The model receives only a bounded outcome; the file id
 * and destination live in the receipt data part that final delivery reads.
 * A web conversation's file is kept by its own store, through the web file
 * transport and no other, and its receipt is a web file receipt.
 */
export async function stageArtifactWithReceipt(input: StageInput): Promise<SlackArtifactStageOutcome> {
  const { filename, title } = validateArtifactPresentation(input.artifact);
  const { transport } = input;
  if (isWebFileTransport(transport) || isWebConversationId(input.destination.channelId)) {
    return isWebFileTransport(transport) && isWebConversationId(input.destination.channelId)
      ? stageWebFile(input, transport, filename, title)
      : stagingUnavailable('transport_unsupported');
  }
  return stageSlackFile({ ...input, transport }, filename, title);
}

interface StageInput {
  transport: SlackFileTransport | WebFileTransport;
  artifact: SlackArtifactStageInput;
  destination: SlackArtifactReceipt['destination'];
  accumulator: ReturnType<typeof createArtifactReceiptAccumulator>;
  writeReceipts: (receipts: SlackArtifactReceipts) => void;
  now?: () => number;
  onReceipt?: (receipt: DeliverableArtifactReceipt) => void;
}

async function stageWebFile(
  input: StageInput, transport: WebFileTransport, filename: string, title: string | undefined,
): Promise<SlackArtifactStageOutcome> {
  const now = input.now ?? Date.now;
  const stagedAt = now();
  const kept = await transport.keep({ filename, bytes: input.artifact.bytes }).catch(() => ({ refused: 'failed' }));
  if ('refused' in kept) {
    if (kept.refused === 'file_too_large') {
      reportStagingFailure('private_stage_failed');
      return { attached: false, reason: 'too-large', maxBytes: transport.maxBytes };
    }
    return stagingUnavailable(kept.refused === 'files_full' ? 'chat_files_full'
      : kept.refused === 'store_files_full' ? 'workspace_files_full' : 'private_stage_failed');
  }
  const receipt = v.safeParse(SlackArtifactReceiptSchema, {
    schemaVersion: 3,
    fileId: kept.id,
    mimeType: kept.type,
    filename,
    ...(title ? { title } : {}),
    kind: input.artifact.kind,
    byteLength: kept.size,
    stagedAt,
    completedAt: now(),
    destination: { ...input.destination },
  });
  if (!receipt.success || !isWebFileReceipt(receipt.output) || kept.size !== input.artifact.bytes.byteLength) {
    return stagingUnavailable('private_receipt_invalid');
  }
  input.writeReceipts({ schemaVersion: 1, receipts: input.accumulator.add(receipt.output) });
  input.onReceipt?.(receipt.output);
  return { attached: true, byteLength: receipt.output.byteLength };
}

async function stageSlackFile(
  input: StageInput & { transport: SlackFileTransport }, filename: string, title: string | undefined,
): Promise<SlackArtifactStageOutcome> {
  if (!input.transport.stagePrivate) return stagingUnavailable('transport_unsupported');
  const now = input.now ?? Date.now;
  const stagedAt = now();
  let receipt: CompletedSlackArtifactReceipt;
  let completed = false;
  try {
    const staged = await input.transport.stagePrivate({
      filename,
      bytes: input.artifact.bytes,
      ...(title ? { title } : {}),
      ...(input.artifact.kind === 'chart' && title ? { altText: title } : {}),
    });
    completed = true;
    if (staged.byteLength !== input.artifact.bytes.byteLength) {
      return stagingUnavailable('private_receipt_invalid');
    }
    const parsed = v.parse(SlackArtifactReceiptSchema, {
      schemaVersion: 2,
      fileId: staged.fileId,
      permalink: staged.permalink,
      filename,
      ...(title ? { title } : {}),
      kind: input.artifact.kind,
      byteLength: staged.byteLength,
      stagedAt,
      completedAt: now(),
      destination: { ...input.destination },
    });
    if (!isCompletedSlackArtifactReceipt(parsed)) return stagingUnavailable('private_receipt_invalid');
    receipt = parsed;
  } catch (error) {
    // Static categories only. Never log filenames, URLs, bytes, raw messages,
    // or an untrusted upstream error code. A rejected completion receipt can
    // leave a private orphan; the final message must not claim it was attached.
    const detail: SlackArtifactStagingDetail = completed ||
      (error instanceof SlackTransportError &&
        error.code === 'invalid_private_completion_receipt')
      ? 'private_receipt_invalid' : 'private_stage_failed';
    if (error instanceof SlackTransportError && error.code === 'gateway_request_too_large') {
      reportStagingFailure(detail);
      return { attached: false, reason: 'too-large', maxBytes: MAX_GATEWAY_ARTIFACT_BYTES };
    }
    if (isMissingFilesScopeError(error)) {
      reportStagingFailure(detail);
      return { attached: false, reason: 'missing-scope' };
    }
    return stagingUnavailable(detail);
  }
  const receipts = input.accumulator.add(receipt);
  input.writeReceipts({ schemaVersion: 1, receipts });
  input.onReceipt?.(receipt);
  return { attached: true, byteLength: receipt.byteLength, permalink: receipt.permalink };
}

/**
 * One exit for every `unavailable`: the host-authored category is both logged
 * and handed back, so the Agent can say whether the file failed to attach
 * rather than leaving that indistinguishable from a provider failure upstream.
 */
function stagingUnavailable(detail: SlackArtifactStagingDetail): SlackArtifactStageOutcome {
  reportStagingFailure(detail);
  return { attached: false, reason: 'unavailable', detail };
}

function reportStagingFailure(code: SlackArtifactStagingDetail): void {
  console.warn('[chickpea] artifact staging failed', { code });
}
