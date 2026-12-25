/**
 * OpenAI prompt caching across Slack threads. pi-ai sends Flue's per-thread
 * affinity ID as `prompt_cache_key` and leaves only OpenAI's implicit write
 * at the end of the prompt, so a new thread never reads the tools and
 * constant block another thread wrote. On a model that takes explicit
 * breakpoints, a Slack turn whose developer message opens with a constant
 * block gets one breakpoint after that block and a key its installation
 * shares. `prompt_cache_options` stays as pi-ai built it: explicit mode would
 * drop the implicit write that same-thread follow-ups read. A model that
 * takes `additional_tools` gets its tools in an item at the head of the
 * input, so the breakpoint covers them before the constant block, as it
 * covers a top-level tool list.
 */
import { errorKind } from '../observability/error-facts.ts';
import type { Api, Model, OpenAIResponsesCompat } from '@earendil-works/pi-ai';

import { isRecord } from '../security/content-validation.ts';
import { sha256Hex } from '../security/digest.ts';
import type { ModelRequestPurpose } from '../usage/model-requests.ts';
import type { SharedPrefixDecision } from './shared-prefix.ts';
import { SHARED_PREFIX_LAST_TOOL, classifySlackSystemText } from './shared-prefix-layout.ts';

type Payload = Record<string, unknown>;

/** `ckp1:` and 32 hex digits of SHA-256(installationId): under OpenAI's 64 characters, no raw ID, versioned for re-keying. */
export type PromptCacheKey = string & { readonly __promptCacheKey: true };

/** Requests in one scope may read each other's prefix. Never below an installation, never across two. */
export interface PromptCacheScope {
  readonly installationId: string;
}

/** Cut the developer text after `offset` UTF-16 units; the part before the cut ends in an explicit breakpoint. */
export interface PrefixCut {
  readonly offset: number;
}

export type LeaveReason =
  /** The model lacks pi-ai's flag, or the endpoint is not OpenAI's. */
  | 'breakpoints_unsupported'
  /** pi-ai sent no key, or explicit mode, which caches nothing without breakpoints. */
  | 'caching_off'
  | 'caller_breakpoints'
  /** The input does not open with a developer message with string content, after an `additional_tools` item if one leads. */
  | 'no_developer_text'
  | 'not_shared_slack_turn'
  | 'reduced_slack_turn';

export type PromptCachePlan =
  | { readonly action: 'share'; readonly cuts: readonly [PrefixCut, ...PrefixCut[]] }
  | { readonly action: 'leave'; readonly reason: LeaveReason };

/** A Slack turn left for one of these reasons went out without the prefix it should share. */
const MISSED: Readonly<Record<LeaveReason, boolean>> = {
  breakpoints_unsupported: false,
  caching_off: false,
  caller_breakpoints: false,
  no_developer_text: true,
  not_shared_slack_turn: true,
  reduced_slack_turn: false,
};

const OPENAI_ORIGIN = 'https://api.openai.com';

/** pi-ai's flag, set on GPT-5.6 and later, on OpenAI's own endpoint: a proxy may refuse the field. */
export function explicitBreakpointsOffered(model: Model<Api>): boolean {
  return model.api === 'openai-responses' &&
    (model.compat as OpenAIResponsesCompat | undefined)?.supportsExplicitPromptCacheMode === true &&
    httpsOrigin(model.baseUrl) === OPENAI_ORIGIN;
}

/** Pure. The model is checked before the payload is read. */
export function planPromptCache(payload: Payload, model: Model<Api>): PromptCachePlan {
  if (!explicitBreakpointsOffered(model)) return leave('breakpoints_unsupported');
  if (typeof payload.prompt_cache_key !== 'string' || explicitMode(payload.prompt_cache_options)) {
    return leave('caching_off');
  }
  const input = Array.isArray(payload.input) ? payload.input : [];
  if (input.some(carriesBreakpoint)) return leave('caller_breakpoints');
  const developer = input[developerIndex(input)];
  if (!isRecord(developer) || developer.role !== 'developer' || typeof developer.content !== 'string') {
    return leave('no_developer_text');
  }
  const system = classifySlackSystemText(developer.content);
  if (system.kind === 'reduced') return leave('reduced_slack_turn');
  if (system.kind === 'other') return leave('not_shared_slack_turn');
  return { action: 'share', cuts: [{ offset: developer.content.length - system.tail.length }] };
}

export async function promptCacheKey(scope: PromptCacheScope): Promise<PromptCacheKey> {
  return `ckp1:${(await sha256Hex(scope.installationId)).slice(0, 32)}` as PromptCacheKey;
}

/**
 * For a payload `planPromptCache` shares: replaces only `prompt_cache_key`
 * and the developer message's `content`, whose `input_text` parts join to
 * the original text. Copies, never mutates.
 */
export function applyPromptCachePlan(payload: Payload, cuts: readonly PrefixCut[], key: PromptCacheKey): Payload {
  const input = [...payload.input as unknown[]];
  const at = developerIndex(input);
  const developer = input[at] as Payload;
  const text = developer.content as string;
  const bounds = [0, ...cuts.map((cut) => cut.offset), text.length];
  const content = bounds.slice(1).flatMap((end, index) => {
    const part = text.slice(bounds[index], end);
    if (part.length === 0) return [];
    return [index < cuts.length
      ? { type: 'input_text', text: part, prompt_cache_breakpoint: { mode: 'explicit' } }
      : { type: 'input_text', text: part }];
  });
  input[at] = { ...developer, content };
  return { ...payload, prompt_cache_key: key, input };
}

/** Any throw sends the payload as given. The charge's shared prefix stays Anthropic's alone. */
export async function shareOpenAIPromptCache(
  payload: Payload,
  request: {
    readonly requestId: string;
    readonly model: Model<Api>;
    readonly scope: PromptCacheScope;
    readonly purpose: ModelRequestPurpose;
  },
): Promise<SharedPrefixDecision> {
  try {
    const plan = planPromptCache(payload, request.model);
    if (plan.action === 'leave') {
      if (MISSED[plan.reason] && request.purpose === 'reply' && mountsSlackTools(payload)) {
        console.warn('[chickpea] OpenAI Slack turn went out without the shared prompt prefix', {
          model: request.model.id, reason: plan.reason, requestId: request.requestId,
        });
      }
      return { payload, sharedPrefix: null };
    }
    return { payload: applyPromptCachePlan(payload, plan.cuts, await promptCacheKey(request.scope)), sharedPrefix: null };
  } catch (error) {
    console.warn('[chickpea] OpenAI prompt cache plan failed; the request goes out as built', {
      model: request.model.id,
      requestId: request.requestId,
      error: errorKind(error),
    });
    return { payload, sharedPrefix: null };
  }
}

function leave(reason: LeaveReason): PromptCachePlan {
  return { action: 'leave', reason };
}

/** pi-ai declares every tool of a model that takes `additional_tools` in items, starting with one at the head of the input. */
function isAdditionalTools(item: unknown): item is Payload & { readonly tools: unknown } {
  return isRecord(item) && item.type === 'additional_tools';
}

function developerIndex(input: readonly unknown[]): number {
  return isAdditionalTools(input[0]) ? 1 : 0;
}

/** Only a Slack turn mounts the last universal tool, in the top-level list or an `additional_tools` item. */
function mountsSlackTools(payload: Payload): boolean {
  const input = Array.isArray(payload.input) ? payload.input : [];
  return [payload.tools, ...input.filter(isAdditionalTools).map((item) => item.tools)].some((tools) =>
    Array.isArray(tools) && tools.some((tool) => isRecord(tool) && tool.name === SHARED_PREFIX_LAST_TOOL));
}

function explicitMode(options: unknown): boolean {
  return isRecord(options) && options.mode === 'explicit';
}

/** A breakpoint on a message part or a tool output's part. */
function carriesBreakpoint(item: unknown): boolean {
  if (!isRecord(item)) return false;
  return [item.content, item.output].some((parts) => Array.isArray(parts) &&
    parts.some((part) => isRecord(part) && 'prompt_cache_breakpoint' in part));
}

function httpsOrigin(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    return url.protocol === 'https:' ? url.origin : undefined;
  } catch {
    return undefined;
  }
}
