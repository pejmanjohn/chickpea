/**
 * What a host imports to call Core's recipe routes
 * (docs/design/agent-recipes.md, "The host calls Core through a typed
 * handoff"): the handoff, the two paths, and the schemas of each request and
 * answer. The host builds a call with these and reads the answer with them;
 * Core's routes parse and answer with the same ones.
 *
 * Both calls are a POST with a JSON body, on an env that carries the handoff.
 * Each answers 404 without one, 403 with `agentRecipeForbiddenSchema` for a
 * handoff Core will not act on, and 500 with `agentRecipeFailedSchema` when
 * the call itself failed. The context call answers 200 with
 * `agentRecipeContextSchema`, or 400 with `agentRecipeInvalidRequestSchema`.
 * Create answers 200 with `agentRecipeCreatedSchema`, or 409 with
 * `agentRecipeRefusedSchema`.
 */
import { z } from 'zod';

import { AGENT_RECIPE_LIMITS, agentRecipeSchema } from './agent-recipe.ts';

/*
 * The handoff's three values come from the host's verified session and its
 * review receipt. `slackTeamId` is the Slack workspace the session signed in
 * to, and `installationId` the installation the session and receipt belong
 * to. Neither is read from the env the host is about to call: a Slack user ID
 * is the same in every workspace of an Enterprise Grid, so the ID alone does
 * not say which workspace the session is for. `withAgentRecipeHandoff` throws
 * on a malformed handoff. A well-formed one for another installation or
 * workspace than the env's attaches, and both routes answer it 403.
 */
export {
  AGENT_RECIPE_CONTEXT_PATH,
  AGENT_RECIPE_CREATE_PATH,
  AGENT_RECIPE_PATHS,
  type AgentRecipeHandoff,
  agentRecipeHandoffOf,
  withAgentRecipeHandoff,
} from './agent-recipe-handoff.ts';

const zChannelId = z.string().regex(/^[CG][A-Z0-9]{2,30}$/);
const zService = z.string().min(1).max(64);

/** The services the recipe names, so the answer can say which the catalog holds now. */
export const agentRecipeContextRequestSchema = z.strictObject({
  services: z.array(zService).max(AGENT_RECIPE_LIMITS.connections),
});

export const agentRecipeContextSchema = z.strictObject({
  /**
   * The name compile substitutes for `{{workspace_name}}`. The host compiles
   * the review with exactly this value, because Create compiles with Core's
   * own reading of it.
   */
  workspaceName: z.string(),
  /** The Channels this member may choose, by Slack's own view of them now. */
  channels: z.array(z.strictObject({ id: zChannelId, name: z.string() })),
  /**
   * `channels` may lack a Channel this member could choose: Slack's directory
   * is longer than Core reads, Slack did not say which private Channels the
   * member is in, or Slack could not be read at all. Create checks the chosen
   * Channel on its own, so one missing here is not thereby refused.
   */
  channelsTruncated: z.boolean(),
  /** The member's Slack profile zone by its resolved name, when Slack gave one the runtime knows. */
  timeZone: z.string().exactOptional(),
  /** A new Agent could answer now. Advice for the page: Create decides again. */
  ready: z.boolean(),
  services: z.array(z.strictObject({ service: zService, available: z.boolean() })),
});

export const agentRecipeCreateSchema = z.strictObject({
  document: agentRecipeSchema,
  answers: z.record(z.string().max(64), z.union([z.string(), z.number(), z.boolean()])),
  name: z.string(),
  avatar: z.string().max(64),
  channelId: zChannelId.exactOptional(),
  timeZone: z.string().max(128),
  /** The digest of what the member reviewed. Core compiles again and refuses any other result. */
  compiledDigest: z.string().regex(/^[a-f0-9]{64}$/),
  /** Issued by the host for one review. A repeat with the same request returns the same Agent. */
  requestId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  /** The review receipt's expiry, in ms. */
  expiresAt: z.number().int().nonnegative(),
});

export const agentRecipeCreatedSchema = z.strictObject({
  agentId: z.string(),
  /** False when this request had already made its Agent. */
  created: z.boolean(),
  /** False once that Agent is deleted. No second Agent is made. */
  exists: z.boolean(),
});

export const AGENT_RECIPE_REFUSALS = [
  'not_ready',
  'request_conflict',
  'expired',
  'invalid',
  'channel_unavailable',
  'digest_mismatch',
] as const;

export const agentRecipeRefusedSchema = z.strictObject({ refused: z.enum(AGENT_RECIPE_REFUSALS) });

/**
 * Core will not act on this handoff. One answer for every cause: the handoff
 * names another installation or another workspace than the env's, the person
 * is not an active member there, their role may not create Agents, or the
 * installation no longer serves Slack. Create answers it too when any of
 * those changed between its first check and its write.
 */
export const agentRecipeForbiddenSchema = z.strictObject({ error: z.literal('forbidden') });

/** The context call's body is too large, is not JSON, or is not `agentRecipeContextRequestSchema`. */
export const agentRecipeInvalidRequestSchema = z.strictObject({ error: z.literal('invalid_request') });

/** The call failed inside Core. Nothing was created. */
export const agentRecipeFailedSchema = z.strictObject({ error: z.literal('internal_error') });

export type AgentRecipeContextRequest = z.infer<typeof agentRecipeContextRequestSchema>;
export type AgentRecipeContext = z.infer<typeof agentRecipeContextSchema>;
export type AgentRecipeCreate = z.infer<typeof agentRecipeCreateSchema>;
export type AgentRecipeCreated = z.infer<typeof agentRecipeCreatedSchema>;
export type AgentRecipeRefused = z.infer<typeof agentRecipeRefusedSchema>;
export type AgentRecipeCreateRefusal = AgentRecipeRefused['refused'];
