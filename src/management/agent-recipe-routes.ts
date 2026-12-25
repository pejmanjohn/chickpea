/**
 * Core's two recipe routes (docs/design/agent-recipes.md, "The host calls
 * Core through a typed handoff"). Each is served only to an env that carries
 * the recipe handoff, and answers 404 otherwise, so neither exists for a
 * browser, a cookie, or a deployment without a host. Loaded on the first
 * call (app.ts).
 */
import { errorKind } from '../observability/error-facts.ts';
import { type Context, Hono } from 'hono';

import { resolveModelReadiness } from '../config/model-readiness.ts';
import { installationScopeOf } from '../config/installation-scope.ts';
import {
  getSettingsStore,
  getSlackCredentialResolutionDependencies,
  type PlatformEnv,
  resolveStores,
} from '../config/state-backend.ts';
import { SLACK_SETTING_KEYS } from '../slack/credentials.ts';
import { createGatewayDeploymentClient } from '../slack/gateway/runtime.ts';
import { slackInstallationCredentialId } from '../slack/hosted-slack-app.ts';
import { resolveSlackInstallationCredentials } from '../slack/installation-credentials.ts';
import { createDirectSlackTransport } from '../slack/transport/direct.ts';
import { createGatewaySlackTransport } from '../slack/transport/gateway.ts';
import type { SlackTransport } from '../slack/transport/types.ts';
import {
  type AgentRecipeCaller,
  type AgentRecipeDependencies,
  createAgentFromRecipeRequest,
  readAgentRecipeContext,
  recipeAgentReady,
} from './agent-recipe-create.ts';
import {
  AGENT_RECIPE_CONTEXT_PATH,
  AGENT_RECIPE_CREATE_PATH,
  agentRecipeHandoffOf,
} from './agent-recipe-handoff.ts';
import { AGENT_RECIPE_LIMITS } from './agent-recipe.ts';

export interface AgentRecipeRoutesDeps {
  /** Test seam: the dependencies for an env; the installation's live stores and Slack otherwise. */
  dependencies?: (env: PlatformEnv) => AgentRecipeDependencies;
}

/** The document and the answers at their own caps, with room for the rest of the request. */
const MAX_CREATE_BYTES = AGENT_RECIPE_LIMITS.documentBytes + AGENT_RECIPE_LIMITS.answersBytes + 16 * 1024;
const MAX_CONTEXT_BYTES = 4 * 1024;

/**
 * The JSON body, or undefined when it is too large or is not JSON. A recipe
 * route reads nothing else of a request. The bytes are counted as they
 * arrive, whatever Content-Length says or omits: past the cap the stream is
 * cancelled, and nothing read so far is decoded or parsed.
 */
async function readBody(c: Context, maxBytes: number): Promise<unknown> {
  const stream = c.req.raw.body;
  if (!stream) return undefined;
  const declared = Number(c.req.header('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await stream.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

/** Chickpea's own bot for the installation's workspace, through whichever transport the installation uses. */
async function liveSlack(env: PlatformEnv, workspaceId: string): Promise<SlackTransport> {
  const installation = await resolveStores(env).config.getWorkspaceInstallation(workspaceId);
  if (installation?.transportMode === 'gateway') return createGatewaySlackTransport(createGatewayDeploymentClient(env));
  const credentials = await resolveSlackInstallationCredentials(
    slackInstallationCredentialId(env), env, getSlackCredentialResolutionDependencies(env),
  );
  if (!credentials.botToken) throw new Error('Chickpea is not connected to Slack.');
  return createDirectSlackTransport(credentials.botToken, undefined);
}

export function liveAgentRecipeDependencies(env: PlatformEnv): AgentRecipeDependencies {
  const { config, identity } = resolveStores(env);
  const settings = getSettingsStore(env);
  let slack: Promise<SlackTransport> | undefined;
  const transport = (workspaceId: string) => (slack ??= liveSlack(env, workspaceId));
  let name: Promise<string> | undefined;
  return {
    config,
    identity,
    slack: transport,
    // The stored name when Admin has kept one, else Slack's own, so a workspace that has not opened Admin still has it.
    workspaceName: (workspaceId) => (name ??= (async () => {
      const stored = (await settings.getSetting(SLACK_SETTING_KEYS.teamName))?.trim();
      if (stored) return stored;
      try {
        const live = await (await transport(workspaceId)).getWorkspaceInfo?.();
        return live?.teamId === workspaceId ? live.teamName?.trim().slice(0, 120) ?? '' : '';
      } catch {
        return '';
      }
    })()),
    ready: (workspaceId) => recipeAgentReady({
      config,
      workspaceId,
      modelReadiness: () => resolveModelReadiness({ settings, env }),
      platformEnv: env,
    }),
  };
}

export function createAgentRecipeRoutes(deps: AgentRecipeRoutesDeps = {}): Hono {
  const app = new Hono();
  const dependencies = deps.dependencies ?? liveAgentRecipeDependencies;

  const serve = (
    maxBytes: number,
    run: (c: Context, env: PlatformEnv, caller: AgentRecipeCaller, body: unknown) => Promise<Response>,
  ) => async (c: Context): Promise<Response> => {
    const env = c.env as PlatformEnv | undefined;
    const handoff = agentRecipeHandoffOf(env);
    if (!env || !handoff) return c.notFound();
    c.header('Cache-Control', 'no-store');
    try {
      // The env that carried the handoff says which installation this call reaches; the handoff says whose session it is.
      const caller = { handoff, installationId: installationScopeOf(env)?.installationId };
      return await run(c, env, caller, await readBody(c, maxBytes));
    } catch (error) {
      // The error's name only: a recipe route's log never names a member, a workspace or an Agent.
      console.error(JSON.stringify({
        component: 'agent_recipes', event: 'request_failed', error: errorKind(error),
      }));
      return c.json({ error: 'internal_error' }, 500);
    }
  };

  app.post(AGENT_RECIPE_CONTEXT_PATH, serve(MAX_CONTEXT_BYTES, async (c, env, caller, body) => {
    const context = await readAgentRecipeContext(dependencies(env), caller, body);
    if (!('error' in context)) return c.json(context);
    return c.json(context, context.error === 'forbidden' ? 403 : 400);
  }));

  app.post(AGENT_RECIPE_CREATE_PATH, serve(MAX_CREATE_BYTES, async (c, env, caller, body) => {
    const answer = await createAgentFromRecipeRequest(dependencies(env), caller, body);
    if ('error' in answer) return c.json(answer, 403);
    return c.json(answer, 'refused' in answer ? 409 : 200);
  }));

  return app;
}
