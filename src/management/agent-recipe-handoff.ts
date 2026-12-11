/**
 * The handoff a host uses to call Core's recipe routes for a member
 * (docs/design/agent-recipes.md, "The host calls Core through a typed
 * handoff"). The host has verified the session and found the installation; it
 * attaches the session's Slack user, Slack workspace and installation to that
 * installation's env under a symbol only this module holds, so no header,
 * body, cookie or deployment variable can supply one. Small on purpose: app.ts
 * imports it at startup, and the routes it guards load on their first call.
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
 * The signed-in member, as the host's session check found them. All three
 * values come from the verified session and the review receipt, never from the
 * env the host is about to call: a Slack user ID can be the same person in two
 * workspaces of one Enterprise Grid, so the ID alone does not say which
 * workspace the session is for. The routes refuse a handoff whose installation
 * is not the env's, or whose workspace is not that installation's, and read
 * the membership and role again.
 */
export interface AgentRecipeHandoff {
  readonly slackUserId: string;
  /** The Slack workspace the session signed in to. */
  readonly slackTeamId: string;
  /** The installation the session and its receipt belong to. */
  readonly installationId: string;
}

const HANDOFF = Symbol('chickpea.agent-recipe-handoff');
const SLACK_ID = /^[A-Z][A-Z0-9]{1,63}$/;

/**
 * A frozen env copy that carries the handoff. Throws outside installation
 * tenancy, on an env not yet scoped to one installation, on a malformed
 * handoff, or when one is already attached; the input is never changed. A
 * well-formed handoff for another installation or workspace attaches, and the
 * routes answer it as they answer anyone who is not a member.
 */
export function withAgentRecipeHandoff<E extends PlatformEnv>(env: E, handoff: AgentRecipeHandoff): E {
  if (deploymentTenancy(env) !== 'installation' || !installationScopeOf(env)) {
    throw new InstallationContextError(
      'installation_context_invalid',
      'Only a deployment serving many installations hands Core a recipe member, for one installation.',
    );
  }
  if (!handoff || typeof handoff !== 'object' ||
      typeof handoff.slackUserId !== 'string' || !SLACK_ID.test(handoff.slackUserId) ||
      typeof handoff.slackTeamId !== 'string' || !SLACK_ID.test(handoff.slackTeamId) ||
      typeof handoff.installationId !== 'string') {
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
