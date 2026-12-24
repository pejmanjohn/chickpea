import { engineLog, submissionFields } from '../observability/engine-log.ts';
import { manifestFileLabel } from './message-text.ts';
import type { FileHandle } from './thread-files.ts';
import { currentEngineSubmission, currentPictureReceiver } from '../agents/native-engine-provider.ts';
import { toolPicture, tooLarge, unavailable, unsupported } from '../agents/tool-picture.ts';
import { sniffFileKind } from '../files/magic.ts';
import { MAX_SLACK_ATTACHMENT_BYTES, validatePdf, readForAnalysis, safeFailureCode, validateReadEnvelope } from './attachment-normalization.ts';
import type { GatewayAttachmentRead } from './gateway/client.ts';
import { archiveMember, downloadFailureMessage, pdfFailureMessage, pdfText, type ReadSlackFileToolOptions } from './slack-file-tool.ts';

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

/** A generation can stage several variations. Read another without staging it again. */
export async function viewSavedPicture(
  read: NonNullable<ReadSlackFileToolOptions['savedImage']>, handle: string, callId: string,
) {
  if (!currentPictureReceiver()) return unavailable;
  const saved = await read(handle).catch(() => undefined);
  return saved ? toolPicture(callId, saved.bytes) : unavailable;
}

/** Refetch for a visual read. The opened-file cache keeps text, never a rendered page. */
export async function viewSlackPage(
  options: ReadSlackFileToolOptions, fileId: string, file: FileHandle, path: string | undefined,
  page: number, callId: string, signal?: AbortSignal,
) {
  const render = currentPictureReceiver()?.renderPage;
  if (!render) {
    engineLog('info', { ...submissionFields(currentEngineSubmission()), event: 'chickpea.native_engine.page_render', process: 'main', outcome: 'unsupported', reason: 'capability' });
    return unavailable;
  }
  let read: GatewayAttachmentRead;
  try {
    read = await readForAnalysis(await options.client(), fileId, MAX_SLACK_ATTACHMENT_BYTES, signal);
    if (read.bytes?.byteLength > MAX_SLACK_ATTACHMENT_BYTES) return tooLarge;
    validateReadEnvelope(read, fileId, MAX_SLACK_ATTACHMENT_BYTES);
  } catch (error) {
    signal?.throwIfAborted();
    const code = safeFailureCode(error);
    if (code === 'attachment_byte_limit_exceeded' || code === 'attachment_too_large') return tooLarge;
    return JSON.stringify({ ok: false, error: downloadFailureMessage(error) });
  }
  const name = manifestFileLabel(read.filename);
  const fail = (error: string) => JSON.stringify({ ok: false, name, error });
  let bytes = read.bytes;
  let count: number;
  try {
    if (read.representation === 'zip_original') {
      if (!path) return fail('Pass the exact path of the PDF inside the archive.');
      const member = await archiveMember(bytes, path, true);
      if (!member.ok) return JSON.stringify({ ...member, name });
      bytes = member.content;
      if (sniffFileKind(path, bytes).kind !== 'pdf') return fail('Use page only for a PDF.');
    } else {
      if (path !== undefined) return fail(`${file} is not a zip archive. Leave path out to read it.`);
      if (read.representation !== 'pdf_original' && read.representation !== 'slack_pdf_conversion') {
        return fail('Use page only for a PDF.');
      }
      validatePdf(read);
    }
    count = (await pdfText(bytes, signal)).count;
  } catch (error) {
    signal?.throwIfAborted();
    return fail(pdfFailureMessage(error));
  }
  if (page > count) return fail(`Choose a page from 1 to ${count}.`);
  signal?.throwIfAborted();
  const jpeg = await render(callId, bytes, page, count, signal).catch(() => undefined);
  signal?.throwIfAborted();
  if (!jpeg) return unavailable;
  const label = [file, name, path && manifestFileLabel(path), `page ${page} of ${count}`].filter(Boolean).join(', ');
  return toolPicture(callId, jpeg, label);
}
