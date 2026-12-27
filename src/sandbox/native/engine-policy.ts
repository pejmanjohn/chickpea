import type { ClaimSource } from './engine-source-contract.ts';
import type { Claim, EngineEgressCall, EngineEgressResult, EngineGrant, EngineReport } from './engine-contract.ts';
import type { EngineTiming, TimingRefs } from './engine-timing.ts';

export interface EngineOutboundDeps {
  fetch: typeof fetch;
  now(): number;
}

export type OutboundEnv = {
  CHICKPEA_ENGINE_TRANSPORT_KEY?: string;
  CHICKPEA_NATIVE_ENGINES?: string;
  ENGINE: {
    idFromString(id: string): { toString(): string };
    get(id: { toString(): string }): {
      engineEgress(call: EngineEgressCall, local?: boolean, engine?: string): Promise<EngineEgressResult & { sink?: WritableStream<Uint8Array> }>;
      recordDenied(engine: string, line: unknown, installationId?: string): Promise<void>;
    };
  };
  CHICKPEA_TENANCY: string;
  CHICKPEA_ENGINE_UNTIL: string;
};

export type Arrival = Extract<EngineEgressResult, { allow: true }>;
export type UsageReport = Omit<EngineReport, 'seq'>;

type Limits = Record<string, string>;
type RefusalClass = { errorType?: string; planRefusal?: string; errorCode?: string; errorParam?: string };
type Metadata = { limits?: Limits };

export interface ReadContext {
  env: OutboundEnv;
  deps: EngineOutboundDeps;
  reserved: Arrival & { source: ClaimSource };
  renew(): Promise<void>;
}

type Read = { read(context: ReadContext): Promise<Outcome> };
type Forward = { tools?: ReadonlySet<string>; model: string; send(env: OutboundEnv, deps: EngineOutboundDeps, source: ClaimSource): Promise<Response> };

export function checkWindow(env: OutboundEnv, signal: AbortSignal, source: ClaimSource) {
  const now = Date.now();
  const until = Number(env.CHICKPEA_ENGINE_UNTIL);
  if (!Number.isSafeInteger(until) || now >= until || signal.aborted ||
      source.expiresAt !== null && now >= source.expiresAt ||
      now < source.authorizedAt - 1000 || now >= source.authorizedAt + 15000) throw new Error('Grant ended.');
}

export function modelRequest<T>(
  model: string,
  open: (env: OutboundEnv, source: ClaimSource) => T | Promise<T>,
  rebuild: (credential: T, env: OutboundEnv, source: ClaimSource) => [Request] | [string, RequestInit],
): Forward {
  return { model, async send(env, deps, source) {
    const credential = await open(env, source);
    const args = rebuild(credential, env, source);
    return args.length === 1 ? deps.fetch(args[0]) : deps.fetch(args[0], args[1]);
  } };
}

interface Identified {
  placeholder: string;
  local: boolean;
  validate(arrival: Arrival, timing: EngineTiming): Promise<Forward | Outcome | Read>;
}

export interface OutboundPolicy {
  binding?(turn: Claim['request']['command']['turn']): Pick<EngineGrant, 'claude' | 'catalog'>;
  path(url: string): string | undefined;
  identify(request: Request): Identified | Outcome | undefined;
  interrupted?(latest: UsageReport | undefined): UsageReport | undefined;
  metadata?(headers: Headers): Metadata;
  rejectionProof?(env: OutboundEnv, source: ClaimSource): string;
  refusal(response: Response, limits?: Limits): Promise<{
    fields: RefusalClass; rejected?: boolean; renew?: boolean; exhausted: boolean;
  }>;
  retryAfter?(headers: Headers): string | null;
  /** A fixed error body the CLI acts on, for a refusal it must tell apart. Never upstream's own words or identifiers. */
  refusalBody?(status: number, fields: RefusalClass): string | undefined;
  responseHeaders(headers: Headers): Headers;
  pipeOptions?(request: Request): StreamPipeOptions;
  scan(report: (value: UsageReport) => Promise<void>, byte: () => void, text: () => void, tools?: ReadonlySet<string>): TransformStream<Uint8Array, Uint8Array>;
  traceCheck?: boolean;
  failure?(reason: string, path: string, container: string, refs?: TimingRefs, flueSubmissionRef?: string): void;
}

const NOT_FOUND_BODY = '{"type":"error","error":{"type":"not_found_error","message":"Not found."}}';
export const UPSTREAM_ERROR_BODY = '{"type":"error","error":{"type":"api_error","message":"The model request failed."}}';

export type Outcome = { response: Response; seq?: number } & Metadata & RefusalClass & (
  | { decision: 'models'; modelCount: number }
  | { decision: 'forwarded' | 'upstream_refused' | 'local' }
  | { decision: 'denied_request' | 'denied_grant' | 'failed'; reason?: string }
  | { decision: 'denied_content'; reason: string }
);

export const grantRefusals = ['grant_check', 'grant_authority', 'models_binding', 'models_reservation',
  'grant_spend', 'grant_source', 'rejection_proof', 'responses_binding'] as const;
export const denied = (...[decision, reason]: ['denied_grant', typeof grantRefusals[number]] |
  ['denied_request' | 'failed', string?]): Outcome => ({
  response: new Response('Origin is disallowed', { status: 520 }), decision, ...(reason ? { reason } : {}),
});
export function json(status: number, body: string, retryAfter?: string | null): Response {
  return new Response(body, {
    status, headers: { 'content-type': 'application/json', ...(retryAfter ? { 'retry-after': retryAfter } : {}) },
  });
}

export function localReply(seq: number): Outcome {
  return { response: json(404, NOT_FOUND_BODY), decision: 'local', seq };
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The body's bytes, none for a request without one. Undefined when it is over the cap. */
export async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number, boundWait = false): Promise<Uint8Array | undefined> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  const timeout = boundWait ? setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, 1_000) : undefined;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) return undefined;
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        if (boundWait) void reader.cancel().catch(() => {});
        else await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally { clearTimeout(timeout); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export const loggedMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
export const refusalTypes = [
  'invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error', 'request_too_large',
  'rate_limit_error', 'api_error', 'overloaded_error', 'server_error', 'usage_limit_reached',
];

const MAX_ERROR_BODY_BYTES = 16 * 1024;

/** Classify only bounded error JSON. An authentication challenge cannot wait on a stalled stream. */
export async function refusalClass(body: Response['body'], challenge: boolean,
  fields: (error: Record<string, unknown>) => RefusalClass | Promise<RefusalClass>): Promise<RefusalClass> {
  try {
    const bytes = await readCapped(body, MAX_ERROR_BODY_BYTES, challenge);
    const parsed: unknown = bytes ? JSON.parse(new TextDecoder().decode(bytes)) : undefined;
    const error = isRecord(parsed) ? parsed.error : undefined;
    if (!isRecord(error)) return {};
    const { type } = error;
    const kind = typeof type === 'string' ? { errorType: refusalTypes.find(label => label === type) ?? 'other' } : {};
    return { ...kind, ...await fields(error) };
  } catch {
    return {};
  }
}
