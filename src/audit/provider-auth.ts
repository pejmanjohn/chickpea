import type {
  FlueEventContext,
  FlueExecutionInterceptor,
  FlueObservation,
} from '@flue/runtime';

import type { ProviderAuthRoute } from '../config/runtime-model.ts';
import { isOpenAiPlatformCompatibilityProviderId } from '../model-compat/provider.ts';
import { retiredProvider } from '../config/retired-model.ts';

export const providerAuthRouteInterceptor: FlueExecutionInterceptor = async (
  _operation,
  _context,
  next,
) => next();

/** Derive the only safe billing-lane fact from Flue's credential-free provider id. */
export function providerAuthRouteFromProviderId(
  providerId: string,
): ProviderAuthRoute | undefined {
  if (retiredProvider(providerId)) return 'openai_subscription';
  if (providerId === 'openai' || isOpenAiPlatformCompatibilityProviderId(providerId)) {
    return 'openai_api_key';
  }
  return undefined;
}

export function observeProviderAuthRoute(
  event: FlueObservation,
  context: FlueEventContext,
): void {
  if (event.type !== 'turn_request') return;
  const providerAuthRoute = providerAuthRouteFromProviderId(event.request.providerId);
  if (providerAuthRoute) {
    context.log.info('provider_auth_route', { providerAuthRoute });
  }
}
