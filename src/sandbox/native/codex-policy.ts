import { submissionRefFields } from '../../observability/engine-log.ts';
import { openTransport } from '../../config/engine-transport-outbound.ts';
import type { ClaimSource } from './engine-source-contract.ts';
import { containerRef, validRefs } from './engine-timing.ts';
import { CODEX_DEFAULT_TURN, validPlaceholder } from './engine-spec.ts';
import {
  checkWindow, denied, json, localReply, modelRequest, readCapped, refusalClass, UPSTREAM_ERROR_BODY,
  type EngineOutboundDeps, type OutboundEnv, type OutboundPolicy, type Outcome,
} from './engine-policy.ts';
import { catalogDigest, codexEndpoint, codexPathLabel, decideCodexEgress, codexUsageScanner, type CodexDecision } from './codex-outbound.ts';

type ModelList = Extract<CodexDecision, { kind: 'models' }>;

function classify(body: Response['body'], challenge: boolean) {
  return refusalClass(body, challenge, async error => {
    const { codexErrorFields } = await import('./codex-refusal.ts');
    return codexErrorFields(error);
  });
}

async function codexCredential(env: OutboundEnv, source: ClaimSource) {
  const value = await openTransport(env, source);
  if (!('accountId' in value) || !value.accountId || !value.accessToken) throw new Error('Invalid credential.');
  return { accountId: value.accountId, accessToken: value.accessToken };
}

// The one catalog reservation never creates a spend or usage report.
async function codexModels(
  decision: ModelList, env: OutboundEnv, deps: EngineOutboundDeps, { seq, source }: { seq: number; source: ClaimSource }, renew: () => Promise<void>, signal: AbortSignal,
): Promise<Outcome> {
  checkWindow(env, signal, source);
  const credential = await codexCredential(env, source);
  const rebuilt = decision.rebuild(credential);
  checkWindow(env, rebuilt.signal, source);
  const upstream = await deps.fetch(rebuilt);
  if (upstream.status !== 200) {
    // The CLI can stop after this read without ever making a model request.
    if (upstream.status === 401) {
      const parsed = await classify(upstream.body, true);
      if (parsed.errorType !== 'usage_limit_reached') await renew();
    } else await upstream.body?.cancel();
    return { decision: 'upstream_refused', response: json(upstream.status >= 400 ? upstream.status : 502, UPSTREAM_ERROR_BODY), seq };
  }
  const bytes = await readCapped(upstream.body, 2 * 1024 * 1024);
  if (!bytes) return denied('failed');
  const { models } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!Array.isArray(models) || models.length > 128 || !models.every(m =>
    typeof m?.slug === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(m.slug))) return denied('failed');
  const body = JSON.stringify({ models });
  if (body.includes(credential.accessToken) || body.includes(credential.accountId)) return denied('failed');
  return { decision: 'models', modelCount: models.length, response: json(200, body), seq };
}

export const responsesPolicy: OutboundPolicy = {
  binding: ({ reads, effort }) => ({ catalog: { digest: catalogDigest(reads), effort: effort ?? CODEX_DEFAULT_TURN.reasoning_effort } }),
  path(url) {
    const label = codexPathLabel(url);
    return label === 'other' ? undefined : label;
  },
  identify(request) {
    if (!codexEndpoint(request)) return;
    const placeholder = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!placeholder || !validPlaceholder('codex', placeholder)) return;
    return { placeholder, local: request.method === 'GET', async validate(arrival, timing) {
      const { binding } = arrival;
      if (!binding && request.method !== 'GET') return denied('denied_grant', 'responses_binding');
      const decision = await timing.measure('provider', 'body_read', () => decideCodexEgress(request, {
        placeholder, model: arrival.seq && binding ? binding.model : '', effort: binding?.effort ?? '', tools: binding?.digest ?? [],
      }), result => result.kind === 'deny');
      if (decision.kind === 'local') return localReply(arrival.seq);
      if (decision.kind === 'deny') return denied('denied_request', decision.reason);
      if (decision.kind === 'models') return { read: ({ env, deps, reserved, renew }) => codexModels(decision, env, deps, reserved, renew, request.signal) };
      const forward = modelRequest(decision.model, (env, source) => {
        checkWindow(env, request.signal, source);
        return codexCredential(env, source);
      }, (credential, env, source) => {
        const rebuilt = decision.rebuild(credential);
        checkWindow(env, rebuilt.signal, source);
        return [rebuilt];
      });
      return { ...forward, tools: decision.tools };
    } };
  },
  interrupted(latest) {
    if (latest && latest.state !== 'started') return;
    return { state: 'unknown', responseId: latest?.responseId ?? '',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  },
  async refusal({ status, body }) {
    const parsed = await classify(body, status === 401);
    const renew = status === 401 && parsed.errorType !== 'usage_limit_reached';
    const exhausted = status === 429 && parsed.errorType === 'usage_limit_reached';
    const fields = { ...parsed, errorType:
      ['invalid_request_error', 'authentication_error', 'permission_error', 'rate_limit_error', 'server_error']
        .find(type => type === parsed.errorType) ?? 'other' };
    return { fields, renew, exhausted };
  },
  // The pinned CLI ends the turn as too long only on this code with HTTP 400.
  refusalBody: (status, { errorCode }) => status === 400 && errorCode === 'context_length_exceeded'
    ? '{"type":"error","error":{"type":"api_error","message":"The model request failed.","code":"context_length_exceeded"}}' : undefined,
  responseHeaders: () => new Headers({ 'content-type': 'text/event-stream' }),
  pipeOptions: request => ({ signal: request.signal }),
  scan(report, onByte, onText, tools) {
    let responseId = '';
    return codexUsageScanner(async value => {
      if (value.state !== 'unknown') responseId = value.responseId;
      await report(value.state === 'final' ? value : { state: value.state, responseId,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    }, onByte, onText, tools);
  },
  traceCheck: true,
  failure(reason, path, container, refs, flueSubmissionRef) {
    console.warn({
      event: 'chickpea.codex.failure', errorCode: 'codex_egress', reason, path, ...submissionRefFields(flueSubmissionRef ?? refs?.flueSubmissionRef),
      ...(refs && validRefs(refs) ? { turnRef: refs.turnRef, launchRef: refs.launchRef } : { containerRef: containerRef(container) }),
    });
  },
};
