import type { Claim, EngineEgressCall, EngineEgressResult, EngineGrant, EngineReport } from './engine-contract.ts';
import type { EngineTiming, TimingRefs } from './engine-timing.ts';

export interface EngineOutboundDeps {
  fetch: typeof fetch;
  now(): number;
}

export interface OutboundEnv {
  [slot: `CHICKPEA_CREDENTIAL_KEY_${string}`]: unknown;
  ENGINE: {
    idFromString(id: string): { toString(): string };
    get(id: { toString(): string }): { engineEgress(call: EngineEgressCall, local?: boolean): Promise<EngineEgressResult> };
  };
  CHICKPEA_TENANCY: string;
  CHICKPEA_ENGINE_UNTIL: string;
  CHICKPEA_ENGINE_MEMBER_KEY_ID?: string;
  NATIVE_ENGINE_CLAUDE_TOKEN?: string;
  CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED?: string;
  NATIVE_ENGINE_CODEX_AUTH?: string;
}

export type Arrival = Extract<EngineEgressResult, { allow: true }>;
export type UsageReport = Omit<EngineReport, 'seq'>;

type Consent = Pick<Extract<EngineEgressCall, { op: 'check' }>, 'acceptsCodexMember' | 'acceptsCodexOperator'>;
type Limits = Record<string, string>;
type RefusalClass = { errorType?: string; planRefusal?: string; errorCode?: string; errorParam?: string };
type Metadata = { requestId?: string; limits?: Limits };

export interface ReadContext {
  env: OutboundEnv;
  deps: EngineOutboundDeps;
  stub: ReturnType<OutboundEnv['ENGINE']['get']>;
  reconnect(): ReadContext['stub'];
  authority: { deploymentId?: string; installationId?: string };
  consent: Consent;
  until: number;
}

// A read reserves its own capability. A model request can send only after spend.
type Read = { read(context: ReadContext): Promise<Outcome> };
type Forward = { model: string; send(env: OutboundEnv, deps: EngineOutboundDeps, member?: Arrival['member']): Promise<Response> };

// Keep the credential type private to each adapter. Only the shared spend path
// can invoke send. A synchronous operator read stays adjacent to its fetch.
export function modelRequest<T>(
  model: string,
  open: (env: OutboundEnv, member: Arrival['member']) => T | Promise<T>,
  rebuild: (credential: T, env: OutboundEnv, member: Arrival['member']) => [Request] | [string, RequestInit],
): Forward {
  return { model, async send(env, deps, member) {
    const opened = open(env, member);
    const credential = opened instanceof Promise ? await opened : opened;
    const args = rebuild(credential, env, member);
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
  payer?: {
    member(env: object): boolean;
    operator(env: Pick<OutboundEnv, 'CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED'>): boolean;
    ready(env: object, selector: string): boolean;
  };
  path(url: string): string | undefined;
  identify(request: Request): Identified | Outcome | undefined;
  consent?(env: OutboundEnv, standalone: boolean): Consent;
  allowsSpend(arrival: Arrival, spend: Arrival, consent: Consent, env: OutboundEnv, hosted: boolean): boolean;
  rejectsCredential?(error: unknown, consent: Consent): boolean;
  interrupted?(latest: UsageReport | undefined): UsageReport | undefined;
  metadata?(headers: Headers): Metadata;
  refusal(response: Response, member: boolean, consent: Consent, limits?: Limits): Promise<{
    fields: RefusalClass; rejected: boolean; exhausted: boolean;
  }>;
  retryAfter?(headers: Headers): string | null;
  responseHeaders(headers: Headers): Headers;
  pipeOptions?(request: Request): StreamPipeOptions;
  scan(report: (value: UsageReport) => Promise<void>, byte: () => void, text: () => void): TransformStream<Uint8Array, Uint8Array>;
  traceCheck?: boolean;
  failure?(reason: string, path: string, container: string, refs?: TimingRefs): void;
}

const NOT_FOUND_BODY = '{"type":"error","error":{"type":"not_found_error","message":"Not found."}}';
export const UPSTREAM_ERROR_BODY = '{"type":"error","error":{"type":"api_error","message":"The model request failed."}}';

export type Outcome = { response: Response; seq?: number } & Metadata & RefusalClass & (
  | { decision: 'models'; models: string[] }
  | { decision: 'forwarded' | 'upstream_refused' | 'local' }
  | { decision: 'denied_request' | 'denied_grant' | 'failed'; reason?: string }
  | { decision: 'denied_content'; reason: string }
);

export const denied = (decision: 'denied_request' | 'denied_grant' | 'failed', reason?: string): Outcome => ({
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

const MAX_ERROR_BODY_BYTES = 16 * 1024;

/** Classify only bounded error JSON. A member rejection cannot wait on a stalled stream. */
export async function refusalClass(body: Response['body'], member401: boolean,
  fields: (error: Record<string, unknown>) => RefusalClass | Promise<RefusalClass>): Promise<RefusalClass> {
  try {
    const bytes = await readCapped(body, MAX_ERROR_BODY_BYTES, member401);
    const parsed: unknown = bytes ? JSON.parse(new TextDecoder().decode(bytes)) : undefined;
    const error = isRecord(parsed) ? parsed.error : undefined;
    if (!isRecord(error)) return {};
    const { type } = error;
    const kind = typeof type === 'string' && /^[a-z_]{1,40}$/.test(type) ? { errorType: type } : {};
    return { ...kind, ...await fields(error) };
  } catch {
    return {};
  }
}
