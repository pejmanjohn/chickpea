import * as v from 'valibot';
import type { ImageCallUsage } from '../../images/openai-images-client.ts';
import { sha256HexNode } from '../../security/digest.ts';
import { pictureSource, type PictureSource } from './engine-source-contract.ts';

export const pictureModel = 'gpt-image-2';
const maxInput = 8 * 1024 * 1024;
const input = v.strictObject({
  mimeType: v.picklist(['image/png', 'image/jpeg', 'image/webp']),
  bytes: v.pipe(v.instance(Uint8Array), v.check(b => b.byteLength > 0 && b.byteLength <= maxInput)),
});
export const pictureRequest = v.strictObject({
  prompt: v.pipe(v.string(), v.maxLength(64_000), v.check(s => !!s.trim() && Array.from(s).length <= 32_000)),
  background: v.picklist(['opaque', 'transparent']),
  inputs: v.pipe(v.array(input), v.maxLength(5), v.check(a => a.reduce((n, i) => n + i.bytes.byteLength, 0) <= maxInput)),
  deadlineMs: v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(180_000)),
});
export const pictureCall = v.strictObject({
  v: v.literal(1), source: pictureSource, request: pictureRequest,
});
export type PictureRequest = v.InferOutput<typeof pictureRequest>;
export type PictureCall = v.InferOutput<typeof pictureCall>;
export type PictureReply =
  { v: 1; ok: false; reason: 'denied' | 'renew' | 'refused' | 'timeout' | 'moderation_blocked' |
    'rate_limited' | 'network_error' | 'redirect_rejected' | 'response_too_large' | 'invalid_response' } |
  { v: 1; ok: false; reason: 'http'; status: number } |
  { v: 1; ok: true; bytes: Uint8Array; size: string; usage?: ImageCallUsage };
export interface PictureRpc {
  picture(call: PictureCall): Promise<PictureReply>;
}

export function pictureDigest(request: PictureRequest) {
  return sha256HexNode(JSON.stringify(['picture', 1, request.prompt, request.background, request.deadlineMs,
    request.inputs.map(i => [i.mimeType, sha256HexNode(i.bytes)])]));
}

// Replays, including across isolate restarts, always reach the same durable spend.
export function pictureAddress(source: PictureSource) {
  return 'picture/v1/' + sha256HexNode(JSON.stringify([source.installationId, source.permit]));
}
