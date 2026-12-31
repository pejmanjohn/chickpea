import { isDeepStrictEqual } from 'node:util';
import * as v from 'valibot';
import { installationRefusesWork } from './installation-admission.ts';
import { requireInstallationScope } from './installation-scope.ts';
import { subscriptionFundingCurrent, subscriptionRunFunded } from './platform-funding.ts';
import type { PlatformEnv } from './state-backend.ts';

const id = v.pipe(v.string(), v.minLength(1), v.maxLength(256), v.regex(/^[^\s\x00-\x1f\x7f]+$/));
const scope = { installationId: id, workspaceId: id };
const connection = {
  ...scope, profileRef: id, profileGeneration: id, selectionRevision: id,
  runnerId: id, policyRevision: id, catalogRevision: id,
};
const subscription = v.strictObject({ kind: v.literal('subscription'), ...connection });
const selection = v.variant('kind', [
  v.strictObject({ kind: v.literal('ordinary'), ...scope }),
  subscription,
]);

/** The host reads its own installation's selection. No profile material,
 * Slack actor or Agent ownership travels in this lookup. A missing read
 * cannot authorize a switch to an API connection. */
export type WorkspaceTurnSelection = v.InferOutput<typeof selection>;
export type WorkspaceTurnReader = (scope: { installationId: string; workspaceId: string }) =>
  Promise<WorkspaceTurnSelection | undefined>;

export const antigravityModelId = 'gemini-4-neon';
export const antigravityModel = 'google/' + antigravityModelId;

export const workspaceTurnRoute = v.strictObject({
  version: v.literal(2), executor: v.literal('antigravity-acp'), payer: v.literal('workspace-subscription'),
  ...connection,
  model: v.literal(antigravityModelId), effort: v.literal('low'),
  surface: v.picklist(['direct_message', 'channel_thread']),
  channelId: id, threadTs: id, memberId: id, agentId: id, agentRevision: id,
});
export type WorkspaceTurnRoute = v.InferOutput<typeof workspaceTurnRoute>;
export type SelectedWorkspaceTurn = Extract<WorkspaceTurnSelection, { kind: 'subscription' }>;

/** Compare the host answer to the installation. Funding and supported
 * models are checked separately for picker reads and live execution. */
export async function workspaceChoice(env: PlatformEnv, read: WorkspaceTurnReader, workspaceId: string) {
  const installationId = requireInstallationScope(env)?.installationId;
  if (!installationId || !v.is(id, workspaceId) || await installationRefusesWork(env)) return;
  const result = v.safeParse(selection, await read({ installationId, workspaceId }));
  if (!result.success || result.output.installationId !== installationId || result.output.workspaceId !== workspaceId) return;
  return Object.freeze(result.output);
}

/** Called before key attribution. Only an explicit ordinary selection may
 * continue into Google API preparation. On a resumed turn the originally
 * selected workspace connection must still be current. */
export async function selectWorkspaceTurn(
  env: PlatformEnv, read: WorkspaceTurnReader,
  { workspaceId, model, effort }: { workspaceId: string; model: string; effort?: string },
  frozen?: SelectedWorkspaceTurn,
): Promise<WorkspaceTurnSelection | undefined> {
  try {
    const expected = frozen === undefined ? undefined : v.parse(subscription, frozen);
    if (!model.startsWith('google/')) return;
    const live = await workspaceChoice(env, read, workspaceId);
    if (!live || expected && !isDeepStrictEqual(live, expected)) return;
    if (live.kind === 'ordinary') return live;
    if (model !== antigravityModel || effort !== undefined && effort !== 'low' ||
        !await subscriptionRunFunded(env) || await installationRefusesWork(env) || !subscriptionFundingCurrent(env)) return;
    return live;
  } catch { return undefined; }
}
