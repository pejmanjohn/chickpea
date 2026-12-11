/**
 * The opaque names the browser holds for a web conversation: the handle of a
 * generation, and the keys, cursors and control tokens issued inside it. A
 * generation's channel id never leaves the server, so it is the secret each
 * is made from. The handle is a digest of it. The others are sealed under a
 * key derived from it, so a name issued in another conversation, to another
 * person or for another Agent does not open, and nothing in one tells a
 * Slack `ts`, a block path or an id.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const IV_BYTES = 12;

async function digest(text: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function bytesOf(token: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]{1,4096}$/.test(token)) return undefined;
  try {
    const binary = atob(token.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/** The handle the browser names a generation by. */
export async function webChatHandle(channelId: string): Promise<string> {
  return base64url((await digest(`web-chat-handle:${channelId}`)).slice(0, 18));
}

/** What a sealed name is for. One kind never opens as another. */
export type WebChatNameKind = 'message' | 'cursor' | 'control';

export interface WebChatSealer {
  /** The same value seals to the same name, so a message keeps its key from one read to the next. */
  seal(kind: WebChatNameKind, value: unknown): Promise<string>;
  /** The value sealed in this conversation under this kind; `undefined` for any other text. */
  open(kind: WebChatNameKind, token: unknown): Promise<unknown>;
}

export async function webChatSealer(channelId: string): Promise<WebChatSealer> {
  const key = await crypto.subtle.importKey(
    'raw', await digest(`web-chat-seal:${channelId}`), 'AES-GCM', false, ['encrypt', 'decrypt'],
  );
  return {
    async seal(kind, value) {
      const plain = JSON.stringify(value);
      // Derived from the value under the secret, so equal values share a name and no value shares another's.
      const iv = (await digest(`web-chat-iv:${channelId}:${kind}:${plain}`)).slice(0, IV_BYTES);
      const sealed = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(kind) }, key, encoder.encode(plain),
      ));
      const token = new Uint8Array(IV_BYTES + sealed.length);
      token.set(iv);
      token.set(sealed, IV_BYTES);
      return base64url(token);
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
