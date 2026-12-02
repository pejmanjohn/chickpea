import type { RuntimePlanMcpConnectionV2 } from '../agents/runtime-plan.ts';
import {
  isMetaAdsHelperTool,
  isMetaAdsAccountScopeTool,
  isMetaAdsMcpConnection,
  metaAdsApprovedAccountIds,
} from './meta-ads-policy.ts';

export interface McpPolicyInstructionProjection {
  restrictions: Array<{ connection: string; tools: Record<string, Record<string, string[]>> }>;
  metaHelperScopes: Array<{ connection: string; tool: string; approvedAccountIds: string[] }>;
  metaWriteScopes: Array<{ connection: string; tool: string; approvedAccountIds: string[] }>;
}

/** Keep helper authorization scope out of the provider-input instruction. */
export function projectMcpPolicyInstructions(
  connections: readonly RuntimePlanMcpConnectionV2[],
): McpPolicyInstructionProjection {
  const restrictions = connections.flatMap((connection) => {
    const tools = Object.fromEntries(Object.entries(connection.toolArgumentConstraints ?? {})
      .filter(([name]) => !(isMetaAdsMcpConnection(connection) && isMetaAdsAccountScopeTool(name))));
    return Object.keys(tools).length > 0 ? [{ connection: connection.id, tools }] : [];
  });
  const metaHelperScopes = connections.flatMap((connection) =>
    !isMetaAdsMcpConnection(connection) ? [] : Object.entries(connection.toolArgumentConstraints ?? {})
      .flatMap(([name, constraints]) => {
        if (!isMetaAdsHelperTool(name)) return [];
        const accountIds = metaAdsApprovedAccountIds(constraints);
        return accountIds ? [{ connection: connection.id, tool: name, approvedAccountIds: accountIds }] : [];
      }));
  const metaWriteScopes = connections.flatMap((connection) =>
    !isMetaAdsMcpConnection(connection) ? [] : Object.entries(connection.toolArgumentConstraints ?? {})
      .flatMap(([name, constraints]) => {
        if (!isMetaAdsAccountScopeTool(name) || isMetaAdsHelperTool(name)) return [];
        const accountIds = metaAdsApprovedAccountIds(constraints);
        return accountIds ? [{ connection: connection.id, tool: name, approvedAccountIds: accountIds }] : [];
      }));
  return { restrictions, metaHelperScopes, metaWriteScopes };
}

export const META_ADS_BUDGET_EDIT_INSTRUCTION = "Changing an active campaign's daily budget takes two Meta writes, " +
  "and the steps are the same in a direct message, a channel, or a reply in a scheduled post's thread. A person's " +
  'approval that names the campaign and its current and new daily budget, such as "change Spring Sale from $20/day ' +
  'to $19/day", authorizes staging and publishing that one change. A recommendation, including one in a scheduled ' +
  'report, authorizes neither: in a scheduled run, recommend the change and wait for a reply that approves it. ' +
  '1. Read the campaign live and its pending draft with ads_get_ad_entities (object_state "live", then "draft"). ' +
  'Confirm the ad account, its currency, the current daily budget, and the status, and note effective_status ' +
  'separately. If the current budget differs from the approved starting budget, or the campaign already has pending ' +
  "edits, stop and say what you found. 2. Stage only daily_budget with ads_update_entity, in the currency's minor " +
  'units (reads show dollars; $19 is 1900 cents), without status. is_draft true means staged, not live. is_draft ' +
  'false means Meta applied it directly: skip to step 5. If Meta paused the campaign or reports errors, stop and ' +
  'report it; never reactivate. 3. Read the draft again and check it holds only the approved daily budget. ' +
  '4. Publish with ads_activate_entity: entity_type "campaign", entity_id and object_ids set to that one campaign, ' +
  'and no publish_as_active. PUBLISHING means Meta accepted it, not that it is live. 5. Read the campaign live, up ' +
  'to three times. Report the saved daily budget, the configured status, and any delivery status still processing. ' +
  'If an answer is lost or times out, read the campaign live and its draft before any other write. If a step is ' +
  'refused, report the state it leaves: unchanged, staged and not published, or published and processing. If you ' +
  'keep a log of budget changes, record only this verified outcome.';

/** The budget steps, for a plan whose Meta Ads connection may write with ads_update_entity. */
export function metaAdsBudgetEditInstruction(
  connections: readonly RuntimePlanMcpConnectionV2[],
): string | undefined {
  return connections.some((connection) => isMetaAdsMcpConnection(connection) &&
    connection.writeTools?.includes('ads_update_entity'))
    ? META_ADS_BUDGET_EDIT_INSTRUCTION
    : undefined;
}
