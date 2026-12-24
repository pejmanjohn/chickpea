import * as v from 'valibot';
import { codexErrorFields } from './codex-refusal.ts';
import { limitClasses } from './claude-outbound.ts';
import { companion } from './engine-policies.ts';
import { validRefs, type TimingRefs } from './engine-timing.ts';

// RPC callers can supply arbitrary bytes. Reconstruct both records from a closed
// vocabulary inside NativeEngine. Never log the bytes, decoder errors or extras.
const number = v.pipe(v.number(), v.finite(), v.minValue(0));
const request = v.object({
  decision: v.picklist(['denied_request', 'denied_grant', 'denied_content', 'failed', 'forwarded', 'upstream_refused', 'models', 'local']),
  reason: v.optional(v.picklist(['route', 'headers', 'placeholder', 'tools', 'metadata', 'header_version', 'header_beta',
    'body_size', 'body_syntax', 'body_depth', 'body_shape', 'body_field', 'body_type', 'body_text'])),
  method: v.picklist(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'other']),
  path: v.picklist(['other', '/v1/messages', '/api/claude_code/policy_limits', 'responses', 'models', 'accounts', 'settings']),
  ms: number, status: number, seq: v.optional(number), modelCount: v.optional(number),
  planRefusal: v.optional(v.picklist(['third_party_usage', 'not_claude_code'])),
  errorType: v.optional(v.picklist(['invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error',
    'request_too_large', 'rate_limit_error', 'api_error', 'overloaded_error', 'server_error', 'other'])),
  limits: v.optional(v.object(Object.fromEntries(Object.entries(limitClasses).map(([k, values]) => [k, v.optional(v.picklist(values))])))),
});
const trace = v.object({
  anchorMs: number, dropped: number,
  spans: v.pipe(v.array(v.object({
    name: v.literal('provider'), phase: v.picklist(['grant_check', 'grant_spend', 'body_read', 'upstream_headers',
      'first_sse', 'first_answer_delta', 'last_byte', 'usage_report']),
    startMs: number, endMs: number, outcome: v.picklist(['ok', 'refused', 'error']),
  })), v.maxLength(64)),
});

export function recordOutbound(engine: string, container: string, value: unknown, refs?: TimingRefs) {
  try {
    if (!value || typeof value !== 'object' || !Object.hasOwn(companion, engine)) return;
    const data = value as Record<string, unknown>;
    if ('spans' in data) {
      if (refs && validRefs(refs)) console.info({ event: 'chickpea.native_engine.trace', process: 'outbound',
        turnRef: refs.turnRef, launchRef: refs.launchRef, ...v.parse(trace, data) });
      return;
    }
    const line = v.parse(request, data);
    if (data.rejected === true) console.warn(JSON.stringify({ component: 'engine_egress', event: 'engine_token_rejected' }));
    if (line.decision === 'denied_request' || line.decision === 'denied_grant' || line.decision === 'failed') {
      companion[engine as keyof typeof companion].policy.failure?.(line.reason ?? line.decision, line.path, container, refs);
    }
    console.log(JSON.stringify({ component: 'engine_egress', event: 'request', ...line,
      ...codexErrorFields({ code: data.errorCode, param: data.errorParam }) }));
  } catch { /* A malformed record or unavailable console cannot fail a grant. */ }
}

// Workers RPC streams carry bytes. A request record at headers and an optional
// trace after the last byte may be split or coalesced in transit.
export function outboundSink(engine: string, container: string, refs?: TimingRefs) {
  let remaining = 16_384;
  let pending = '';
  let records = 0;
  return new WritableStream<Uint8Array>({
    write(chunk) {
      if ((remaining -= chunk.byteLength) < 0 || records >= 2) return;
      const lines = (pending + new TextDecoder().decode(chunk)).split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        if (++records > 2) return;
        try { recordOutbound(engine, container, JSON.parse(line), refs); }
        catch { /* Drop invalid input. */ }
      }
    },
  });
}
