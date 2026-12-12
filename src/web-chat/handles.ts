/**
 * The opaque names the browser holds for a web conversation: the handle of a
 * generation, and the keys, cursors, control tokens and file tokens issued
 * inside it.
 * Each is made under the installation's own secret and the generation's
 * channel id, neither of which leaves the server: the handle is a keyed
 * digest, and the others are sealed under a key derived from both. So a
 * name issued in another conversation, to another person or for another
 * Agent does not open, nothing in one tells a Slack `ts`, a block path or
 * an id, and a channel id that got out makes no name.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const IV_BYTES = 12;

/** A keyed digest of `text` under the installation's secret. */
async function mac(secret: string, text: string): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(text)));
}

/** Lowercase hex: no name the browser holds can read as a Slack id, which is uppercase. */
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function bytesOf(token: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^(?:[0-9a-f]{2}){1,2048}$/.test(token)) return undefined;
  return Uint8Array.from(token.match(/../g)!, (pair) => Number.parseInt(pair, 16));
}

/** A keyed digest of a request, which says whether two are the same and nothing of what either holds. */
export async function webChatDigest(secret: string, request: string): Promise<string> {
  return hex(await mac(secret, `web-chat-request:${request}`));
}

/** The handle the browser names a generation by. */
export async function webChatHandle(secret: string, channelId: string): Promise<string> {
  return hex((await mac(secret, `web-chat-handle:${channelId}`)).slice(0, 18));
}

/** What a sealed name is for. One kind never opens as another. */
export type WebChatNameKind = 'message' | 'cursor' | 'control' | 'file' | 'upload';

export interface WebChatSealer {
  /** The same value seals to the same name, so a message keeps its key from one read to the next. */
  seal(kind: WebChatNameKind, value: unknown): Promise<string>;
  /** The value sealed in this conversation under this kind; `undefined` for any other text. */
  open(kind: WebChatNameKind, token: unknown): Promise<unknown>;
}

export async function webChatSealer(secret: string, channelId: string): Promise<WebChatSealer> {
  const key = await crypto.subtle.importKey(
    'raw', await mac(secret, `web-chat-seal:${channelId}`), 'AES-GCM', false, ['encrypt', 'decrypt'],
  );
  return {
    async seal(kind, value) {
      const plain = JSON.stringify(value);
      // Derived from the value under the secret, so equal values share a name and no value shares another's.
      const iv = (await mac(secret, `web-chat-iv:${channelId}:${kind}:${plain}`)).slice(0, IV_BYTES);
      const sealed = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(kind) }, key, encoder.encode(plain),
      ));
      const token = new Uint8Array(IV_BYTES + sealed.length);
      token.set(iv);
      token.set(sealed, IV_BYTES);
      return hex(token);
    },
    async open(kind, token) {
      const bytes = typeof token === 'string' ? bytesOf(token) : undefined;
      if (!bytes || bytes.length <= IV_BYTES) return undefined;
      try {
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: bytes.slice(0, IV_BYTES), additionalData: encoder.encode(kind) }, key, bytes.slice(IV_BYTES),
        );
        return JSON.parse(decoder.decode(plain)) as unknown;
      } catch {
        return undefined;
      }
    },
  };
}
