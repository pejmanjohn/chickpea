import type { SettingsStore } from './settings-store.ts';
import type { OpenAiAuthMethod } from './types.ts';

/** Read-only compatibility guard when there is no workspace choice. */
export const OPENAI_AUTH_METHOD_SETTING_KEY = 'provider.openai.authMethod';

/** Existing installs keep their API-key behavior until an operator changes it. */
export async function resolveOpenAiAuthMethod(
  settings: SettingsStore,
): Promise<OpenAiAuthMethod> {
  const { workerSelection } = await import('./model-routing.ts');
  const view = await workerSelection('openai', undefined, settings);
  if (!view.method) {
    const { providerSetupRequired } = await import('./installation-model-access.ts');
    throw providerSetupRequired('openai', true);
  }
  return view.method;
}

/** A broken selection must hide key-backed choices without hiding other providers. */
export async function openAiKeySelected(settings: SettingsStore): Promise<boolean> {
  return await resolveOpenAiAuthMethod(settings).catch(() => undefined) === 'api_key';
}
