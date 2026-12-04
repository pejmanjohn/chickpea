import {
  ONBOARDING_JOURNEY_KEY,
  parseOnboardingJourney,
  readOnboardingJourney,
  type OnboardingJourney,
} from '../config/onboarding-state.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { authorizedSeed } from './environment-seed.ts';

/**
 * Operator-only onboarding restart on a QA lane. A lane meets onboarding once,
 * at install, so a verifier who needs to walk the steps after the model choice
 * again restarts the journey here. The new journey keeps the workspace,
 * provider, model and Owner the lane's earlier journey chose, and starts Try
 * now, so replies sent before the restart never complete it. Like the seed
 * route, it exists only on QA targets and answers only the lane's seed token;
 * every other request gets the same empty 404.
 */
export const ENVIRONMENT_ONBOARDING_PATH = '/internal/environment/onboarding';

/** Milestones a coding agent records during setup; they belong to one journey. */
const ONBOARDING_SETUP_KEY = 'onboarding.setup.v1';

export async function environmentOnboardingResponse(input: {
  authorization: string | undefined;
  env: PlatformEnv;
  readBody: () => Promise<string>;
  settings: SettingsStore;
  now?: () => number;
}): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' };
  if (!authorizedSeed(input.authorization, input.env)) {
    return new Response('{}', { status: 404, headers });
  }
  let restart: unknown;
  try {
    restart = (JSON.parse(await input.readBody()) as { restart?: unknown }).restart;
  } catch {
    restart = undefined;
  }
  if (restart !== 'after_model') {
    return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  }
  const current = await readOnboardingJourney(input.settings);
  const earlier = current?.journey;
  if (!earlier?.selectedWorkspaceId || !earlier.selectedProviderId || !earlier.selectedModelId ||
      !earlier.trySlackUserId) {
    return Response.json({ error: 'onboarding_not_restartable' }, { status: 409, headers });
  }
  const at = (input.now ?? Date.now)();
  const journey: OnboardingJourney = {
    version: 2,
    state: 'active',
    startedAt: at,
    ...(earlier.agentId ? { agentId: earlier.agentId } : {}),
    selectedWorkspaceId: earlier.selectedWorkspaceId,
    selectedProviderId: earlier.selectedProviderId,
    selectedModelId: earlier.selectedModelId,
    trySlackUserId: earlier.trySlackUserId,
    tryStartedAt: at,
    ...(earlier.slackAppsStepAt !== undefined ? { slackAppsStepAt: at } : {}),
    ...(earlier.githubStepAt !== undefined ? { githubStepAt: at } : {}),
  };
  const revision = JSON.stringify(journey);
  parseOnboardingJourney(revision);
  const applied = await input.settings.applySettingsPatch({
    expected: { key: ONBOARDING_JOURNEY_KEY, value: current!.revision },
    set: [{ key: ONBOARDING_JOURNEY_KEY, value: revision }],
    delete: [ONBOARDING_SETUP_KEY],
  });
  if (!applied) return Response.json({ error: 'onboarding_changed' }, { status: 409, headers });
  return Response.json({
    schemaVersion: 'chickpea-environment-onboarding/v1',
    target: input.env.CHICKPEA_ENV_TARGET,
    restartedAt: at,
  }, { headers });
}
