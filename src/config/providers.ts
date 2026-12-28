import { OFFERED_GEMINI_MODELS } from './gemini-models.ts';
import { isCloudflareTarget } from './runtime-target.ts';

// The shared runtime bootstrap records the deployment lanes available in
// this install (Workers AI REST and the local stub). Key-backed providers are an installation's own, so whether one is
// configured is read per installation (`listInstallationModelProviders`).
const appRegistered = new Set<string>();
const INTERNAL_PROVIDER_IDS = new Set(['openai-subscription']);

export function recordRegisteredProvider(id: string): void {
  appRegistered.add(id);
}

export function forgetRegisteredProvider(id: string): void {
  appRegistered.delete(id);
}

interface ProviderCatalogEntry {
  id: string;
  envVars: readonly string[];
  suggestions: readonly string[];
}

export interface RuntimeModelProvider {
  id: string;
  configured: boolean;
  source: string;
  suggestions: string[];
}

const BUILTIN_ENV_PROVIDERS: readonly ProviderCatalogEntry[] = [
  {
    id: 'anthropic',
    envVars: ['ANTHROPIC_API_KEY'],
    suggestions: [
      'anthropic/claude-fable-5-2',
      'anthropic/claude-opus-5-6',
      'anthropic/claude-sonnet-5-6',
      'anthropic/claude-haiku-5-5',
      'anthropic/claude-fable-5-1',
      'anthropic/claude-opus-5-5',
      'anthropic/claude-sonnet-5-5',
      'anthropic/claude-fable-5',
      'anthropic/claude-opus-5',
      'anthropic/claude-sonnet-5',
      'anthropic/claude-haiku-4-5',
    ],
  },
  {
    id: 'openai',
    envVars: ['OPENAI_API_KEY'],
    suggestions: [
      'openai/gpt-6.3-astra',
      'openai/gpt-6.2-sol',
      'openai/gpt-6.2-astra',
      'openai/gpt-6.1-sol',
      'openai/gpt-6.1-terra',
      'openai/gpt-6-astra',
      'openai/gpt-6-sol',
      'openai/gpt-6-luna',
      'openai/gpt-5.6-sol',
      'openai/gpt-5.6-terra',
      'openai/gpt-5.6-luna',
    ],
  },
  {
    id: 'openrouter',
    envVars: ['OPENROUTER_API_KEY'],
    suggestions: [
      'openrouter/anthropic/claude-sonnet-5',
      'openrouter/openai/gpt-5.6-terra',
      'openrouter/deepseek/deepseek-v4.1-flash',
      'openrouter/z-ai/glm-5.3-flash',
      'openrouter/moonshotai/kimi-k3',
    ],
  },
  {
    id: 'google',
    envVars: ['GEMINI_API_KEY'],
    suggestions: Object.keys(OFFERED_GEMINI_MODELS).map((id) => `google/${id}`),
  },
  {
    id: 'cloudflare-workers-ai',
    envVars: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'],
    suggestions: ['cloudflare-workers-ai/@cf/zai-org/glm-4.7-flash'],
  },
];

// Flue's binding-backed Workers AI provider: exists ONLY on the Cloudflare
// target, where the AI binding makes it available with zero credentials. The
// Cloudflare first-boot seed explicitly pins Default to this provider.
// Listed only there so the node lane's provider registry is unchanged.
const CF_BINDING_PROVIDER: ProviderCatalogEntry = {
  id: 'cloudflare',
  envVars: [],
  suggestions: ['cloudflare/@cf/zai-org/glm-4.7-flash'],
};

export function knownProviderIds(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set(
    listRuntimeModelProviders({ env })
      .filter((provider) => provider.configured)
      .map((provider) => provider.id),
  );
}

export function registeredDeploymentProviders(): ReadonlySet<string> {
  return appRegistered;
}

export function listRuntimeModelProviders({
  env = process.env,
  registeredProviders = appRegistered,
  offered,
}: {
  env?: NodeJS.ProcessEnv;
  registeredProviders?: ReadonlySet<string>;
  /** The only providers this installation is offered, when the deployment limits them. */
  offered?: ReadonlySet<string>;
} = {}): RuntimeModelProvider[] {
  const catalog = (isCloudflareTarget()
    ? [...BUILTIN_ENV_PROVIDERS, CF_BINDING_PROVIDER]
    : BUILTIN_ENV_PROVIDERS).filter((entry) => !offered || offered.has(entry.id));
  const catalogById = new Map(catalog.map((entry) => [entry.id, entry]));
  const ids = new Set(
    [...catalogById.keys(), ...registeredProviders].filter(
      (id) => !INTERNAL_PROVIDER_IDS.has(id) && (!offered || offered.has(id)),
    ),
  );

  return [...ids]
    .sort((a, b) => a.localeCompare(b))
    .map((id) => {
      const entry = catalogById.get(id) ?? customProviderEntry(id);
      // The REST `cloudflare-workers-ai` provider is registered by the shared bootstrap on
      // EVERY target, but on Cloudflare it still needs its own API token +
      // account id to actually work — the keyless entry there is the
      // binding-backed `cloudflare` provider. So on CF ignore its registration:
      // it counts as configured only with real REST credentials, and never
      // masquerades as the keyless default a button deploy relies on.
      const registered =
        registeredProviders.has(id) &&
        !(id === 'cloudflare-workers-ai' && isCloudflareTarget());
      const bindingBacked = entry.id === CF_BINDING_PROVIDER.id && isCloudflareTarget();
      const envConfigured =
        entry.envVars.length > 0 && entry.envVars.every((envVar) => Boolean(env[envVar]));
      return {
        id,
        configured: registered || envConfigured || bindingBacked,
        source: registered
          ? 'registered in src/app.ts'
          : bindingBacked
            ? 'Workers AI binding'
            : entry.envVars.length > 0
              ? `via ${entry.envVars.join(' + ')}`
              : 'custom provider',
        suggestions: [...entry.suggestions],
      };
    });
}

function customProviderEntry(id: string): ProviderCatalogEntry {
  return {
    id,
    envVars: [],
    // Custom providers have no known model catalog — advertise none rather than
    // a fabricated specifier the provider does not actually serve.
    suggestions: [],
  };
}
