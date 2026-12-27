import { specs } from '../sandbox/native/engine-spec.ts';
import { ENGINE_LIST_MAX_BYTES, decodeEngineDocument, parseEngineDocument } from './engine-schema.ts';
import { sha256Hex } from '../security/digest.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import {
  parseModelCatalogBytes,
  parseModelCatalogValue,
  type ModelCatalogDocumentV1,
} from './schema.ts';

export const MODEL_CATALOG_SETTING_KEYS = {
  mode: 'model.catalog.mode',
  lkg: 'model.catalog.lkg',
  refreshLease: 'model.catalog.refresh-lease',
} as const;

export const ENGINE_MODEL_SETTING_KEYS = {
  lkg: 'model.engines.lkg',
  refreshLease: 'model.engines.refresh-lease',
} as const;

export type ModelCatalogMode = 'bundled' | 'hosted';

export interface ModelCatalogLkg<D = ModelCatalogDocumentV1> {
  schemaVersion: 1;
  sha256: string;
  document: D;
  etag?: string;
  lastModified?: string;
  checkedAt: number;
  nextRefreshAt: number;
}

export interface ModelCatalogCandidate {
  /** Exact fetched bytes. The store parses and hashes its own defensive copy. */
  bytes: Uint8Array;
  etag?: string;
  lastModified?: string;
  checkedAt: number;
  nextRefreshAt: number;
}

export type ModelCatalogAcceptanceResult<D = ModelCatalogDocumentV1> =
  | { status: 'accepted' | 'unchanged'; lkg: ModelCatalogLkg<D> }
  | { status: 'stale' | 'equivocation'; lkg: ModelCatalogLkg<D> };

interface RefreshLease {
  schemaVersion: 1;
  ownerId: string;
  expiresAt: number;
}

const MAX_CAS_ATTEMPTS = 12;
const REFRESH_LEASE_MS = 10_000;

export async function readModelCatalogMode(settings: SettingsStore): Promise<ModelCatalogMode> {
  return await settings.getSetting(MODEL_CATALOG_SETTING_KEYS.mode) === 'bundled'
    ? 'bundled'
    : 'hosted';
}

export function catalogStore<D extends { revision: number }>(descriptor: {
  keys: typeof MODEL_CATALOG_SETTING_KEYS | typeof ENGINE_MODEL_SETTING_KEYS;
  parseBytes(bytes: Uint8Array): { document: D; source?: unknown };
  /** A later engine pin may understand rows this installation had to skip. */
  preserveSource?: boolean;
  replaceInvalid?: boolean;
  parseValue(value: unknown): D;
}) {
  const lkgKey = descriptor.keys.lkg;
  const leaseKey = descriptor.keys.refreshLease;

  async function read(
    settings: SettingsStore,
  ): Promise<ModelCatalogLkg<D> | undefined> {
    const raw = await settings.getSetting(lkgKey);
    return raw === undefined ? undefined : parse(raw);
  }

  async function accept(
    settings: SettingsStore,
    candidate: ModelCatalogCandidate,
  ): Promise<ModelCatalogAcceptanceResult<D>> {
    validateCandidateMetadata(candidate);
    // Parse and hash one defensive copy here, at the persistence boundary. A
    // caller cannot pair trusted-looking metadata with different fetched bytes.
    const bytes = Uint8Array.from(candidate.bytes);
    const { document, source } = descriptor.parseBytes(bytes);
    const sha256 = await sha256Hex(bytes);
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const currentRaw = await settings.getSetting(lkgKey);
      let current: ModelCatalogLkg<D> | undefined;
      if (currentRaw !== undefined) {
        try { current = parse(currentRaw); }
        catch (error) {
          // A corrupt engine list can be replaced under the same CAS fence.
          if (!descriptor.replaceInvalid) throw error;
        }
      }
      if (current) {
        if (document.revision < current.document.revision) {
          return { status: 'stale', lkg: current };
        }
        if (document.revision === current.document.revision && sha256 !== current.sha256) {
          return { status: 'equivocation', lkg: current };
        }
      }
      const unchanged = current?.document.revision === document.revision && current.sha256 === sha256;
      const next = candidateToLkg(candidate, document, sha256);
      const stored = await settings.applySettingsPatch({
        expected: {
          key: lkgKey,
          value: currentRaw ?? null,
        },
        set: [{ key: lkgKey, value: JSON.stringify(source ? { ...next, document: source } : next) }],
      });
      if (stored) {
        return {
          status: unchanged ? 'unchanged' : 'accepted',
          lkg: next,
        };
      }
    }
    throw new Error('Model catalog LKG CAS retry limit exceeded.');
  }

  async function touch(
    settings: SettingsStore,
    expected: ModelCatalogLkg<D>,
    metadata: {
      checkedAt: number;
      nextRefreshAt: number;
      etag?: string;
      lastModified?: string;
    },
  ): Promise<ModelCatalogLkg<D>> {
    const raw = await settings.getSetting(lkgKey);
    if (raw === undefined) throw new Error('Model catalog 304 has no LKG.');
    const current = parse(raw);
    if (current.sha256 !== expected.sha256 ||
        current.document.revision !== expected.document.revision) {
      return current;
    }
    const next: ModelCatalogLkg<D> = {
      ...current,
      checkedAt: metadata.checkedAt,
      nextRefreshAt: metadata.nextRefreshAt,
      ...(metadata.etag !== undefined
        ? { etag: boundedHeader(metadata.etag, 'etag', 256) }
        : current.etag ? { etag: current.etag } : {}),
      ...(metadata.lastModified !== undefined
        ? { lastModified: boundedHeader(metadata.lastModified, 'lastModified', 128) }
        : current.lastModified ? { lastModified: current.lastModified } : {}),
    };
    const persisted = descriptor.preserveSource ? { ...next, document: JSON.parse(raw).document } : next;
    const updated = await settings.applySettingsPatch({
      expected: { key: lkgKey, value: raw },
      set: [{ key: lkgKey, value: JSON.stringify(persisted) }],
    });
    return updated ? next : (await read(settings)) ?? current;
  }

  async function acquire(
    settings: SettingsStore,
    ownerId: string,
    now: number,
  ): Promise<{ acquired: boolean; lease?: RefreshLease }> {
    if (!ownerId || ownerId.length > 128 || !Number.isSafeInteger(now) || now < 0) {
      throw new Error('Invalid model catalog refresh lease request.');
    }
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const raw = await settings.getSetting(leaseKey);
      const current = raw === undefined ? undefined : parseLease(raw);
      if (current && current.expiresAt > now && current.ownerId !== ownerId) {
        return { acquired: false };
      }
      const lease: RefreshLease = { schemaVersion: 1, ownerId, expiresAt: now + REFRESH_LEASE_MS };
      const stored = await settings.applySettingsPatch({
        expected: {
          key: leaseKey,
          value: raw ?? null,
        },
        set: [{ key: leaseKey, value: JSON.stringify(lease) }],
      });
      if (stored) return { acquired: true, lease };
    }
    return { acquired: false };
  }

  async function release(
    settings: SettingsStore,
    ownerId: string,
  ): Promise<boolean> {
    const raw = await settings.getSetting(leaseKey);
    if (raw === undefined) return false;
    const current = parseLease(raw);
    if (current.ownerId !== ownerId) return false;
    return settings.applySettingsPatch({
      expected: { key: leaseKey, value: raw },
      delete: [leaseKey],
    });
  }

  function candidateToLkg(
    candidate: ModelCatalogCandidate,
    document: D,
    sha256: string,
  ): ModelCatalogLkg<D> {
    return {
      schemaVersion: 1,
      sha256,
      document,
      ...(candidate.etag ? { etag: boundedHeader(candidate.etag, 'etag', 256) } : {}),
      ...(candidate.lastModified
        ? { lastModified: boundedHeader(candidate.lastModified, 'lastModified', 128) }
        : {}),
      checkedAt: candidate.checkedAt,
      nextRefreshAt: candidate.nextRefreshAt,
    };
  }

  function parse(raw: string): ModelCatalogLkg<D> {
    if (raw.length > 140 * 1024) throw new Error('Stored model catalog LKG is oversized.');
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error('Stored model catalog LKG is invalid JSON.');
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('Stored model catalog LKG is invalid.');
    }
    const record = value as Record<string, unknown>;
    exactLocalKeys(
      record,
      ['schemaVersion', 'sha256', 'document', 'etag', 'lastModified', 'checkedAt', 'nextRefreshAt'],
      ['schemaVersion', 'sha256', 'document', 'checkedAt', 'nextRefreshAt'],
    );
    if (record.schemaVersion !== 1 || typeof record.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(record.sha256)) {
      throw new Error('Stored model catalog LKG metadata is invalid.');
    }
    const checkedAt = nonNegativeInteger(record.checkedAt, 'checkedAt');
    const nextRefreshAt = nonNegativeInteger(record.nextRefreshAt, 'nextRefreshAt');
    return {
      schemaVersion: 1,
      sha256: record.sha256,
      document: descriptor.parseValue(record.document),
      ...(record.etag !== undefined
        ? { etag: boundedHeader(record.etag, 'etag', 256) }
        : {}),
      ...(record.lastModified !== undefined
        ? { lastModified: boundedHeader(record.lastModified, 'lastModified', 128) }
        : {}),
      checkedAt,
      nextRefreshAt,
    };
  }

  return { read, accept, touch, acquire, release, parse };
}

export const engineStore = catalogStore({
  keys: ENGINE_MODEL_SETTING_KEYS,
  preserveSource: true,
  replaceInvalid: true,
  parseBytes: bytes => {
    const source = decodeEngineDocument(bytes);
    return { document: parseEngineDocument(source, specs), source };
  },
  parseValue: value => {
    if (new TextEncoder().encode(JSON.stringify(value)).length > ENGINE_LIST_MAX_BYTES) throw new Error('Engine catalog oversized');
    return parseEngineDocument(value, specs);
  },
});

export const modelStore = catalogStore({
  keys: MODEL_CATALOG_SETTING_KEYS, parseBytes: bytes => ({ document: parseModelCatalogBytes(bytes) }), parseValue: parseModelCatalogValue,
});
export const {
  read: readModelCatalogLkg, accept: acceptModelCatalogCandidate, touch: touchModelCatalogLkg,
  acquire: acquireModelCatalogRefreshLease, release: releaseModelCatalogRefreshLease, parse: parseStoredLkg,
} = modelStore;

function parseLease(raw: string): RefreshLease {
  if (raw.length > 512) throw new Error('Stored model catalog refresh lease is oversized.');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('Stored model catalog refresh lease is invalid.');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Stored model catalog refresh lease is invalid.');
  }
  const record = value as Record<string, unknown>;
  exactLocalKeys(
    record,
    ['schemaVersion', 'ownerId', 'expiresAt'],
    ['schemaVersion', 'ownerId', 'expiresAt'],
  );
  if (record.schemaVersion !== 1 || typeof record.ownerId !== 'string' ||
      record.ownerId.length === 0 || record.ownerId.length > 128) {
    throw new Error('Stored model catalog refresh lease owner is invalid.');
  }
  return {
    schemaVersion: 1,
    ownerId: record.ownerId,
    expiresAt: nonNegativeInteger(record.expiresAt, 'expiresAt'),
  };
}

function validateCandidateMetadata(candidate: ModelCatalogCandidate): void {
  if (!(candidate.bytes instanceof Uint8Array)) {
    throw new Error('Model catalog candidate bytes are invalid.');
  }
  nonNegativeInteger(candidate.checkedAt, 'checkedAt');
  nonNegativeInteger(candidate.nextRefreshAt, 'nextRefreshAt');
}

function boundedHeader(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || /[\r\n]/.test(value)) {
    throw new Error(`Model catalog ${label} is invalid.`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`Model catalog ${label} is invalid.`);
  }
  return value as number;
}

function exactLocalKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
): void {
  const allowedSet = new Set(allowed);
  if (Object.keys(value).some((key) => !allowedSet.has(key)) ||
      required.some((key) => !Object.hasOwn(value, key))) {
    throw new Error('Stored model catalog record has unexpected fields.');
  }
}
