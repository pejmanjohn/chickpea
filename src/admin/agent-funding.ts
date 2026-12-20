import { engineEnrolled } from '../config/installation-admission.ts';
import type { Context } from 'hono';
import * as v from 'valibot';
import type { AuthPrincipal } from '../auth/types.ts';
import { knownEngine, type AgentFunding, type FundingEngine } from '../config/agent-funding-read.ts';
import { UnknownAgentError } from '../config/errors.ts';
import type { ConfigStore } from '../config/store.ts';

const change = v.strictObject({
  comparison: v.string(),
  funding: v.union([
    v.strictObject({ kind: v.literal('ordinary') }),
    v.strictObject({ kind: v.literal('engine'), engine: v.custom<FundingEngine>(knownEngine), modelPin: v.string() }),
  ]),
});

function project(value: AgentFunding) {
  const { kind, comparison } = value;
  return {
    comparison,
    funding: kind === 'engine' ? { kind, engine: value.engine, modelPin: value.modelPin } : { kind },
  };
}

/** Mounted behind the Admin gate, including its JSON mutation provenance check. */
export async function agentFunding(c: Context, principal: AuthPrincipal | undefined, store: ConfigStore) {
  c.header('Cache-Control', 'no-store');
  if (!principal?.membershipId || principal.machine || principal.authenticatorKind !== 'better_auth' ||
      !engineEnrolled(c.env, { agentId: c.req.param('id')!, ownerMembershipId: principal.membershipId })) {
    return c.body(null, 403);
  }
  const agentId = c.req.param('id')!;
  const actorMembershipId = principal.membershipId;
  try {
    if (c.req.method === 'GET') return c.json(project(await store.getAgentFunding(agentId, actorMembershipId)));
    const parsed = v.safeParse(change, await c.req.json().catch(() => null));
    if (!parsed.success) return c.body(null, 400);
    // The comparison covers the revision too, including a clear followed by a new enrollment.
    const agent = await store.getAgent(agentId);
    const result = await store.changeAgentFunding({
      agentId, actorMembershipId, expectedRevision: agent.revision,
      expectedComparison: parsed.output.comparison, choice: parsed.output.funding,
    });
    if (result.outcome === 'written') return c.json(project(result.funding));
    return c.body(null, result.reason === 'conflict' ? 409 : result.reason === 'forbidden' ? 404 : 400);
  } catch (error) {
    if (error instanceof TypeError &&
        /^The RPC receiver does not implement the method "?config(Get|Change)AgentFunding"?\.?$/.test(error.message)) {
      return c.body(null, 503);
    }
    if (error instanceof UnknownAgentError) return c.body(null, 404);
    throw error;
  }
}
