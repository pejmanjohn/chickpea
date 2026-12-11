/**
 * The handoff a host uses to call Core's recipe routes for a member
 * (docs/design/agent-recipes.md, "The host calls Core through a typed
 * handoff"). The host has verified the session and found the installation; it
 * attaches the session's member to that installation's env under a symbol
 * only this module holds, so no header, body, cookie or deployment variable
 * can supply one. Small on purpose: app.ts imports it at startup, and the
 * routes it guards load on their first call.
 */
import {
  deploymentTenancy,
  InstallationContextError,
  installationScopeOf,
  validInstallationIdentityId,
} from '../config/installation-scope.ts';
import type { PlatformEnv } from '../config/state-backend.ts';

/** What the review step reads: the workspace, the Channels this member may choose, and whether Create would work now. */
export const AGENT_RECIPE_CONTEXT_PATH = '/internal/agent-recipes/context';
export const AGENT_RECIPE_CREATE_PATH = '/internal/agent-recipes/create';
/** Every recipe route. A host never forwards a browser's request to one; it builds the call itself. */
export const AGENT_RECIPE_PATHS = [AGENT_RECIPE_CONTEXT_PATH, AGENT_RECIPE_CREATE_PATH] as const;

/**
 * The signed-in member, from the host's verified session and receipt. The
 * routes refuse one for another installation or workspace than the env's, and
 * read the membership and role again.
 */
export interface AgentRecipeHandoff {
  readonly slackUserId: string;
  readonly slackTeamId: string;
  readonly installationId: string;
}

const HANDOFF = Symbol('chickpea.agent-recipe-handoff');
const SLACK_ID = /^[A-Z][A-Z0-9]{1,63}$/;

/**
 * A frozen env copy that carries the handoff. Throws outside installation
 * tenancy, on an env not yet scoped to one installation, on a malformed
 * handoff, or when one is already attached; the input is never changed. One
 * for another installation attaches, and the routes refuse it.
 */
export function withAgentRecipeHandoff<E extends PlatformEnv>(env: E, handoff: AgentRecipeHandoff): E {
  if (deploymentTenancy(env) !== 'installation' || !installationScopeOf(env)) {
    throw new InstallationContextError(
      'installation_context_invalid',
      'Only a deployment serving many installations hands Core a recipe member, for one installation.',
    );
  }
  const slackId = (value: unknown) => typeof value === 'string' && SLACK_ID.test(value);
  if (!handoff || typeof handoff !== 'object' || !slackId(handoff.slackUserId) || !slackId(handoff.slackTeamId)) {
    throw new InstallationContextError('installation_context_invalid', 'The recipe handoff is malformed.');
  }
  const installationId = validInstallationIdentityId(handoff.installationId, 'installation');
  if (agentRecipeHandoffOf(env)) {
    throw new InstallationContextError('installation_context_mismatch', 'The env already carries a recipe handoff.');
  }
  return Object.freeze({
    ...env,
    [HANDOFF]: Object.freeze({ slackUserId: handoff.slackUserId, slackTeamId: handoff.slackTeamId, installationId }),
  });
}

/** The handoff a host attached with withAgentRecipeHandoff, if any. */
export function agentRecipeHandoffOf(env: PlatformEnv | undefined): AgentRecipeHandoff | undefined {
  return (env as { [HANDOFF]?: AgentRecipeHandoff } | undefined)?.[HANDOFF];
}
