import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { declaredContentLength, readBoundedBytes } from '../http/bounded-body.ts';
import {
  activateBundledModelCatalog,
  activateModelCatalog,
} from './catalog.ts';
import {
  MODEL_CATALOG_MAX_BYTES,
} from './schema.ts';
import { activateEngineModels } from './engines.ts';
import {
  ENGINE_MODEL_SETTING_KEYS, MODEL_CATALOG_SETTING_KEYS, type catalogStore, engineStore, modelStore,
  readModelCatalogMode, type ModelCatalogLkg,
} from './store.ts';

export const MODEL_CATALOG_PRODUCTION_URL =
  'https://raw.githubusercontent.com/pejmanjohn/chickpea/main/catalog/current.json';

const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const REFRESH_JITTER_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;

export type ModelCatalogRefreshResult =
  | { status: 'bundled' | 'fresh' | 'lease_held'; revision: number }
  | { status: 'activated' | 'not_modified' | 'stale'; revision: number }
  | { status: 'restart_required'; revision: number }
  | { status: 'failed'; revision: number; code: string };

export interface RefreshModelCatalogOptions {
  settings: SettingsStore;
  /** The trusted env of the installation those settings belong to. */
  env?: PlatformEnv | undefined;
  force?: boolean;
  now?: () => number;
  random?: () => number;
  ownerId?: string;
  fetch?: typeof globalThis.fetch;
  /** Test seam only. Production callers use the fixed five-second bound. */
  timeoutMs?: number;
}

interface BoundedCatalogResponse {
  status: number;
  headers: Headers;
  bytes?: Uint8Array;
}

export type ModelCatalogLoadResult =
  | { status: 'bundled' | 'activated'; revision: number }
  | { status: 'restart_required'; revision: number };

export const ENGINE_MODELS_URL =
  'https://raw.githubusercontent.com/pejmanjohn/chickpea/main/catalog/engines.json';

function engineUrl(env?: PlatformEnv) {
  const raw = env?.CHICKPEA_ENGINE_MODELS_URL ?? process.env.CHICKPEA_ENGINE_MODELS_URL;
  if (typeof raw === 'string') {
    try {
      const url = new URL(raw);
      if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
    } catch { /* An invalid deployment override leaves the published URL in effect. */ }
  }
  return ENGINE_MODELS_URL;
}

const standardSettings = [MODEL_CATALOG_SETTING_KEYS.mode, MODEL_CATALOG_SETTING_KEYS.lkg] as const;
export const catalogSettings = [...standardSettings, ENGINE_MODEL_SETTING_KEYS.lkg] as const;

/** Standard runtime routes can resolve entirely from the released turn envelope. */
export async function loadStandardModelCatalog(settings: SettingsStore, env?: PlatformEnv) {
  return activateStandardCatalog(await settings.getSettings(standardSettings), env);
}

/** Admission reads only persisted settings. Both lists travel in one batch. */
export async function loadModelCatalog(settings: SettingsStore, env?: PlatformEnv): Promise<ModelCatalogLoadResult> {
  return activateStoredModelCatalog(await settings.getSettings(catalogSettings), env);
}

function stored<D>(raw: string | undefined, parse: (raw: string) => ModelCatalogLkg<D>) {
  if (raw !== undefined) {
    try { return parse(raw); }
    catch { /* Ignore malformed persisted data. A cold reader uses its bundled copy. */ }
  }
}

export function activateStoredModelCatalog([mode, raw, engines]: readonly (string | undefined)[], env?: PlatformEnv): ModelCatalogLoadResult {
  activateStoredEngineModels([mode, engines], env);
  return activateStandardCatalog([mode, raw], env);
}

function activateStandardCatalog([mode, raw]: readonly (string | undefined)[], env?: PlatformEnv) {
  return activatePersistedCatalog(mode === 'bundled' ? undefined : stored(raw, modelStore.parse), env);
}

export const engineCatalogSettings = [MODEL_CATALOG_SETTING_KEYS.mode, ENGINE_MODEL_SETTING_KEYS.lkg] as const;

export function activateStoredEngineModels([mode, raw]: readonly (string | undefined)[], env?: PlatformEnv) {
  return activateEngineModels(mode === 'bundled' ? undefined : stored(raw, engineStore.parse)?.document, env, mode);
}

/** A cold engine host may need only its own list, before Flue resolves the model. */
export async function loadEngineModels(settings: SettingsStore, env?: PlatformEnv) {
  return activateStoredEngineModels(await settings.getSettings(engineCatalogSettings), env);
}

function activatePersistedCatalog(lkg: ModelCatalogLkg | undefined, env?: PlatformEnv): ModelCatalogLoadResult {
  if (!lkg) {
    const snapshot = activateBundledModelCatalog(env);
    return { status: 'bundled', revision: snapshot.revision };
  }
  const activation = activateModelCatalog({ document: lkg.document, sha256: lkg.sha256 }, env);
  return activation.status === 'restart_required'
    ? { status: 'restart_required', revision: lkg.document.revision }
    : { status: 'activated', revision: lkg.document.revision };
}

export function refreshModelCatalog(options: RefreshModelCatalogOptions) {
  return refreshDocument(options, {
    store: modelStore, url: MODEL_CATALOG_PRODUCTION_URL, activate: activatePersistedCatalog,
    nextRefresh: jitteredNextRefresh,
  });
}

export function refreshEngineModels(options: RefreshModelCatalogOptions) {
  return refreshDocument(options, {
    store: engineStore, url: engineUrl(options.env),
    activate: (lkg, env, mode) => activateEngineModels(lkg?.document, env, mode),
    nextRefresh: now => now + 60 * 60 * 1000,
  });
}

async function refreshDocument<D extends { revision: number }>(
  options: RefreshModelCatalogOptions,
  descriptor: {
    store: ReturnType<typeof catalogStore<D>>;
    url: string;
    activate(lkg: ModelCatalogLkg<D> | undefined, env?: PlatformEnv, mode?: 'bundled'): ModelCatalogLoadResult;
    nextRefresh(now: number, random?: () => number): number;
  },
): Promise<ModelCatalogRefreshResult> {
  const { settings, env } = options;
  const { store, activate } = descriptor;
  const checkedAt = (options.now ?? Date.now)();
  const read = () => store.read(settings).catch(() => undefined);
  const [mode, initial] = await Promise.all([readModelCatalogMode(settings), read()]);
  if (mode === 'bundled') return activate(undefined, env, mode);
  const loaded = activate(initial, env);
  if (loaded.status === 'restart_required') return loaded;
  if (!options.force && initial && initial.nextRefreshAt > checkedAt) return { status: 'fresh', revision: loaded.revision };

  function result(status: 'fresh' | 'lease_held' | 'not_modified' | 'stale' | 'activated', lkg?: ModelCatalogLkg<D>): ModelCatalogRefreshResult {
    const active = activate(lkg, env);
    return active.status === 'restart_required' ? active : { status, revision: active.revision };
  }
  async function failure(code: string): Promise<ModelCatalogRefreshResult> {
    const active = activate(await read(), env);
    return active.status === 'restart_required' ? active : { status: 'failed', revision: active.revision, code };
  }

  const ownerId = options.ownerId ?? crypto.randomUUID();
  const lease = await store.acquire(settings, ownerId, checkedAt);
  if (!lease.acquired) return result('lease_held', await read());
  try {
    // Re-check under the lease so a waiter does not refetch a winner's fresh LKG.
    const lkg = await read();
    if (!options.force && lkg && lkg.nextRefreshAt > checkedAt) return result('fresh', lkg);
    const response = await boundedCatalogFetch(
      descriptor.url, lkg, options.fetch ?? globalThis.fetch, options.timeoutMs ?? FETCH_TIMEOUT_MS,
    );
    const etag = response.headers.get('etag');
    const lastModified = response.headers.get('last-modified');
    const metadata = {
      checkedAt, nextRefreshAt: descriptor.nextRefresh(checkedAt, options.random),
      ...(etag && { etag }), ...(lastModified && { lastModified }),
    };
    if (response.status === 304) {
      if (!lkg) return failure('not_modified_without_lkg');
      return result('not_modified', await store.touch(settings, lkg, metadata));
    }
    if (response.status !== 200) return failure(`http_${response.status}`);
    if (!response.bytes) throw new Error('catalog_response_missing_body');
    const acceptance = await store.accept(settings, { bytes: response.bytes, ...metadata });
    if (acceptance.status === 'equivocation') {
      const { revision } = activate(acceptance.lkg, env);
      return { status: 'failed', revision, code: 'equivocation' };
    }
    return result(acceptance.status === 'stale' ? 'stale' : 'activated', acceptance.lkg);
  } catch (error) {
    return failure(refreshFailureCode(error));
  } finally {
    await store.release(settings, ownerId).catch(() => false);
  }
}

export function jitteredNextRefresh(now: number, random: () => number = Math.random): number {
  const sample = Math.min(1, Math.max(0, random()));
  return now + REFRESH_INTERVAL_MS + Math.round((sample - 0.5) * 2 * REFRESH_JITTER_MS);
}

async function boundedCatalogFetch(
  url: string,
  lkg: ModelCatalogLkg<unknown> | undefined,
  fetchImplementation: typeof globalThis.fetch,
  timeoutMs: number,
): Promise<BoundedCatalogResponse> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') throw new Error('source_url_invalid');
  const headers = new Headers();
  if (lkg?.etag) headers.set('if-none-match', lkg.etag);
  if (lkg?.lastModified) headers.set('if-modified-since', lkg.lastModified);
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      const error = new Error('catalog_timeout');
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    const response = await Promise.race([
      fetchImplementation(parsed, {
        method: 'GET',
        headers,
        redirect: 'manual',
        cache: 'no-store',
        signal: controller.signal,
      }),
      deadline,
    ]);
    // Keep redirects observable and reject them ourselves. This yields the
    // same fail-closed result in Worker and Node fetch implementations and is
    // deterministic under the injected test transport.
    if (response.status !== 304 && response.status >= 300 && response.status < 400) {
      throw new Error('redirect_rejected');
    }
    if (response.status !== 200 && response.status !== 304) {
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, headers: response.headers };
    }
    const headerBytes = responseHeaderBytes(response.headers);
    if (headerBytes > MODEL_CATALOG_MAX_BYTES) throw new Error('response_oversized');
    const contentLength = declaredContentLength(response.headers);
    if (contentLength !== undefined && contentLength + headerBytes > MODEL_CATALOG_MAX_BYTES) {
      throw new Error('response_oversized');
    }
    // Wrap the response so the caller's body read remains under this same
    // controller and timeout; the timer is cleared only after bytes complete.
    if (response.status === 304) {
      return { status: response.status, headers: response.headers };
    }
    const bytes = await Promise.race([
      readBoundedBody(response, MODEL_CATALOG_MAX_BYTES - headerBytes, controller.signal),
      deadline,
    ]);
    return { status: response.status, headers: response.headers, bytes };
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

async function readBoundedBody(
  response: Response,
  limit = MODEL_CATALOG_MAX_BYTES,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  // The declared length is checked by the caller against the header budget, so
  // the shared reader only enforces the remaining byte cap.
  return readBoundedBytes(response, {
    maxBytes: limit,
    onOversize: () => new Error('response_oversized'),
    onAbort: () => new Error('catalog_timeout'),
    checkContentLength: false,
    signal,
  });
}

function responseHeaderBytes(headers: Headers): number {
  let bytes = 0;
  for (const [name, value] of headers) {
    bytes += new TextEncoder().encode(`${name}:${value}\r\n`).byteLength;
  }
  return bytes;
}

function refreshFailureCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('timeout') || (error instanceof DOMException && error.name === 'AbortError')) {
    return 'timeout';
  }
  if (message.includes('oversized')) return 'response_oversized';
  if (message.includes('redirect')) return 'redirect_rejected';
  if (message.includes('UTF-8')) return 'invalid_utf8';
  if (message.includes('catalog') || message.includes('Catalog')) return 'invalid_catalog';
  return 'unavailable';
}
