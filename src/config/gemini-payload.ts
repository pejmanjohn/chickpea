import {
  clampThinkingLevel, lazyStream,
  type Api, type AssistantMessageEvent, type Model, type ProviderStreams, type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { isRecord } from '../security/content-validation.ts';

/**
 * Asks Google not to keep the request in the project's request logs, which
 * new projects turn on by default. Google documents the top-level `store`
 * field, and generateContent accepted `store: false` live on 2026-11-07.
 */
export const GEMINI_STORE_OPT_OUT = true;

export function decorateGeminiPayloadStreams(streams: ProviderStreams): ProviderStreams {
  const decorate = (send: ProviderStreams['streamSimple']): ProviderStreams['streamSimple'] =>
    (model, context, options) => {
      const prepared = payloadOptions(model, options);
      if (model.id !== 'gemini-helium') return send(model, context, prepared);

      // Pi 1.5.2 uses the numeric major version for levels, call IDs and
      // strict tools. Give only its serializer a versioned ID. Replay must
      // match it too or Pi discards Helium's thought signatures.
      const id = 'gemini-4-helium';
      const messages = context.messages.map(message =>
        message.role === 'assistant' && message.provider === model.provider && message.model === model.id
          ? { ...message, model: id } : message);
      return lazyStream(model, async () => originalModelEvents(
        send({ ...model, id }, { ...context, messages }, prepared), model.id,
      ), undefined, options?.signal);
    };
  return { stream: decorate(streams.stream), streamSimple: decorate(streams.streamSimple) };
}

async function* originalModelEvents(source: AsyncIterable<AssistantMessageEvent>, id: string) {
  for await (const event of source) {
    // Pi shares one live message across partial updates and the final event.
    const message = event.type === 'done' ? event.message : event.type === 'error' ? event.error : event.partial;
    message.model = id;
    yield event;
  }
}

function payloadOptions(model: Model<Api>, options: SimpleStreamOptions | undefined): SimpleStreamOptions {
  // Pi's Google level converter stops at HIGH. Restore XHIGH before the
  // caller hook and SDK see the request, including when max clamps to xhigh.
  const xhigh = options?.reasoning && clampThinkingLevel(model, options.reasoning) === 'xhigh';
  const observe = options?.onProviderStreamEvent;
  return {
    ...options,
    ...(xhigh && { reasoning: 'high' }),
    ...(model.id === 'gemini-helium' && observe && { onProviderStreamEvent: (data: unknown) => observe(data, model) }),
    onPayload: async (payload) => {
      if (isRecord(payload)) {
        if (model.id === 'gemini-helium') payload.model = model.id;
        if (xhigh && isRecord(payload.config) && isRecord(payload.config.thinkingConfig)) {
          payload.config.thinkingConfig.thinkingLevel = 'XHIGH';
        }
      }
      const transformed = await options?.onPayload?.(payload, model);
      const composed = transformed === undefined ? payload : transformed;
      return isRecord(composed)
        ? withGeminiPayloadPolicy(composed, { storeOptOut: GEMINI_STORE_OPT_OUT })
        : composed;
    },
  };
}

export function withGeminiPayloadPolicy(
  payload: Record<string, unknown>,
  policy: { storeOptOut: boolean },
): Record<string, unknown> {
  if (!policy.storeOptOut) return payload;
  const config = isRecord(payload.config) ? payload.config : {};
  const httpOptions = isRecord(config.httpOptions) ? config.httpOptions : {};
  const extraBody = isRecord(httpOptions.extraBody) ? httpOptions.extraBody : {};
  return { ...payload, config: { ...config, httpOptions: { ...httpOptions, extraBody: { ...extraBody, store: false } } } };
}
