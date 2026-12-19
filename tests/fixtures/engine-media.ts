import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

export function privatePreview(callId: string) {
  const marker = 'picture-private-' + randomUUID();
  const raw = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from(marker)]);
  const bytes = raw.toString('base64');
  const digest = createHash('sha256').update(raw).digest();
  const output = 'receipt-' + randomUUID();
  const needles = [marker, bytes, callId, output, digest.toString('hex'), digest.toString('base64')];
  // Every three-byte group can land at a different offset in an encoded buffer.
  for (let start = 0; start + 12 <= raw.length; start++) {
    needles.push(raw.subarray(start, start + 12).toString('base64'));
  }
  return {
    bytes, output, images: [{ mediaType: 'image/png' as const, bytes }],
    check(surfaces: Record<string, string[]>) {
      for (const [where, data] of Object.entries(surfaces)) {
        for (const needle of needles) assert.ok(!data.some(item => item.includes(needle)), where);
      }
    },
  };
}
