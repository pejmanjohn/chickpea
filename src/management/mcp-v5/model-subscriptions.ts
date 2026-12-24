import { engineBound, enrollmentRetryAfter, workspaceSubscriptionEnabled } from '../../config/installation-admission.ts';
import { deploymentServesManyInstallations } from '../../config/installation-scope.ts';
import { subscriptionOffered } from '../../config/model-choices.ts';
import type { Vendor } from '../../config/model-routing.ts';
import { subscriptionFunding } from '../../config/platform-funding.ts';
import type { PlatformEnv } from '../../config/state-backend.ts';

export const subscriptionNames = { anthropic: 'Claude', openai: 'ChatGPT' } as const;
type Offer = 'available' | 'requires_own_ai' | 'unavailable' | 'unknown';

/** Only the offer. Connection status in Admin can contain a pending device code. */
export async function subscriptionOffers(input: PlatformEnv | undefined): Promise<Record<Vendor, Offer>> {
  if (!engineBound(input)) return { anthropic: 'unavailable', openai: 'unavailable' };
  const env = input;
  const hosted = deploymentServesManyInstallations(env);
  let funding: ReturnType<typeof subscriptionFunding> | undefined;
  async function offer(vendor: Vendor): Promise<Offer> {
    if (hosted && !await workspaceSubscriptionEnabled(env, vendor)) {
      return enrollmentRetryAfter(env, vendor) === undefined ? 'unavailable' : 'unknown';
    }
    if (!subscriptionOffered(vendor, env)) return 'unavailable';
    if (!hosted) return 'available';
    const source = await (funding ??= subscriptionFunding(env));
    return source === 'customer' ? 'available' : source === 'platform' ? 'requires_own_ai' : 'unknown';
  }
  const [anthropic, openai] = await Promise.all([offer('anthropic'), offer('openai')]);
  return { anthropic, openai };
}
