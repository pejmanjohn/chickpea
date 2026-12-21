import { engineUntil } from './engine-config.ts';
import { codexMemberConfigured, codexMemberRing, codexOperatorConfigured } from './codex-member.ts';
import { RejectedCodexExpiry, openCodexForOutboundOnly } from '../../config/engine-credential-outbound.ts';
import { listSeal } from './engine-rejection.ts';
import { containerRef, validRefs } from './engine-timing.ts';
import { validPlaceholder } from './engine-spec.ts';
import {
  denied, json, localReply, modelRequest, readCapped, refusalClass, UPSTREAM_ERROR_BODY,
  type Arrival, type EngineOutboundDeps, type OutboundEnv, type OutboundPolicy, type Outcome, type ReadContext,
} from './engine-policy.ts';
import { codexAuth } from './codex-auth.ts';
import { catalogDigest, codexEndpoint, codexPathLabel, decideCodexEgress, codexUsageScanner, type CodexDecision } from './codex-outbound.ts';

type ModelList = Extract<CodexDecision, { kind: 'models' }>;

function classify(body: Response['body'], member401: boolean) {
  return refusalClass(body, member401, async error => {
    const { codexErrorFields } = await import('./codex-refusal.ts');
    return codexErrorFields(error);
  });
}

async function codexCredential(env: OutboundEnv, member?: Arrival['member']) {
  if (member) {
    if (!('expiresAt' in member) || member.scope.engine !== 'codex') throw new Error('Invalid credential.');
    return openCodexForOutboundOnly(codexMemberRing(env), member);
  }
  if (!codexOperatorConfigured(env)) throw new Error('Invalid arrangement.');
  const credential = codexAuth(env.NATIVE_ENGINE_CODEX_AUTH);
  if (!credential) throw new Error('Invalid credential.');
  return credential;
}

function checkCodexWindow(env: OutboundEnv, signal: AbortSignal, member?: Arrival['member']) {
  const now = Date.now();
  if (member && 'expiresAt' in member && now >= member.expiresAt) throw new RejectedCodexExpiry();
  if (signal.aborted || now >= engineUntil(env.CHICKPEA_ENGINE_UNTIL) ||
      member && (now < member.authorizedAt - 1000 || now >= member.authorizedAt + 15000)) throw new Error('Grant ended.');
}

function matchesCodexMember(check: Arrival, result: Arrival) {
  const member = result.member;
  return check.requiresMember === true && !check.member && !check.codexOperator && !result.codexOperator &&
    !result.requiresMember && member?.scope.engine === 'codex' && 'expiresAt' in member &&
    check.seq === result.seq && member.scope.installationId === check.deploymentId &&
    member.scope.membershipId === check.ownerMembershipId;
}

// The one catalog reservation never creates a spend or usage report.
async function codexModels(
  decision: ModelList, env: OutboundEnv, deps: EngineOutboundDeps, { seq, member }: Arrival, reject: () => Promise<void>,
): Promise<Outcome> {
  const credential = await codexCredential(env, member);
  const rebuilt = decision.rebuild(credential);
  checkCodexWindow(env, rebuilt.signal, member);
  const upstream = await deps.fetch(rebuilt);
  if (upstream.status !== 200) {
    // The CLI can stop after this read without ever making a model request.
    if (member && upstream.status === 401) {
      const parsed = await classify(upstream.body, true);
      if (parsed.errorType !== 'usage_limit_reached') await reject();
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
  return { decision: 'models', models: models.map(m => m.slug), response: json(200, body), seq };
}

async function readModels(
  checked: ModelList, request: Request, arrival: Arrival, { env, deps, stub, reconnect, authority, consent, until }: ReadContext,
): Promise<Outcome> {
  const { placeholder } = checked;
  const { installationId, ownerMembershipId: owner } = arrival;
  const { acceptsCodexMember: personal, acceptsCodexOperator: operator } = consent;
  if (!arrival.seq || !arrival.binding || request.signal.aborted || Date.now() >= until) return denied('denied_grant');
  if (operator && (arrival.codexOperator !== true || arrival.member || arrival.requiresMember ||
      !codexOperatorConfigured(env))) return denied('denied_grant');
  const reserved = await stub.engineEgress({ op: 'models', placeholder, seq: arrival.seq, ...authority, ...consent });
  if (!reserved.allow) return localReply(arrival.seq);
  if (reserved.installationId !== installationId || reserved.deploymentId !== arrival.deploymentId ||
      reserved.ownerMembershipId !== owner || reserved.seq !== arrival.seq ||
      (personal ? !matchesCodexMember(arrival, reserved) :
        !operator || reserved.codexOperator !== true || reserved.member || reserved.requiresMember)) return denied('denied_grant');
  if (personal && !reserved.listEpoch) return denied('denied_grant');
  const reject = async () => {
    if (!reserved.member || !reserved.listEpoch || !reserved.deploymentId) return;
    const call = { op: 'listRejected' as const, placeholder, deploymentId: reserved.deploymentId, seq: reserved.seq,
      acceptsCodexMember: true as const, epoch: reserved.listEpoch, seal: listSeal(reserved.member) };
    // Retry only the observation. A duplicate or a superseded read is inert.
    try { await stub.engineEgress(call); }
    catch { await reconnect().engineEgress(call).catch(() => {}); }
  };
  try {
    checkCodexWindow(env, request.signal, reserved.member);
    return await codexModels(checked, env, deps, reserved, reject);
  } catch (error) {
    if (error instanceof RejectedCodexExpiry) await reject();
    throw error;
  }
}

export const responsesPolicy: OutboundPolicy = {
  binding: ({ reads, effort }) => ({ catalog: { digest: catalogDigest(reads), effort: effort ?? 'medium' } }),
  payer: {
    member: codexMemberConfigured,
    operator: codexOperatorConfigured,
    ready: (env, selector) => codexMemberRing(env).currentKeyId === selector,
  },
  path(url) {
    const label = codexPathLabel(url);
    return label === 'other' ? undefined : label;
  },
  consent(env, standalone) {
    const personal = standalone && !Object.hasOwn(env, 'CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED') &&
      (Object.hasOwn(env, 'CHICKPEA_CREDENTIAL_KEY_CURRENT_ID') || !Object.hasOwn(env, 'NATIVE_ENGINE_CODEX_AUTH'));
    const operator = standalone && !personal;
    return personal ? { acceptsCodexMember: true } : operator ? { acceptsCodexOperator: true } : {};
  },
  identify(request) {
    if (!codexEndpoint(request)) return;
    const placeholder = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!placeholder || !validPlaceholder('codex', placeholder)) return;
    return { placeholder, local: request.method === 'GET', async validate(arrival, timing) {
      const { binding } = arrival;
      if (!binding && request.method !== 'GET') return denied('denied_grant');
      const decision = await timing.measure('provider', 'body_read', () => decideCodexEgress(request, {
        placeholder, model: arrival.seq && binding ? binding.model : '', effort: binding?.effort ?? '', tools: binding?.digest ?? [],
      }), result => result.kind === 'deny');
      if (decision.kind === 'local') return localReply(arrival.seq);
      if (decision.kind === 'deny') return denied('denied_request', decision.reason);
      if (decision.kind === 'models') return { read: context => readModels(decision, request, arrival, context) };
      return modelRequest(decision.model, (env, member) => {
        checkCodexWindow(env, request.signal, member);
        return codexCredential(env, member);
      }, (credential, env, member) => {
        const rebuilt = decision.rebuild(credential);
        checkCodexWindow(env, rebuilt.signal, member);
        return [rebuilt];
      });
    } };
  },
  allowsSpend(arrival, spend, { acceptsCodexMember: personal, acceptsCodexOperator: operator }, env) {
    if (personal) return matchesCodexMember(arrival, spend);
    return !operator || (arrival.codexOperator === true && spend.codexOperator === true && !arrival.member &&
      !spend.requiresMember && !spend.member && codexOperatorConfigured(env));
  },
  rejectsCredential: (error, consent) => error instanceof RejectedCodexExpiry && !!consent.acceptsCodexMember,
  interrupted(latest) {
    if (latest && latest.state !== 'started') return;
    return { state: 'unknown', responseId: latest?.responseId ?? '',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  },
  async refusal({ status, body }, member, consent) {
    const parsed = await classify(body, status === 401 && member);
    const rejected = status === 401 && (consent.acceptsCodexMember ? parsed.errorType !== 'usage_limit_reached' :
      parsed.errorType === 'authentication_error' && !parsed.planRefusal);
    const exhausted = status === 429 && parsed.errorType === 'usage_limit_reached';
    const fields = { ...parsed, errorType:
      ['invalid_request_error', 'authentication_error', 'permission_error', 'rate_limit_error', 'server_error']
        .find(type => type === parsed.errorType) ?? 'other' };
    return { fields, rejected, exhausted };
  },
  responseHeaders: () => new Headers({ 'content-type': 'text/event-stream' }),
  pipeOptions: request => ({ signal: request.signal }),
  scan(report, onByte, onText) {
    let responseId = '';
    return codexUsageScanner(async value => {
      if (value.state !== 'unknown') responseId = value.responseId;
      await report(value.state === 'final' ? value : { state: value.state, responseId,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    }, onByte, onText);
  },
  traceCheck: true,
  failure(reason, path, container, refs) {
    console.warn({
      event: 'chickpea.codex.failure', errorCode: 'codex_egress', reason, path,
      ...(refs && validRefs(refs) ? { turnRef: refs.turnRef, launchRef: refs.launchRef } : { containerRef: containerRef(container) }),
    });
  },
};
