import * as v from 'valibot';
import type { PictureAuthority } from '../config/engine-authority.ts';
import { engineBound } from '../config/installation-admission.ts';
import { currentImageAttempt, recordOrphanRequest } from '../config/model-access.ts';
import type { ModelConnection } from '../config/model-routing.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { tagStateStub } from '../config/state-rpc.ts';
import { findImageModel, WORKSPACE_PICTURE_ID } from '../model-catalog/image-profiles.ts';
import { pictureSource } from '../sandbox/native/engine-source-contract.ts';
import {
  pictureAddress, pictureDigest, pictureModel, pictureRequest, type PictureReply, type PictureRpc,
} from '../sandbox/native/picture-contract.ts';
import { usageInstallationId } from '../usage/model-requests.ts';
import type { ImageCallResult, ImageGenerateRequest, ImageInput, OpenAiImagesClient } from './openai-images-client.ts';
import { sentImageRequestRecord } from './request-record.ts';

const missing = { ok: false, reason: 'misconfigured', detail: 'missing_api_key' } as const;

const stopped = { ok: false, reason: 'timeout', detail: 'aborted', billed: 'unknown' } as const;

function pictureResult(answer: PictureReply): ImageCallResult {
  if (answer.ok) return {
    ok: true, images: [answer.bytes], appliedModel: 'openai/' + pictureModel, appliedSize: answer.size,
    appliedFormat: 'png', ...(answer.usage && { usage: answer.usage }),
  };
  switch (answer.reason) {
    case 'timeout': return { ok: false, reason: 'timeout', detail: 'deadline_exceeded', billed: 'unknown' };
    case 'moderation_blocked': return { ok: false, reason: 'rejected', detail: 'moderation_blocked' };
    case 'rate_limited': case 'redirect_rejected':
      return { ok: false, reason: 'unreachable', detail: answer.reason };
    case 'invalid_response': case 'response_too_large': case 'network_error':
      return { ok: false, reason: 'unreachable', detail: answer.reason, billed: 'unknown' };
    case 'http':
      if (!Number.isInteger(answer.status) || answer.status < 400 || answer.status > 599) return missing;
      return answer.status < 500 ? { ok: false, reason: 'invalid-request', detail: 'http_' + answer.status }
        : { ok: false, reason: 'unreachable', detail: 'http_' + answer.status, billed: 'unknown' };
    default: return missing;
  }
}

export function workspacePictureClient(env: PlatformEnv, selected: ModelConnection,
  subject: PictureAuthority['subject']): OpenAiImagesClient {
  async function send(call: ImageGenerateRequest, inputs: ImageInput[]): Promise<ImageCallResult> {
    const { signal } = call;
    if (!signal) return dispatch(call, inputs);
    if (signal.aborted) return stopped;
    // A Stop releases the tool immediately. The outstanding send can still
    // account for its result, but it cannot deliver a late image.
    const abort = Promise.withResolvers<ImageCallResult>();
    const stop = () => abort.resolve(stopped);
    signal.addEventListener('abort', stop, { once: true });
    try { return await Promise.race([abort.promise, dispatch(call, inputs)]); }
    finally { signal.removeEventListener('abort', stop); }
  }

  async function dispatch(call: ImageGenerateRequest, inputs: ImageInput[]): Promise<ImageCallResult> {
    if ((call.count ?? 1) !== 1) return { ok: false, reason: 'invalid-request', detail: 'invalid_count' };
    const request = {
      prompt: call.prompt, background: call.format.background === 'transparent' ? 'transparent' : 'opaque',
      inputs, deadlineMs: call.deadlineMs,
    };
    if (!v.is(pictureRequest, request) || call.signal?.aborted || !engineBound(env) || !selected.revision) return missing;
    try {
      const state = tagStateStub(env);
      const requestDigest = pictureDigest(request);
      const issued = await state.pictureAuthority({ v: 1, subject, selectionRevision: selected.revision, requestDigest });
      if (!issued?.ok || !v.is(pictureSource, issued.value)) return missing;
      const source = issued.value;
      if (source.requestDigest !== requestDigest || source.installationId !== selected.installationId ||
          source.workspaceId !== selected.workspaceId || source.generation !== selected.generation ||
          source.selectionRevision !== selected.revision || call.signal?.aborted) return missing;
      const peer = env.ENGINE.get(env.ENGINE.idFromName(pictureAddress(source))) as Partial<PictureRpc>;
      const answer = await peer.picture?.({ v: 1, request, source });
      if (answer?.v !== 1 || !answer.ok && answer.reason === 'denied') return missing;
      const result = pictureResult(answer);
      try {
        const attribution = currentImageAttempt()?.attribution ?? {
          installationId: usageInstallationId(env), runId: subject.submissionId, attemptId: crypto.randomUUID(),
          agentId: subject.kind === 'schedule' ? null : subject.agentId,
        };
        await recordOrphanRequest(env, sentImageRequestRecord({
          requestId: source.permit, attribution, provider: 'openai', model: pictureModel,
          fundingSource: 'customer', result, finishedAt: Date.now(),
        }));
      } catch { /* An accounting failure cannot change the send outcome. */ }
      if (!answer.ok && answer.reason === 'renew') {
        try { await state.engineRenew(source.bindingDigest); }
        catch { /* Never retry or sign out on a failed renewal request. */ }
      }
      return result;
    } catch { return missing; } // A missing method on either peer cannot select a different payer.
  }
  return {
    // An older envelope may still name a key model. The client always
    // describes the actual subscription request, including its limits.
    profile: findImageModel(WORKSPACE_PICTURE_ID)!,
    generate: request => send(request, []),
    edit: request => request.inputs.length ? send(request, request.inputs) : Promise.resolve(missing),
  };
}
