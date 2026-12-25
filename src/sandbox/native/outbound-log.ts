import { submissionRefFields } from '../../observability/engine-log.ts';
import * as v from 'valibot';
import { codexErrorFields } from './codex-refusal.ts';
import { claudePaths, claudeRefusals, limitClasses, PLAN_REFUSALS } from './claude-outbound.ts';
import { codexPaths, codexRefusals } from './codex-outbound.ts';
import { grantRefusals, loggedMethods, refusalTypes, type Outcome } from './engine-policy.ts';
import { companion } from './engine-policies.ts';
import { outcomes, providerPhases, validRefs, type TimingRefs } from './engine-timing.ts';

// RPC callers can supply arbitrary bytes. Reconstruct both records from a closed
// vocabulary inside NativeEngine. Never log the bytes, decoder errors or extras.
const decisions = {
  denied_request: true, denied_grant: true, denied_content: true, failed: true,
  forwarded: true, upstream_refused: true, models: true, local: true,
} satisfies Record<Outcome['decision'], true>;
const label = (values: readonly string[]) => v.fallback(v.picklist([...values, 'other']), 'other');
const number = v.fallback(v.optional(v.pipe(v.number(), v.finite(), v.minValue(0))), undefined);
const limits = v.object(Object.fromEntries(Object.entries(limitClasses).map(([k, values]) => [k, v.optional(label(values))])));
const request = v.object({
  decision: label(Object.keys(decisions)),
  reason: v.optional(label([...claudeRefusals, ...codexRefusals, ...grantRefusals])),
  method: label(loggedMethods),
  path: label([...claudePaths, ...codexPaths]),
  ms: number, status: number, seq: number, modelCount: number,
  planRefusal: v.optional(label(PLAN_REFUSALS.map(([name]) => name))),
  errorType: v.optional(label(refusalTypes)),
  limits: v.fallback(v.optional(limits), undefined),
});
const trace = v.object({
  anchorMs: number, dropped: number,
  spans: v.pipe(v.array(v.object({
    name: v.literal('provider'), phase: label(providerPhases),
    startMs: number, endMs: number, outcome: label(outcomes),
  })), v.maxLength(64)),
});

export function recordOutbound(engine: string, container: string, value: unknown, refs?: TimingRefs, flueSubmissionRef?: string) {
  try {
    if (!value || typeof value !== 'object' || !Object.hasOwn(companion, engine)) return;
    const submission = submissionRefFields(flueSubmissionRef ?? refs?.flueSubmissionRef);
    const data = value as Record<string, unknown>;
    if ('spans' in data) {
      if (refs && validRefs(refs)) console.info({ event: 'chickpea.native_engine.trace', process: 'outbound',
        turnRef: refs.turnRef, launchRef: refs.launchRef, ...submission, ...v.parse(trace, data) });
      return;
    }
    const line = v.parse(request, data);
    if (data.rejected === true) console.warn(JSON.stringify({ component: 'engine_egress', event: 'engine_token_rejected', ...submission }));
    if (line.decision === 'denied_request' || line.decision === 'denied_grant' || line.decision === 'failed') {
      companion[engine as keyof typeof companion].policy.failure?.(line.reason ?? line.decision, line.path, container, refs, flueSubmissionRef);
    }
    console.log(JSON.stringify({ component: 'engine_egress', event: 'request', ...submission, ...line,
      ...codexErrorFields({ code: data.errorCode, param: data.errorParam }) }));
  } catch { /* A malformed record or unavailable console cannot fail a grant. */ }
}

// Workers RPC streams carry bytes. A request record at headers and an optional
// trace after the last byte may be split or coalesced in transit.
export function outboundSink(engine: string, container: string, refs?: TimingRefs, flueSubmissionRef?: string) {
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
        try { recordOutbound(engine, container, JSON.parse(line), refs, flueSubmissionRef); }
        catch { /* Drop invalid input. */ }
      }
    },
  });
}
