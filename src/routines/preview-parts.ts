/** What a preview of a routine's run may use: the parts its real run resolves, before the plan of a practice run cuts them to reads. */
import { resolveAgentRunPlan, type AgentRunPlanParts } from '../agents/run-plan-resolution.ts';
import { resolvedAssignmentFromEffectiveConfig } from '../config/effective-config.ts';
import { resolveModelCredentialAttribution } from '../config/model-credential-refs.ts';
import { resolveModelRoute } from '../config/model-routing.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { RoutineRuntimeAccess } from './runtime.ts';

/** Undefined where only another harness runs the Agent's model, which no preview uses. */
export async function routinePreviewParts(
  access: RoutineRuntimeAccess,
  workspaceId: string,
  { env, settings, config }: {
    env: PlatformEnv | undefined; settings: SettingsStore;
    config: Parameters<typeof resolveAgentRunPlan>[0]['roles'] & Parameters<typeof resolveModelRoute>[1];
  },
): Promise<{
  parts: AgentRunPlanParts;
  assignment: ReturnType<typeof resolvedAssignmentFromEffectiveConfig>;
  credential: Awaited<ReturnType<typeof resolveModelCredentialAttribution>>;
} | undefined> {
  const { model } = access.config;
  const assignment = resolvedAssignmentFromEffectiveConfig(access.config);
  const route = access.config.modelRoute ?? await resolveModelRoute(model, config, env);
  if (route?.harness !== 'standard') return undefined;
  const credential = assignment.modelCredential ?? await resolveModelCredentialAttribution(model, env, settings, undefined, { modelRoute: route });
  const parts = await resolveAgentRunPlan({
    assignment: { ...assignment, modelRoute: route, ...(credential ? { modelCredential: credential } : {}) },
    model,
    workspaceId,
    // Only the connections its runs may use, as a real run resolves them.
    connections: { admitted: access.effectiveConnections ?? [] },
    env,
    settings,
    roles: config,
  });
  return { parts, assignment, credential };
}
