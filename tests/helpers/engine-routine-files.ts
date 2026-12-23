import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { PngEncoder } from 'image-in-browser/lib/src/formats/png-encoder.js';
import { MemoryImage } from 'image-in-browser/lib/src/image/image.js';

export function routineFiles(t: TestContext) {
  const uploads: Buffer[] = [];
  const completions: string[] = [];
  const requests: string[] = [];
  const edits: Buffer[] = [];
  const outputs = Array.from({ length: 5 }, (_, index) => {
    const image = new MemoryImage({ width: 1, height: 1, numChannels: 3 });
    image.setPixelRgb(0, 0, index, 0, 128);
    return Buffer.from(new PngEncoder().encode({ image }));
  });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('https://image.invalid/images/')) {
      requests.push(url.split('/').at(-1)!);
      const count = typeof init?.body === 'string' ? JSON.parse(init.body).n : 1;
      if (init?.body instanceof FormData) edits.push(Buffer.from(await (init.body.get('image[]') as Blob).arrayBuffer()));
      const data = outputs.slice(uploads.length, uploads.length + count).map(bytes => ({ b64_json: bytes.toString('base64') }));
      return Response.json({ data, output_format: 'png' });
    }
    if (url.endsWith('/files.getUploadURLExternal')) {
      return Response.json({ ok: true, file_id: 'FTESTIMG' + uploads.length, upload_url: 'https://upload.invalid/file' });
    }
    if (url === 'https://upload.invalid/file') {
      uploads.push(Buffer.from(await new Response(init?.body).arrayBuffer()));
      return new Response('OK');
    }
    if (url.endsWith('/files.completeUploadExternal')) {
      const id = 'FTESTIMG' + (uploads.length - 1);
      completions.push(id);
      return Response.json({ ok: true, files: [{ id, permalink: 'https://example.slack.com/files/UTEST/' + id }] });
    }
    assert.equal(new URL(url).hostname, '127.0.0.1');
    return fetch(input, init);
  });
  return { uploads, completions, requests, edits, outputs };
}
