import * as v from 'valibot';
import { openPicture, verifiedPicture } from '../../config/engine-transport-outbound.ts';
import { projectUsage } from '../../images/openai-images-client.ts';
import { codexPictureUrl } from './codex-outbound.ts';
import { engineUntil } from './engine-config.ts';
import { companionRoutes, CODEX_DEFAULT_TURN, CODEX_VERSION } from './engine-spec.ts';
import { readCapped } from './engine-policy.ts';
import type { EngineStorage } from './engine-store.ts';
import { pictureAddress, pictureCall, pictureDigest, pictureModel, type PictureCall, type PictureReply } from './picture-contract.ts';

// Keep the whole answer within the existing single-image decode budget.
const maxAnswer = 16 * 1024 * 1024;
const key = 'chickpea.picture.spent.v1';
export const deniedPicture = { v: 1, ok: false, reason: 'denied' } as const;

interface PictureEnv {
  CHICKPEA_TENANCY: string;
  CHICKPEA_NATIVE_ENGINES: string;
  CHICKPEA_ENGINE_UNTIL: string;
}

export async function collectPicture(storage: EngineStorage) {
  const until = await storage.get(key);
  if (typeof until !== 'number') return false;
  if (Date.now() < until) await storage.transaction(tx => tx.setAlarm(until));
  else await storage.deleteAll();
  return true;
}

async function refusal(response: Response, url: string): Promise<PictureReply> {
  const { status, body } = response;
  const failed = { v: 1, ok: false } as const;
  if (response.redirected || response.url && response.url !== url || status === 0 || status >= 300 && status < 400) {
    void body?.cancel().catch(() => {});
    return { ...failed, reason: 'redirect_rejected' };
  }
  if (status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 429) {
    // Only this one known code can leave the companion. Bound both bytes and wait.
    try {
      const bytes = await readCapped(body, 16 * 1024, true);
      const error = bytes && JSON.parse(new TextDecoder().decode(bytes))?.error;
      if ((error?.code ?? error?.type) === 'moderation_blocked') return { ...failed, reason: 'moderation_blocked' };
    } catch { /* The HTTP status is sufficient for unrecognized errors. */ }
  } else {
    void body?.cancel().catch(() => {});
  }
  if (status === 401) return { ...failed, reason: 'renew' };
  if (status === 403) return { ...failed, reason: 'refused' };
  if (status === 429) return { ...failed, reason: 'rate_limited' };
  return status >= 400 && status <= 599 ? { ...failed, reason: 'http', status } : { ...failed, reason: 'invalid_response' };
}

export async function sendPicture(env: PictureEnv, storage: EngineStorage, here: (name: string) => boolean,
  input: PictureCall): Promise<PictureReply> {
  let sent = false;
  let signal: AbortSignal | undefined;
  try {
    if (env.CHICKPEA_TENANCY !== 'standalone' ||
        !companionRoutes(env.CHICKPEA_NATIVE_ENGINES).some(r => r.engine === 'codex') ||
        !v.is(pictureCall, input)) return deniedPicture;
    const { source, request } = input;
    const deploymentUntil = engineUntil(env.CHICKPEA_ENGINE_UNTIL);
    const until = Math.min(source.authorizedAt + 30_000, source.expiresAt, deploymentUntil);
    const live = () => source.authorizedAt <= Date.now() && Date.now() < until;
    if (!live() || !here(pictureAddress(source)) || !verifiedPicture(env, source) ||
        pictureDigest(request) !== source.requestDigest) return deniedPicture;
    const spent = await storage.transaction(async tx => {
      if (await tx.get(key) !== undefined || !live()) return false;
      const collectAt = source.authorizedAt + 30_000;
      await tx.put(key, collectAt);
      await tx.setAlarm(collectAt);
      return true;
    });
    if (!spent) return deniedPicture;
    await storage.sync();
    if (!live()) return deniedPicture;
    const auth = await openPicture(env, source);
    if (!('accessToken' in auth) || !auth.accessToken || !auth.accountId || !live()) return deniedPicture;
    const { accessToken, accountId } = auth;
    const refs = request.inputs.map(i => ({ image_url: 'data:' + i.mimeType + ';base64,' + Buffer.from(i.bytes).toString('base64') }));
    const body = JSON.stringify({
      ...(refs.length ? { images: refs } : {}), prompt: request.prompt, background: request.background,
      model: pictureModel, quality: 'auto', size: 'auto',
    });
    const url = codexPictureUrl(refs.length > 0);
    const session = crypto.randomUUID();
    const metadata = {
      session_id: session, thread_id: session, turn_id: source.permit,
      ...CODEX_DEFAULT_TURN, sandbox: 'seccomp', sandbox_mode: 'read-only', auto_review_enabled: false,
      node_repl_auto_review_required: true, node_repl_disabled: false,
      turn_started_at_unix_ms: source.authorizedAt, codex_version: CODEX_VERSION,
    };
    signal = AbortSignal.timeout(Math.min(request.deadlineMs, deploymentUntil - Date.now()));
    const outgoing = new Request(url, { method: 'POST', body, signal, redirect: 'manual', headers: {
      version: CODEX_VERSION, 'x-codex-image-turn-id': source.permit, 'x-codex-turn-metadata': JSON.stringify(metadata),
      authorization: 'Bearer ' + accessToken, 'chatgpt-account-id': accountId, 'content-type': 'application/json',
      originator: 'chickpea', 'user-agent': 'chickpea/' + CODEX_VERSION + ' (Debian 13.0.0; x86_64) unknown (chickpea; 1)',
      accept: '*/*',
    } });
    if (!live()) return deniedPicture;
    sent = true;
    const response = await fetch(outgoing);
    if (response.status !== 200 || response.redirected || response.url && response.url !== url) return await refusal(response, url);
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxAnswer)) {
      void response.body?.cancel().catch(() => {});
      return { v: 1, ok: false, reason: 'response_too_large' };
    }
    const bytes = await readCapped(response.body, maxAnswer);
    if (!bytes) return { v: 1, ok: false, reason: 'response_too_large' };
    let result;
    try { result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { return { v: 1, ok: false, reason: 'invalid_response' }; }
    const encoded = Array.isArray(result?.data) && result.data.length === 1 && result.data[0]?.b64_json;
    if (typeof encoded !== 'string' || !encoded.startsWith('iVBORw0KGgo') ||
        encoded.length % 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded)) return { v: 1, ok: false, reason: 'invalid_response' };
    const image = Buffer.from(encoded, 'base64');
    if (image.includes(accessToken) || image.includes(accountId)) return { v: 1, ok: false, reason: 'invalid_response' };
    const size = typeof result.size === 'string' && /^\d{1,5}x\d{1,5}$/.test(result.size) ? result.size : 'auto';
    const usage = projectUsage(result.usage);
    return { v: 1, ok: true, bytes: image, size, ...(usage && { usage }) };
  } catch {
    if (!sent) return deniedPicture;
    return { v: 1, ok: false, reason: signal?.aborted ? 'timeout' : 'network_error' };
  }
}
