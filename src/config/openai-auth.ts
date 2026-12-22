import type { SettingsStore } from './settings-store.ts';
import type { OpenAiAuthMethod } from './types.ts';

/** Non-secret, installation-wide choice for every canonical openai/* model. */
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

export async function saveOpenAiAuthMethod(
  settings: SettingsStore,
  method: OpenAiAuthMethod,
): Promise<OpenAiAuthMethod> {
  await settings.setSetting(OPENAI_AUTH_METHOD_SETTING_KEY, method);
  return method;
}
