import { CONNECTOR_PAGE_FONTS, fontFaceCss } from '../assets/fonts.ts';
import { safeSetupDestination } from '../auth/setup-handoff.ts';
import { escapeHtml } from '../security/html-escape.ts';
import { CHICKPEA_FAVICON_HTML, CHICKPEA_WORDMARK_CSS, CHICKPEA_WORDMARK_HTML } from '../brand/chickpea-mark.ts';
import { AGENT_ID_PATTERN } from '../config/agent-id.ts';
import { CONNECTOR_LOGOS } from '../config/connector-logos.ts';
import { mcpPresetKeyOptional, resolveConnectorCatalogPreset } from '../config/presets.ts';
import type { CustomAgentConfig } from '../config/types.ts';
import {
  managedConnectorReadCopy,
  managedConnectorWriteSummary,
} from '../connections/managed-copy.ts';
import type { ManagementSetupRecord } from './types.ts';

export interface ConnectorLandingPageInput {
  setup: ManagementSetupRecord;
  agent: CustomAgentConfig;
  workspaceName?: string | undefined;
  avatarUrl?: string;
  failureMessage?: string;
  writeAvailable?: boolean;
  /** Reconnect keeps this owner and the Agent's current tools. */
  locked?: {
    ownerKind: 'member' | 'team';
    access?: 'read' | 'write' | 'reporting' | 'editing';
  };
  changingSelection?: string;
  /** Sign-in stopped before the provider opened; continuing asks for a different account. */
  signInNotice?: { ownerKind: 'member' | 'team'; message: string };
  /** A reconnect link for a sign-in other Agents use too. */
  sharedSignIn?: boolean;
  /** The finished setup woke its Agent, which is continuing in Slack. */
  continuing?: boolean;
  /** A link an app asked for over MCP: the success page sends the person back to it, by name when known. */
  returnTo?: { app?: string };
  /** Sign-ins the person may use for this Agent without signing in again, per owner kind. */
  reusable?: Record<'member' | 'team', ReusableSetupSignIn[]>;
  accessReview?: {
    tools: Array<{
      name: string;
      title?: string;
      description?: string;
      effect?: 'read' | 'write';
      available: boolean;
      selected: boolean;
      requiresEditingAccess?: boolean;
    }>;
    approvedAccountIds: string[];
  };
}

export interface ReusableSetupSignIn {
  sourceConnectionId: string;
  /** Who signed in, by display name; empty when unknown. */
  label: string;
  signedByYou: boolean;
  pages: Array<{ handle: string; kind: 'page' | 'database'; label: string }>;
  complete: boolean;
}

export function renderManagedConnectionSetupPage(input: ConnectorLandingPageInput): string {
  const { setup, agent } = input;
  const connector = setup.target.targetLabel;
  const connectorCopy = managedConnectorReadCopy(setup.target.provider, connector);
  // The server checks both provider readiness and the setup link's frozen ceiling.
  const accessLane = input.locked?.access === 'read' || input.locked?.access === 'write'
    ? input.locked.access
    : input.writeAvailable === true ? 'write' : 'read';
  const accessSummary = accessLane === 'write'
    ? managedConnectorWriteSummary(setup.target.provider, connector)
    : connectorCopy.accessSummary;
  const failureMessage = input.failureMessage ?? '';
  const notice = input.signInNotice;
  const continueLabel = `Continue to ${connector}`;
  const differentAccountLabel = `Continue with a different ${connector} account`;
  const selection = input.changingSelection;
  const heading = selection
    ? `Change which ${connector} ${selection} ${agent.name} can use`
    : `Connect ${connector} to ${agent.name}`;
  const lead = (selection
    ? `${connector} shows the ${selection} ${agent.name} can use now. Check ${selection} to add them or uncheck ${selection} to remove them.`
    : `${agent.name} can use ${connector} when you ask.`) +
    (input.sharedSignIn
      ? `${selection ? ' Changes there apply' : ' Signing in again applies'} to every Agent using this sign-in.`
      : '');
  return pageShell({
    title: heading,
    surface: 'connector-setup',
    content: `
      <main class="flow-shell setup-shell" aria-labelledby="flow-title">
        ${brandHeader()}
        <section class="flow-content">
          ${agentIdentity(agent, input.avatarUrl, input.workspaceName)}
          <h1 id="flow-title">${escapeHtml(heading)}</h1>
          <p class="setup-lead">${escapeHtml(lead)}</p>
          <section class="setup-card">
            <div class="connector-row">
              ${connectorLogo(setup)}
              <strong>${escapeHtml(connector)}</strong>
            </div>
            <form id="connector-form" method="post" action="/setup/${encodeURIComponent(setup.setupOperationId)}/authorize">
              ${ownerChoiceBlock(agent.name, input.locked, notice?.ownerKind)}
              ${input.reusable ? reuseChoiceBlocks(connector, agent.name, input.reusable) : ''}
              <section class="choice-block" aria-labelledby="access-title" data-sign-in-only>
                <h2 id="access-title">Permissions</h2>
                <input type="hidden" name="access" value="${accessLane}">
                <p>Review the permissions requested on the provider&#39;s sign-in screen. They may include permission to change data.</p>
                <p id="access-help">Agent tools: ${escapeHtml(accessSummary)}${accessLane === 'read' ? ' This does not limit permissions granted during sign-in.' : ''}</p>
                ${input.locked?.access === 'read' && input.writeAvailable
                  ? '<label class="tool-option"><input type="checkbox" name="upgradeToWrite" value="1"><span class="tool-option-copy"><strong>Allow write access</strong><span>Sign in with permission to make changes. Choose individual write tools afterward. Current tools and schedules stay in place.</span></span></label>'
                  : ''}
              </section>
              <p class="security-copy" data-sign-in-only>Sign-in opens in a secure ${escapeHtml(connector)} tab. Chickpea keeps a reference to the connected account and this Agent&rsquo;s access level &mdash; never your password or refresh tokens.</p>
              <p class="flow-notice" id="sign-in-notice" role="status"${notice ? '' : ' hidden'}>${escapeHtml(notice?.message ?? '')}</p>
              <input type="hidden" name="differentAccount" value="1"${notice ? '' : ' disabled'}>
              <p class="flow-alert" id="flow-alert" role="alert"${failureMessage ? '' : ' hidden'}>${escapeHtml(failureMessage)}</p>
            </form>
            <div class="flow-actions">
              ${cancelForm(setup)}
              <button class="primary-button" type="submit" form="connector-form" name="intent" value="authorize" data-label="${escapeHtml(continueLabel)}" data-different-label="${escapeHtml(differentAccountLabel)}" disabled>${escapeHtml(notice ? differentAccountLabel : continueLabel)}</button>
            </div>
          </section>
        </section>
      </main>
      <script nonce="setup">${setupScript()}</script>${input.reusable ? `
      <script nonce="setup">${reuseScript(connector)}</script>` : ''}`,
  });
}

/**
 * For each owner kind with a sign-in to reuse: which account, and for an
 * existing one which pages the Agent can use. The page's script shows the
 * owner kind chosen; hidden choices are disabled so they are never sent.
 */
function reuseChoiceBlocks(
  connector: string,
  agentName: string,
  reusable: Record<'member' | 'team', ReusableSetupSignIn[]>,
): string {
  return (['member', 'team'] as const).map((ownerKind) => {
    const signIns = reusable[ownerKind];
    if (!signIns.length) return '';
    const [only] = signIns.length === 1 ? signIns : [];
    const intro = only?.signedByYou ? `You already connected ${connector} in this workspace.`
      : only?.label ? `${only.label} already connected ${connector} in this workspace.`
      : `${connector} is already connected in this workspace.`;
    const team = ownerKind === 'team';
    const option = (value: string, title: string, detail: string, checked: boolean, useLabel?: string) =>
      `<label class="owner-option">
        <input type="radio" name="reuseSignInId" value="${escapeHtml(value)}"${useLabel ? ` data-use-label="${escapeHtml(useLabel)}"` : ''}${checked ? ' checked' : ''} disabled>
        <span class="owner-radio" aria-hidden="true"></span>
        <span class="owner-option-icon owner-option-icon-${team && value ? 'team' : 'personal'}" aria-hidden="true">${ownerChoiceIcon(team && value ? 'team' : 'member')}</span>
        <span class="owner-option-copy"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(detail)}</span></span>
      </label>`;
    const options = signIns.map((signIn, index) => {
      const owner = signIn.signedByYou ? 'your' : signIn.label ? `${signIn.label.split(/\s+/)[0]}’s` : 'the team’s';
      const shared = `${signIn.pages.length}${signIn.complete ? '' : '+'} ${signIn.pages.length === 1 && signIn.complete ? 'page' : 'pages'} shared`;
      return option(
        signIn.sourceConnectionId,
        `Use ${owner} ${connector} (${shared})`,
        `${team ? 'Team account' : 'Your personal account'}. No new ${connector} sign-in.`,
        index === 0,
        `Use ${owner} ${connector}`,
      );
    }).join('') + option(
      '',
      `Sign in to ${connector} with another account`,
      team
        ? `Opens ${connector} so someone else can sign in and choose pages.`
        : `Opens ${connector} so you can sign in with a different account and choose pages.`,
      false,
    );
    const pages = signIns.map((signIn) => `<section class="choice-block" data-reuse-source="${escapeHtml(signIn.sourceConnectionId)}" hidden>
        <h2>Pages ${escapeHtml(agentName)} can use</h2>
        <p>${escapeHtml(connector)} decides which pages Chickpea can reach. Choose which of them ${escapeHtml(agentName)} uses.</p>
        <div class="owner-options reuse-modes">
          <label class="owner-option owner-option-plain"><input type="radio" name="pageMode" value="all" checked disabled><span class="owner-radio" aria-hidden="true"></span><span class="owner-option-copy"><strong>All pages shared in ${escapeHtml(connector)} (recommended)</strong><span>Includes pages shared in ${escapeHtml(connector)} later.</span></span></label>
          <label class="owner-option owner-option-plain"><input type="radio" name="pageMode" value="only" disabled><span class="owner-radio" aria-hidden="true"></span><span class="owner-option-copy"><strong>Only these pages</strong><span>Pages shared in ${escapeHtml(connector)} later are not added.</span></span></label>
        </div>
        <div class="tool-options page-options">${signIn.pages.map((page) => `<label class="tool-option">
          <input type="checkbox" name="page:${escapeHtml(page.handle)}" checked disabled>
          <span class="tool-option-copy"><strong>${escapeHtml(page.label || 'Untitled')}</strong><span>${page.kind === 'database' ? 'Database' : 'Page'}</span></span>
        </label>`).join('')}</div>
        ${signIn.complete ? '' : '<p>Chickpea lists the first 256 pages.</p>'}
      </section>`).join('');
    return `<div data-reuse-owner="${ownerKind}" hidden>
      <section class="choice-block" aria-labelledby="reuse-${ownerKind}-title">
        <h2 id="reuse-${ownerKind}-title">Which ${escapeHtml(connector)} account?</h2>
        <p>${escapeHtml(intro)}</p>
        <div class="owner-options">${options}</div>
      </section>
      ${pages}
    </div>`;
  }).join('');
}

export function renderCatalogConnectionSetupPage(input: ConnectorLandingPageInput): string {
  const { setup, agent } = input;
  const preset = setup.target.presetId
    ? resolveConnectorCatalogPreset(setup.target.presetId)
    : undefined;
  if (!preset || 'managedToolkit' in preset) return renderManagedConnectionUnavailablePage(setup.origin.kind);
  const connector = preset.name;
  const mcpAuth = 'url' in preset ? preset.auth : undefined;
  const credential = mcpAuth?.kind === 'bearer' || mcpAuth?.kind === 'header'
    ? {
        placeholder: mcpAuth.placeholder,
        optional: mcpPresetKeyOptional(mcpAuth),
      }
    : 'api' in preset && !preset.api.oauth
    ? { placeholder: preset.api.placeholder, optional: false }
    : undefined;
  const hostTemplate = 'api' in preset && preset.api.hostTemplate === true;
  const oauth = mcpAuth?.kind === 'oauth' || 'api' in preset && Boolean(preset.api.oauth);
  const lockedAccess = input.locked?.access === 'reporting' || input.locked?.access === 'editing'
    ? input.locked.access
    : undefined;
  const accessOption = (value: 'reporting' | 'editing') => lockedAccess
    ? `${lockedAccess === value ? ' checked' : ''} disabled`
    : value === 'reporting' ? ' checked' : '';
  const metaAdsAccess = preset.id === 'meta-ads' && mcpAuth?.kind === 'oauth' && mcpAuth.writeScope
    ? `<div class="owner-options" role="radiogroup" aria-labelledby="access-title">
        <label class="owner-option owner-option-plain"><input type="radio" name="access" value="reporting"${accessOption('reporting')}><span class="owner-radio" aria-hidden="true"></span><span class="owner-option-copy"><strong>Reporting</strong><span>View reports and account details.</span></span></label>
        <label class="owner-option owner-option-plain"><input type="radio" name="access" value="editing"${accessOption('editing')}><span class="owner-radio" aria-hidden="true"></span><span class="owner-option-copy"><strong>Reporting and editing</strong><span>Selected tools may create or change ads.</span></span></label>
      </div>${lockedAccess ? `<input type="hidden" name="access" value="${lockedAccess}">` : ''}<p>No tools are selected until you review them after sign-in.</p>`
    : undefined;
  const accessSummary = preset.id === 'bugsnag'
    ? `${preset.notes} No tools are enabled until you save your choices after sign-in.`
    : mcpAuth?.kind === 'oauth'
    ? `${connector} requests native ${/\bwrite\b/i.test(mcpAuth.scope ?? '') ? 'read and write' : 'account'} access. Selected tools can carry out your requests; Agent instructions can require confirmation.`
    : credential?.optional
    ? 'Also works without a key at lower limits.'
    : preset.notes ?? preset.description;
  const failureMessage = input.failureMessage ?? '';
  return pageShell({
    title: `Connect ${connector} to ${agent.name}`,
    surface: 'connector-setup',
    content: `
      <main class="flow-shell setup-shell" aria-labelledby="flow-title">
        ${brandHeader()}
        <section class="flow-content">
          ${agentIdentity(agent, input.avatarUrl, input.workspaceName)}
          <h1 id="flow-title">Connect ${escapeHtml(connector)} to ${escapeHtml(agent.name)}</h1>
          <p class="setup-lead">${escapeHtml(preset.description)} <br>Nothing is attached until you continue.</p>
          <section class="setup-card">
            <div class="connector-row">
              ${connectorLogo(setup)}
              <strong>${escapeHtml(connector)}</strong>
            </div>
            <form id="connector-form" method="post" action="/setup/${encodeURIComponent(setup.setupOperationId)}/authorize">
              ${ownerChoiceBlock(agent.name, input.locked)}
              <section class="choice-block" aria-labelledby="access-title">
                <h2 id="access-title">Access</h2>
                ${metaAdsAccess ?? `<p>${escapeHtml(accessSummary)}</p>`}
              </section>
              ${hostTemplate ? `<section class="choice-block"><label for="workspace-subdomain"><h2>Workspace subdomain</h2></label><input class="text-input" id="workspace-subdomain" name="workspaceSubdomain" autocomplete="organization" placeholder="your-subdomain" required></section>` : ''}
              ${credential ? `<section class="choice-block"><label for="connection-credential"><h2>${escapeHtml(connector)} credential</h2></label><input class="text-input" id="connection-credential" name="credential" type="password" autocomplete="off" placeholder="${escapeHtml(credential.placeholder)}"${credential.optional ? '' : ' required'}>${preset.tokenDocsHint ? `<p>${escapeHtml(preset.tokenDocsHint)}</p>` : ''}</section>` : ''}
              <p class="security-copy">${oauth
                ? 'Sign-in opens on the connector’s secure authorization page. Chickpea stores the resulting account credential outside the Agent profile.'
                : 'Any credential you provide is encrypted and stored outside the Agent profile.'}</p>
              <p class="flow-alert" id="flow-alert" role="alert"${failureMessage ? '' : ' hidden'}>${escapeHtml(failureMessage)}</p>
            </form>
            <div class="flow-actions">
              ${catalogCancel(setup, agent)}
              <button class="primary-button" type="submit" form="connector-form" name="intent" value="authorize" disabled>Continue to ${escapeHtml(connector)}</button>
            </div>
          </section>
        </section>
      </main>
      <script nonce="setup">${catalogSetupScript({ connector })}</script>`,
  });
}

export function renderCatalogConnectionAccessReviewPage(
  input: ConnectorLandingPageInput,
): string {
  const { setup, agent, accessReview } = input;
  if (!accessReview) return renderManagedConnectionUnavailablePage(setup.origin.kind);
  const connector = setup.target.targetLabel;
  const metaAds = setup.target.presetId === 'meta-ads';
  const metaAdsDescriptions: Record<string, string> = {
    ads_create_campaign: 'Create a paused campaign.',
    ads_create_ad_set: 'Create a paused ad set with targeting and budget.',
    ads_create_ad: 'Create a paused ad with a creative.',
    ads_update_entity: 'Update a campaign, ad set, or ad.',
    ads_activate_entity: 'Activate a paused campaign, ad set, or ad and start spending, or publish an approved budget change.',
    ads_create_creative: 'Create a single-image link ad creative.',
    ads_boost_ig_post: 'Boost an existing Instagram post as an ad.',
    ads_create_custom_audience: 'Create a custom audience.',
    ads_update_custom_audience: 'Update a custom audience.',
    ads_update_custom_audience_users: 'Add or remove hashed customer records from an audience.',
    ads_delete_custom_audience: 'Delete a custom audience.',
  };
  const availableCount = accessReview.tools.filter(({ available }) => available).length;
  const editingUpgradeNeeded = accessReview.tools.some(({ requiresEditingAccess }) => requiresEditingAccess);
  const toolChoices = accessReview.tools.map((tool) => {
    const label = tool.title?.trim() || tool.name;
    const description = setup.target.presetId === 'meta-ads'
      ? metaAdsDescriptions[tool.name] ?? tool.description?.trim()
      : tool.description?.trim();
    const effectLabel = tool.effect === 'read'
      ? (metaAds ? 'Reporting access' : 'Read only')
      : tool.effect === 'write' ? (metaAds ? 'May change ads' : 'May change data') : undefined;
    return `<label class="tool-option${tool.available ? '' : ' tool-option-unavailable'}">
      <input type="checkbox" name="tool:${escapeHtml(tool.name)}"${tool.selected ? ' checked' : ''}${tool.available ? '' : ' disabled'}>
      <span class="tool-option-copy"><strong>${escapeHtml(label)}</strong>${effectLabel ? `<span class="tool-effect">${escapeHtml(effectLabel)}</span>` : ''}${description ? `<span>${escapeHtml(description)}</span>` : ''}${tool.available ? '' : `<span>${tool.requiresEditingAccess ? 'Reconnect with Reporting and editing access to select this tool.' : 'Not yet supported with ad account restrictions.'}</span>`}</span>
    </label>`;
  }).join('');
  const failureMessage = input.failureMessage ?? '';
  return pageShell({
    title: `Review ${connector} access`,
    surface: 'connector-access-review',
    content: `
      <main class="flow-shell setup-shell" aria-labelledby="flow-title">
        ${brandHeader()}
        <section class="flow-content">
          ${agentIdentity(agent, input.avatarUrl)}
          <h1 id="flow-title">Choose what ${escapeHtml(agent.name)} can use</h1>
          <p class="setup-lead">${escapeHtml(connector)} is signed in. Select the tools${metaAds ? ' and ad accounts' : ''} this Agent may use.</p>
          <section class="setup-card">
            <div class="connector-row">
              ${connectorLogo(setup)}
              <strong>${escapeHtml(connector)}</strong>
            </div>
            <form id="access-review-form" method="post" action="/setup/${encodeURIComponent(setup.setupOperationId)}/mcp/access">
              ${metaAds ? `<section class="choice-block" aria-labelledby="account-access-title">
                <label for="ad-account-ids"><h2 id="account-access-title">Ad accounts</h2></label>
                <p>Enter Meta ad account IDs, one per line. Every selected tool is limited to these accounts.</p>
                <textarea class="text-input" id="ad-account-ids" name="adAccountIds" rows="4" autocomplete="off" placeholder="act_1234567890">${escapeHtml(accessReview.approvedAccountIds.join('\n'))}</textarea>
              </section>` : ''}
              <section class="choice-block" aria-labelledby="tool-access-title">
                <h2 id="tool-access-title">Tools</h2>
                <p>${metaAds ? 'Selected tools can report on or change Meta ads for the approved accounts. Tools outside Chickpea&rsquo;s reviewed contract remain unavailable.' : 'Investigation tools are suggested first. Editing tools are optional. Selected tools can access every project available to your BugSnag account. Error severity changes are not supported.'}</p>
                ${availableCount > 0 ? '<div class="tool-bulk-actions"><button class="text-button" type="button" data-tool-bulk="all">Select all</button><button class="text-button" type="button" data-tool-bulk="none">Deselect all</button></div>' : ''}
                <div class="tool-options">${toolChoices || '<p>No tools were returned.</p>'}</div>
                ${availableCount === 0 ? `<p class="review-note">${metaAds ? (editingUpgradeNeeded ? 'Reconnect with Reporting and editing access to choose tools that may change ads.' : 'None of the discovered tools can yet be safely limited to an ad account, so access remains off.') : 'Reconnect to refresh the available tools.'}</p>` : ''}
              </section>
              <p class="security-copy">These choices become the maximum access available to ${escapeHtml(agent.name)}. You can change or remove the connection later in Admin.</p>
              <p class="flow-alert" id="flow-alert" role="alert"${failureMessage ? '' : ' hidden'}>${escapeHtml(failureMessage)}</p>
            </form>
            <div class="flow-actions">
              ${catalogCancel(setup, agent)}
              <button class="primary-button" type="submit" form="access-review-form" disabled>Save access</button>
            </div>
          </section>
        </section>
      </main>
      <script nonce="setup">${accessReviewScript()}</script>`,
  });
}

export function renderManagedConnectionDeparturePage(
  input: ConnectorLandingPageInput,
  authorizationUrl: string,
): string {
  const connector = input.setup.target.targetLabel;
  return pageShell({
    title: `Continue to ${connector}`,
    surface: 'connector-departure',
    content: `
      <main class="flow-shell waiting-shell" aria-labelledby="flow-title">
        ${brandHeader()}
        <section class="flow-content centered">
          ${connectionPair(input)}
          <h1 id="flow-title">Continue to ${escapeHtml(connector)}</h1>
          <p class="lead">Open the secure sign-in page to finish connecting ${escapeHtml(connector)} to ${escapeHtml(input.agent.name)}.</p>
          <p class="departure-action"><a class="primary-button" href="${escapeHtml(authorizationUrl)}">Open ${escapeHtml(connector)}</a></p>
        </section>
      </main>`,
  });
}

export function renderManagedConnectionWaitingPage(
  input: ConnectorLandingPageInput,
): string {
  const connector = input.setup.target.targetLabel;
  return pageShell({
    title: `Finishing ${connector} connection`,
    surface: 'connector-waiting',
    content: `
      <main class="flow-shell waiting-shell" aria-labelledby="flow-title">
          ${brandHeader()}
        <section class="flow-content centered">
          ${connectionPair(input)}
          <h1 id="flow-title">Finishing your ${escapeHtml(connector)} connection&hellip;</h1>
          <p class="lead" id="poll-status" role="status" aria-live="polite">Chickpea is checking the connection returned by the provider.</p>
          <p class="small-copy">This may take a moment.</p>
          <form class="waiting-action" method="post" action="/setup/${encodeURIComponent(input.setup.setupOperationId)}/cancel"><button class="text-button" type="submit">Start over</button></form>
        </section>
      </main>
      <script nonce="setup">${pollScript(input.setup.setupOperationId)}</script>`,
  });
}

export function renderManagedConnectionSuccessPage(input: ConnectorLandingPageInput): string {
  const connector = input.setup.target.targetLabel;
  const receipt = input.setup.receipt && 'kind' in input.setup.receipt &&
      input.setup.receipt.kind === 'connector_connected'
    ? input.setup.receipt
    : undefined;
  const ownerKind = receipt?.ownerKind ?? input.setup.target.ownerKind;
  const scope = ownerKind === 'team' ? 'team' : 'personal';
  const back = adminAgentReturnPath(input.setup, input.agent);
  return pageShell({
    title: `${connector} connected`,
    surface: 'connector-success',
    content: `
      <main class="flow-shell success-shell" aria-labelledby="flow-title">
        ${brandHeader()}
        <section class="flow-content centered">
          ${connectionPair(input)}
          <div class="success-copy">
            <div class="success-line"><span class="success-check" aria-hidden="true">&#10003;</span><h1 id="flow-title">${escapeHtml(connector)} is now connected to ${escapeHtml(input.agent.name)}</h1></div>
            <p class="lead success-summary">Your ${scope} connection is ready.${input.continuing ? ` ${escapeHtml(input.agent.name)} is continuing in Slack.` : ''}</p>
            <p class="small-copy">${input.returnTo
              ? `You can close this tab and go back to ${escapeHtml(input.returnTo.app ?? 'your app')}.`
              : 'You can close this tab now.'}</p>
            ${back ? `<p class="departure-action"><a class="primary-button" href="${escapeHtml(back)}">Back to ${escapeHtml(input.agent.name)}</a></p>` : ''}
          </div>
        </section>
      </main>`,
  });
}

/**
 * The way back to the Agent's page from a setup that began in Admin. The
 * address comes from the setup record's own Agent, never from the request.
 * It must be a well-formed Agent ID, and the setup sanitizer must answer with
 * exactly this path: it answers `/admin` for a path it rejects, so any other
 * answer means no link.
 */
export function adminAgentReturnPath(
  setup: Pick<ManagementSetupRecord, 'origin' | 'target'>,
  agent: Pick<CustomAgentConfig, 'id'>,
): string | undefined {
  const agentId = setup.target.agentId;
  if (setup.origin.kind !== 'admin' || !agentId || agentId !== agent.id || !AGENT_ID_PATTERN.test(agentId)) return undefined;
  const path = `/admin/agents/${encodeURIComponent(agentId)}`;
  return safeSetupDestination(path) === path ? path : undefined;
}

/** Where Cancel on an app's one-connection link ends: nothing was connected, and the person goes back to the app. */
export function renderConnectionCancelledPage(input: ConnectorLandingPageInput): string {
  const connector = input.setup.target.targetLabel;
  return pageShell({
    title: `${connector} not connected`,
    surface: 'connector-cancelled',
    content: `
      <main class="flow-shell success-shell" aria-labelledby="flow-title">
        ${brandHeader()}
        <section class="flow-content centered">
          ${connectionPair(input)}
          <h1 id="flow-title">${escapeHtml(connector)} was not connected to ${escapeHtml(input.agent.name)}</h1>
          <p class="small-copy">You can close this tab and go back to ${escapeHtml(input.returnTo?.app ?? 'your app')}.</p>
        </section>
      </main>`,
  });
}

/**
 * Cancel on a catalog page connects nothing. A link an app asked for is
 * cancelled, so the app reads it as cancelled, and ends on a page that sends
 * the person back to the app; a Slack link opens the Agent in Admin, as it
 * always has.
 */
function catalogCancel(setup: ManagementSetupRecord, agent: CustomAgentConfig): string {
  return setup.origin.kind === 'mcp'
    ? cancelForm(setup)
    : `<a class="text-button" href="/admin/agents/${encodeURIComponent(agent.id)}">Cancel</a>`;
}

/** Cancel on a one-connection page. A link an app asked for is cancelled; a Slack link's sign-in starts over. */
function cancelForm(setup: ManagementSetupRecord): string {
  const intent = setup.origin.kind === 'mcp' ? ' name="intent" value="cancel"' : '';
  return `<form method="post" action="/setup/${encodeURIComponent(setup.setupOperationId)}/cancel"><button class="text-button" type="submit"${intent}>Cancel</button></form>`;
}

/** For a link that cannot be used. It says to ask for a new one where the link came from. */
export function renderManagedConnectionUnavailablePage(
  from: ManagementSetupRecord['origin']['kind'],
): string {
  const next = from === 'mcp'
    ? 'Ask the app that gave you this link for a new one.'
    : 'Ask the Agent in Slack for a new connection link.';
  return pageShell({
    title: 'Connection link unavailable',
    surface: 'connector-unavailable',
    content: `
      <main class="flow-shell unavailable-shell" aria-labelledby="flow-title">
        ${brandHeader()}
        <section class="flow-content centered"><h1 id="flow-title">This link is no longer valid</h1><p class="lead">${next}</p></section>
      </main>`,
  });
}

/**
 * Where a managed provider sends the sign-in tab Admin opened. The Admin tab
 * shows the result, so this page closes itself. A browser that keeps it open
 * shows copy that claims nothing: the person may have declined.
 */
export function renderManagedSignInReturnPage(nonce: string): string {
  return pageShell({
    title: 'Return to Admin',
    surface: 'managed-sign-in-return',
    content: `
      <main class="flow-shell waiting-shell" aria-labelledby="flow-title">
        ${brandHeader()}
        <section class="flow-content centered">
          <h1 id="flow-title">You're done here</h1>
          <p class="lead">Go back to your Chickpea Admin tab to see the result.</p>
          <p class="small-copy">You can close this tab.</p>
        </section>
      </main>
      <script nonce="${escapeHtml(nonce)}">window.close();</script>`,
  });
}

/** First page of every setup link. Its script trades the link's fragment for a browser session. */
export function renderSetupClaimPage(input: { setupId: string; reusable: boolean }): string {
  return pageShell({
    title: 'Secure setup',
    surface: 'setup-claim',
    content: `
      <main class="flow-shell waiting-shell" aria-labelledby="flow-title">
        ${brandHeader()}
        <section class="flow-content centered">
          <span class="setup-spinner" id="claim-spinner" aria-hidden="true"></span>
          <h1 id="flow-title">Secure Chickpea setup</h1>
          <p class="lead" id="status" role="status" aria-live="polite">Checking this ${input.reusable ? 'secure' : 'one-use'} setup link…</p>
        </section>
      </main>
      <script nonce="setup">${claimScript(input.setupId)}</script>`,
  });
}

export function renderSetupPanelPage(input: { title: string; surface: string; content: string }): string {
  return pageShell({
    title: input.title,
    surface: input.surface,
    content: `
      <main class="flow-shell panel-shell">
        ${brandHeader()}
        <section class="flow-content setup-panel">${input.content}</section>
      </main>`,
  });
}

/**
 * Leaves a setup form's POST for the provider's sign-in page. Chrome applies
 * the page's form-action policy to a redirect that answers a form POST, so
 * the POST finishes here and a refresh, which form-action does not cover,
 * goes on to the provider.
 */
export function renderSetupDeparturePage(input: { connector: string; authorizationUrl: string }): string {
  const connector = escapeHtml(input.connector);
  return pageShell({
    title: `Continue to ${input.connector}`,
    surface: 'setup-departure',
    refreshUrl: input.authorizationUrl,
    content: `
      <main class="flow-shell panel-shell">
        ${brandHeader()}
        <section class="flow-content setup-panel">
          <h1>Continue to ${connector}</h1>
          <p>Opening the secure sign-in page to finish connecting ${connector}.</p>
          <p><a href="${escapeHtml(input.authorizationUrl)}">Open ${connector}</a></p>
        </section>
      </main>`,
  });
}

function pageShell(input: { title: string; surface: string; content: string; refreshUrl?: string }): string {
  const refresh = input.refreshUrl
    ? `<meta http-equiv="refresh" content="0;url=${escapeHtml(input.refreshUrl)}">`
    : '';
  return `<!doctype html><html lang="en" data-connector-surface="${escapeHtml(input.surface)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">${refresh}<title>Chickpea · ${escapeHtml(input.title)}</title>${CHICKPEA_FAVICON_HTML}<style>${PAGE_CSS}</style></head><body>${input.content}</body></html>`;
}

function brandHeader(): string {
  return `<header class="brand-header">${CHICKPEA_WORDMARK_HTML}</header>`;
}

function agentIdentity(agent: CustomAgentConfig, avatarUrl?: string, workspaceName?: string): string {
  const label = workspaceName ? `${agent.name} in ${workspaceName}` : agent.name;
  return `<div class="agent-identity">${agentAvatar(agent, avatarUrl)}<strong>${escapeHtml(label)}</strong></div>`;
}

function agentAvatar(agent: CustomAgentConfig, avatarUrl?: string): string {
  if (avatarUrl) {
    return `<span class="agent-avatar"><img src="${escapeHtml(avatarUrl)}" alt="" width="64" height="64"></span>`;
  }
  return `<span class="agent-avatar agent-avatar-fallback" aria-hidden="true">${escapeHtml(monogram(agent.name))}</span>`;
}

function connectionPair(input: ConnectorLandingPageInput): string {
  return `<div class="connection-pair" aria-hidden="true">${agentAvatar(input.agent, input.avatarUrl)}<span class="connection-link"><i></i></span>${connectorLogo(input.setup, 'pair-logo')}</div>`;
}

function connectorLogo(setup: ManagementSetupRecord, extraClass = ''): string {
  const presetId = setup.target.presetId ?? setup.target.provider;
  const preset = resolveConnectorCatalogPreset(presetId) ??
    resolveConnectorCatalogPreset(setup.target.targetLabel);
  const logoId = presetId.replace(/-managed$/, '');
  const logo = CONNECTOR_LOGOS[logoId as keyof typeof CONNECTOR_LOGOS] ??
    CONNECTOR_LOGOS[setup.target.provider as keyof typeof CONNECTOR_LOGOS];
  const className = `connector-logo ${extraClass}`.trim();
  const style = ` style="--connector-accent:${preset?.accent ?? '#FF7A59'}"`;
  if (!logo) {
    return `<span class="${className} connector-logo-fallback"${style} aria-hidden="true">${escapeHtml(monogram(setup.target.targetLabel))}</span>`;
  }
  if (logo.raster) {
    return `<span class="${className} connector-logo-raster"${style} aria-hidden="true">${logo.svg}</span>`;
  }
  if (logo.full) {
    return `<span class="${className}"${style} aria-hidden="true">${logo.svg}</span>`;
  }
  return `<span class="${className}"${style} aria-hidden="true"><svg viewBox="0 0 24 24" fill="currentColor">${logo.svg}</svg></span>`;
}

function ownerChoiceBlock(
  agentName: string,
  locked?: ConnectorLandingPageInput['locked'],
  selected?: 'member' | 'team',
): string {
  // A disabled control is not submitted, so a locked choice also travels as a hidden field.
  const lock = (ownerKind: 'member' | 'team') =>
    locked
      ? `${locked.ownerKind === ownerKind ? ' checked' : ''} disabled`
      : selected === ownerKind ? ' checked' : '';
  return `<section class="choice-block owner-choice-block" aria-labelledby="owner-title">
    <h2 id="owner-title">Who uses this connection?</h2>
    ${locked ? '' : '<p class="choice-instruction">Pick one to continue.</p>'}
    <div class="owner-options" role="radiogroup" aria-labelledby="owner-title">
      <label class="owner-option">
        <input type="radio" name="ownerKind" value="member" aria-describedby="owner-personal-description"${lock('member')}>
        <span class="owner-radio" aria-hidden="true"></span>
        <span class="owner-option-icon owner-option-icon-personal" aria-hidden="true">${ownerChoiceIcon('member')}</span>
        <span class="owner-option-copy"><strong>Personal</strong><span id="owner-personal-description">Each person signs in with their own account. ${escapeHtml(agentName)} uses yours only for your requests.</span></span>
      </label>
      <label class="owner-option">
        <input type="radio" name="ownerKind" value="team" aria-describedby="owner-team-description"${lock('team')}>
        <span class="owner-radio" aria-hidden="true"></span>
        <span class="owner-option-icon owner-option-icon-team" aria-hidden="true">${ownerChoiceIcon('team')}</span>
        <span class="owner-option-copy"><strong>Team</strong><span id="owner-team-description">One shared account for everyone who can use ${escapeHtml(agentName)}.</span></span>
      </label>
    </div>
    ${locked ? `<input type="hidden" name="ownerKind" value="${locked.ownerKind}">` : ''}
  </section>`;
}

function ownerChoiceIcon(ownerKind: 'member' | 'team'): string {
  const path = ownerKind === 'team'
    ? 'M6 7a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm4.75-1a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM.75 14.25A5.25 5.25 0 0 1 6 9a5.25 5.25 0 0 1 5.25 5.25.75.75 0 0 1-.75.75h-9a.75.75 0 0 1-.75-.75Zm10.4-6.52a4.76 4.76 0 0 1 4.1 4.72.75.75 0 0 1-.75.75h-1.82a6.75 6.75 0 0 0-1.53-5.47Z'
    : 'M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM2.75 14A5.25 5.25 0 0 1 8 8.75 5.25 5.25 0 0 1 13.25 14a.75.75 0 0 1-.75.75h-9A.75.75 0 0 1 2.75 14Z';
  return `<svg viewBox="0 0 16 16" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="${path}"/></svg>`;
}

function setupScript(): string {
  return `(function(){var form=document.getElementById("connector-form"),owners=form&&form.querySelectorAll('input[name="ownerKind"]'),alert=document.getElementById("flow-alert"),notice=document.getElementById("sign-in-notice"),different=form&&form.querySelector('input[name="differentAccount"]'),button=document.querySelector('button[form="connector-form"][value="authorize"]');if(!form||!owners||!alert||!notice||!different||!button)return;function selectedOwner(){return form.querySelector('input[name="ownerKind"]:checked')}function update(){button.disabled=!selectedOwner()}function clearNotice(){if(notice.hidden)return;notice.hidden=true;different.disabled=true;button.textContent=button.getAttribute("data-label")}owners.forEach(function(control){control.addEventListener("change",function(){clearNotice();update()})});form.addEventListener("submit",async function(event){event.preventDefault();if(!selectedOwner()){alert.textContent="Choose Personal or Team to continue.";alert.hidden=false;update();return}var label=button.textContent;button.disabled=true;button.textContent=button.getAttribute("data-busy-label")||"Opening secure sign-in…";alert.hidden=true;try{var response=await fetch(form.action,{method:"POST",headers:{accept:"application/json","content-type":"application/x-www-form-urlencoded;charset=UTF-8","x-requested-with":"chickpea-setup"},body:new URLSearchParams(new FormData(form)),credentials:"same-origin"});var body=await response.json().catch(function(){return {}});if(response.status===409&&body.error==="managed_sign_in_other_kind"){notice.textContent=String(body.message||"");notice.hidden=false;different.disabled=false;button.textContent=button.getAttribute("data-different-label");update();return}if(!response.ok)throw new Error(String(body.message||"Chickpea could not start the secure sign-in. Try again."));if(body.completed){location.replace(location.pathname);return}var target=new URL(String(body.authorizationUrl||""));if(target.protocol!=="https:")throw new Error("Chickpea received an invalid secure sign-in URL.");location.assign(target.href)}catch(error){alert.textContent=error instanceof Error?error.message:"Chickpea could not start the secure sign-in. Try again.";alert.hidden=false;button.textContent=label;update()}});update()})();`;
}

/**
 * Shows the reuse choice for the chosen owner, and limits the Agent to the
 * rest when a page is unchecked under "All pages". Radios of one name form one
 * group across the form, so a block takes its defaults again when shown. As in
 * Admin, "Only these pages" with no page checked cannot be submitted.
 */
function reuseScript(connector: string): string {
  return `(function(){var form=document.getElementById("connector-form"),button=document.querySelector('button[form="connector-form"][value="authorize"]'),notice=document.getElementById("sign-in-notice"),connector=${jsonForScript(connector)};if(!form||!button)return;var defaultLabel=button.getAttribute("data-label");function owner(){var checked=form.querySelector('input[name="ownerKind"]:checked');return checked?checked.value:""}function show(element,on){element.hidden=!on;element.querySelectorAll("input").forEach(function(input){input.disabled=!on})}function gate(){var pages=form.querySelector("[data-reuse-source]:not([hidden])"),only=pages&&pages.querySelector('input[name="pageMode"]:checked'),incomplete=!!only&&only.value==="only"&&!pages.querySelector('input[type="checkbox"]:checked');button.disabled=!owner()||incomplete}function update(){var kind=owner(),chosen=null;form.querySelectorAll("[data-reuse-owner]").forEach(function(block){var on=block.getAttribute("data-reuse-owner")===kind,radios=block.querySelectorAll('input[name="reuseSignInId"]');if(on&&block.hidden&&radios.length&&!block.querySelector('input[name="reuseSignInId"]:checked'))radios[0].checked=true;block.hidden=!on;radios.forEach(function(input){input.disabled=!on;if(on&&input.checked&&input.value)chosen=input})});form.querySelectorAll("[data-reuse-source]").forEach(function(pages){var on=!!chosen&&pages.getAttribute("data-reuse-source")===chosen.value&&pages.parentNode.getAttribute("data-reuse-owner")===kind;if(on&&pages.hidden){pages.querySelectorAll('input[name="pageMode"]').forEach(function(input){input.checked=input.value==="all"});pages.querySelectorAll('input[type="checkbox"]').forEach(function(box){box.checked=true})}show(pages,on)});form.querySelectorAll("[data-sign-in-only]").forEach(function(element){element.hidden=!!chosen});button.setAttribute("data-label",chosen?chosen.getAttribute("data-use-label"):defaultLabel);if(chosen){button.setAttribute("data-busy-label","Adding "+connector+"…");button.textContent=chosen.getAttribute("data-use-label");if(notice)notice.hidden=true}else{button.removeAttribute("data-busy-label");if(!notice||notice.hidden)button.textContent=defaultLabel}gate()}form.querySelectorAll('input[name="ownerKind"],input[name="reuseSignInId"]').forEach(function(input){input.addEventListener("change",update)});form.querySelectorAll("[data-reuse-source]").forEach(function(pages){var modes=pages.querySelectorAll('input[name="pageMode"]'),boxes=pages.querySelectorAll('input[type="checkbox"]');function mode(){var checked=pages.querySelector('input[name="pageMode"]:checked');return checked?checked.value:"all"}modes.forEach(function(input){input.addEventListener("change",function(){boxes.forEach(function(box){box.checked=true});gate()})});boxes.forEach(function(box){box.addEventListener("change",function(){if(mode()==="all"){modes.forEach(function(input){input.checked=input.value==="only"});boxes.forEach(function(other){other.checked=other!==box})}gate()})})});update()})();`;
}

function catalogSetupScript(input: { connector: string }): string {
  return `(function(){var form=document.getElementById("connector-form"),owners=form&&form.querySelectorAll('input[name="ownerKind"]'),button=document.querySelector('button[form="connector-form"][value="authorize"]'),alert=document.getElementById("flow-alert"),connector=${jsonForScript(input.connector)};if(!form||!owners||!button||!alert)return;function selectedOwner(){return form.querySelector('input[name="ownerKind"]:checked')}function update(){button.disabled=!selectedOwner()}owners.forEach(function(control){control.addEventListener("change",update)});form.addEventListener("submit",async function(event){event.preventDefault();if(!selectedOwner()){alert.textContent="Choose Personal or Team to continue.";alert.hidden=false;update();return}var label=button.textContent;button.disabled=true;button.textContent="Preparing "+connector+"…";alert.hidden=true;try{var response=await fetch(form.action,{method:"POST",headers:{accept:"application/json","content-type":"application/x-www-form-urlencoded;charset=UTF-8","x-requested-with":"chickpea-setup"},body:new URLSearchParams(new FormData(form)),credentials:"same-origin"});var body=await response.json().catch(function(){return {}});if(!response.ok)throw new Error(String(body.message||"Chickpea could not prepare this connection. Try again."));if(body.authorizationUrl){var target=new URL(String(body.authorizationUrl));if(target.protocol!=="https:")throw new Error("Chickpea received an invalid secure sign-in URL.");location.assign(target.href);return}location.replace(location.pathname)}catch(error){alert.textContent=error instanceof Error?error.message:"Chickpea could not prepare this connection. Try again.";alert.hidden=false;button.textContent=label;update()}});update()})();`;
}

function claimScript(setupId: string): string {
  const exchangePath = `/setup/${encodeURIComponent(setupId)}/exchange`;
  const storageKey = `chickpea.management-setup.${setupId}`;
  const signInPath = `/auth/slack/sign-in?destination=${encodeURIComponent(`/setup/${setupId}`)}`;
  return `(function(){"use strict";
      var token="";
      function unavailable(){document.getElementById("claim-spinner").hidden=true;document.getElementById("status").textContent="This setup link is unavailable. Ask the person who created it for a new link.";}
      try{var f=new URLSearchParams(location.hash.slice(1));token=f.get("setup")||"";
      if(/^[A-Za-z0-9_-]{43}$/.test(token))sessionStorage.setItem(${jsonForScript(storageKey)},token);
      if(location.hash)history.replaceState(null,"",location.pathname+location.search);
      if(!token)token=sessionStorage.getItem(${jsonForScript(storageKey)})||"";}catch(_){}
      if(!/^[A-Za-z0-9_-]{43}$/.test(token)){unavailable();return;}
      fetch(${jsonForScript(exchangePath)},{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({capability:token})})
      .then(function(r){if(r.status===401){location.replace(${jsonForScript(signInPath)});return null;}token="";if(!r.ok)throw new Error();return r.json();})
      .then(function(result){if(!result)return;try{sessionStorage.removeItem(${jsonForScript(storageKey)});}catch(_){}location.replace(location.pathname);})
      .catch(function(){token="";unavailable();});
    })();`;
}

function accessReviewScript(): string {
  return `(function(){var form=document.getElementById("access-review-form"),button=document.querySelector('button[form="access-review-form"]'),accounts=document.getElementById("ad-account-ids"),tools=form&&form.querySelectorAll('input[type="checkbox"]:not(:disabled)');if(!form||!button||!tools)return;function update(){var selected=false;tools.forEach(function(tool){if(tool.checked)selected=true});button.disabled=!selected||!!(accounts&&!accounts.value.trim())}tools.forEach(function(tool){tool.addEventListener("change",update)});form.querySelectorAll("[data-tool-bulk]").forEach(function(control){control.addEventListener("click",function(){var on=control.getAttribute("data-tool-bulk")==="all";tools.forEach(function(tool){tool.checked=on});update()})});if(accounts)accounts.addEventListener("input",update);form.addEventListener("submit",function(){button.disabled=true;button.textContent="Saving access…"});update()})();`;
}

function pollScript(setupId: string): string {
  const pollUrl = `/setup/${encodeURIComponent(setupId)}/managed/poll`;
  return `(function(){var attempts=0,checkFailures=0,status=document.getElementById("poll-status");function delay(){return attempts<20?1500:attempts<38?5000:15000}function retry(){checkFailures+=1;if(checkFailures>=12){status.textContent="Chickpea could not check the connection. Reload this page to try again.";return}status.textContent="Chickpea could not check the connection yet. It will try again.";setTimeout(poll,delay())}async function poll(){attempts+=1;try{var response=await fetch(${JSON.stringify(pollUrl)},{method:"POST",headers:{"content-type":"application/json"},body:"{}",credentials:"same-origin"});var body=await response.json().catch(function(){return {}});if(response.ok&&body.status==="connected"){location.replace(location.pathname);return}if(response.status===401){location.replace("/auth/slack/sign-in?destination="+encodeURIComponent(location.pathname));return}if(response.status===403||response.status===409){status.textContent=String(body.message||"This connection can no longer finish from this tab.");return}if(response.status===202){checkFailures=0;if(body.message)status.textContent=String(body.message);setTimeout(poll,delay());return}retry()}catch(_error){retry()}}setTimeout(poll,800)})();`;
}

function jsonForScript(value: string): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function monogram(value: string): string {
  const parts = value.match(/[A-Za-z0-9]+/g) ?? [];
  if (parts.length > 1) return `${parts[0]![0]}${parts[1]![0]}`.toUpperCase();
  return (parts[0] ?? '?').slice(0, 2).toUpperCase();
}

const PAGE_CSS = `${fontFaceCss(CONNECTOR_PAGE_FONTS)}
:root {
  ${CHICKPEA_WORDMARK_CSS}
  --canvas: #f4ebd8;
  --card: #fffdf6;
  --ink: #3b3220;
  --muted: #6b5c42;
  --gold: #dda033;
  --gold-press: #b27e1f;
  --green: #6fa25b;
  --green-deep: #4f8a3f;
  --line: rgba(59, 50, 32, .16);
  --danger: #a83f34;
}
* { box-sizing: border-box; }
html { color-scheme: light; }
body {
  margin: 0;
  min-height: 100dvh;
  background: var(--canvas);
  color: var(--ink);
  font-family: "Quicksand", ui-rounded, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
.flow-shell { min-height: 100dvh; padding: clamp(24px, 6vw, 48px); }
.brand-header { color: var(--ink); height: 42px; }
.brand-wordmark {
  aspect-ratio: 2106 / 518;
  background-color: currentColor;
  display: block;
  height: 25px;
  -webkit-mask: var(--chickpea-wordmark-image) center / contain no-repeat;
  mask: var(--chickpea-wordmark-image) center / contain no-repeat;
}
.flow-content { margin: 0 auto; width: min(720px, 100%); }
.agent-identity {
  align-items: center;
  display: flex;
  gap: 18px;
  justify-content: center;
  margin-bottom: 30px;
}
.agent-identity strong {
  font-family: "Baloo 2", ui-rounded, system-ui, sans-serif;
  font-size: 1.9rem;
}
.agent-avatar {
  align-items: center;
  background: #6e261c;
  border: 1px solid rgba(59, 50, 32, .14);
  border-radius: 18px;
  box-shadow: 0 5px 14px rgba(59, 50, 32, .13);
  display: inline-flex;
  flex: 0 0 auto;
  height: 64px;
  justify-content: center;
  overflow: hidden;
  width: 64px;
}
.agent-avatar img { height: 100%; object-fit: cover; width: 100%; }
.agent-avatar-fallback { color: #fff7d3; font-weight: 850; }
.flow-content > h1,
.success-line h1 {
  font-family: "Baloo 2", ui-rounded, system-ui, sans-serif;
  letter-spacing: -.035em;
  line-height: 1.08;
}
.setup-shell .flow-content > h1 {
  font-size: clamp(2.65rem, 5vw, 3.2rem);
  margin: 0;
  text-align: center;
}
.setup-lead {
  color: var(--muted);
  font-size: 1.15rem;
  line-height: 1.55;
  margin: 16px auto 30px;
  text-align: center;
}
.setup-card {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 22px;
  box-shadow: 0 12px 34px rgba(59, 50, 32, .09);
  overflow: hidden;
}
.connector-row {
  align-items: center;
  border-bottom: 1px dashed var(--line);
  display: flex;
  gap: 18px;
  min-height: 96px;
  padding: 18px 24px;
}
.connector-row strong { font-size: 1.28rem; }
.connector-row .connector-logo {
  background: transparent;
  border: 0;
  border-radius: 0;
  height: 48px;
  padding: 7px;
  width: 48px;
}
.connector-row .connector-logo-raster { border-radius: 11px; padding: 0; }
.connector-logo {
  align-items: center;
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 13px;
  color: var(--connector-accent, #FF7A59);
  display: inline-flex;
  flex: 0 0 auto;
  height: 60px;
  justify-content: center;
  padding: 12px;
  width: 60px;
}
.connector-logo svg { display: block; height: 100%; width: 100%; }
.connector-logo > svg { fill: currentColor; }
.connector-logo svg[width] { height: 100%; width: 100%; }
.connector-logo-raster { overflow: hidden; padding: 0; }
.connector-logo-raster img { display: block; height: 100%; object-fit: cover; width: 100%; }
.connector-logo-fallback { background: var(--connector-accent, #FF7A59); color: #fff; font-weight: 850; }
.choice-block {
  border-bottom: 0;
  margin: 0;
  padding: 24px;
  position: relative;
}
.choice-block:not(.owner-choice-block)::after {
  border-bottom: 1px dashed var(--line);
  bottom: 0;
  content: "";
  left: 24px;
  position: absolute;
  right: 24px;
}
.choice-block h2 {
  font-family: "Baloo 2", ui-rounded, system-ui, sans-serif;
  font-size: 1.08rem;
  margin: 0 0 10px;
}
.choice-block p,
.security-copy {
  color: var(--muted);
  font-size: .94rem;
  line-height: 1.55;
  margin: 11px 0 0;
}
.owner-choice-block {
  background: #f8f1df;
  border-radius: 16px;
  margin: 16px 18px 12px;
  padding: 18px 16px;
}
.owner-choice-block h2 { margin-bottom: 2px; }
.owner-choice-block .choice-instruction { margin: 0 0 14px; }
.owner-options {
  display: grid;
  gap: 10px;
}
.owner-option {
  align-items: center;
  background: var(--card);
  border: 1px solid rgba(59, 50, 32, .18);
  border-radius: 14px;
  box-shadow: 0 2px 0 rgba(59, 50, 32, .06);
  cursor: pointer;
  display: grid;
  gap: 12px;
  grid-template-columns: 18px 32px minmax(0, 1fr);
  min-height: 88px;
  padding: 12px 15px;
  position: relative;
}
.owner-option:hover { border-color: rgba(178, 126, 31, .45); }
.owner-option:has(input:disabled) { cursor: default; }
.owner-option:has(input:disabled:not(:checked)) { opacity: .55; }
.owner-option:has(input:disabled:not(:checked)):hover { border-color: rgba(59, 50, 32, .18); }
.owner-option:has(input:checked) {
  border-color: var(--gold-press);
  box-shadow: 0 0 0 1px var(--gold-press), 0 2px 0 rgba(59, 50, 32, .06);
}
.owner-option input {
  height: 18px;
  inset: 0;
  margin: 0;
  opacity: 0;
  position: absolute;
  width: 18px;
}
.owner-radio {
  background: var(--card);
  border: 1.5px solid rgba(59, 50, 32, .34);
  border-radius: 50%;
  height: 18px;
  position: relative;
  width: 18px;
}
.owner-option input:checked + .owner-radio { border-color: var(--gold-press); }
.owner-option input:checked + .owner-radio::after {
  background: var(--gold-press);
  border-radius: 50%;
  content: "";
  inset: 3px;
  position: absolute;
}
.owner-option input:focus-visible + .owner-radio { outline: 3px solid rgba(176, 84, 21, .42); outline-offset: 3px; }
.owner-option.owner-option-plain { grid-template-columns: 18px minmax(0, 1fr); min-height: 72px; }
.owner-option-icon {
  align-items: center;
  border-radius: 50%;
  display: inline-flex;
  height: 32px;
  justify-content: center;
  width: 32px;
}
.owner-option-icon svg { height: 16px; width: 16px; }
.owner-option-icon-personal { background: rgba(221, 160, 51, .18); color: var(--gold-press); }
.owner-option-icon-team { background: rgba(111, 162, 91, .18); color: var(--green-deep); }
.owner-option-copy { display: grid; gap: 2px; max-width: 520px; min-width: 0; }
.owner-option-copy strong { font-size: .94rem; }
.owner-option-copy span {
  color: var(--muted);
  font-size: .88rem;
  line-height: 1.4;
  text-wrap: pretty;
}
.security-copy { margin: 0; padding: 22px 24px 0; }
.tool-bulk-actions { display: flex; flex-wrap: wrap; gap: 4px; margin: 8px 0 -8px -12px; }
.tool-bulk-actions button { font: inherit; font-weight: 850; }
.tool-options { display: grid; gap: 10px; margin-top: 16px; }
.tool-option {
  align-items: start;
  background: var(--card);
  border: 1px solid rgba(59, 50, 32, .18);
  border-radius: 12px;
  cursor: pointer;
  display: grid;
  gap: 12px;
  grid-template-columns: 18px minmax(0, 1fr);
  padding: 13px 14px;
}
.tool-option:has(input:checked) { border-color: var(--gold-press); box-shadow: 0 0 0 1px var(--gold-press); }
.tool-option input { height: 18px; margin: 2px 0 0; width: 18px; }
.tool-option-copy { display: grid; gap: 3px; min-width: 0; }
.tool-option-copy strong { overflow-wrap: anywhere; }
.tool-option-copy span { color: var(--muted); font-size: .88rem; line-height: 1.4; }
.tool-option-copy .tool-effect { color: var(--green-deep); font-weight: 800; }
.tool-option-unavailable { cursor: not-allowed; opacity: .66; }
.reuse-modes { grid-template-columns: repeat(2, minmax(0, 1fr)); margin-top: 14px; }
.page-options { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.page-options .tool-option-copy { align-items: baseline; display: flex; justify-content: space-between; }
.page-options .tool-option-copy span { font-size: .78rem; font-weight: 700; }
.review-note { color: var(--danger) !important; font-weight: 700; }
.text-input,
.setup-panel input:not([type="hidden"]) {
  background: var(--card);
  border: 1px solid rgba(59, 50, 32, .25);
  border-radius: 12px;
  color: var(--ink);
  display: block;
  font: inherit;
  line-height: 1.5;
  max-width: 530px;
  min-height: 48px;
  padding: 11px 14px;
  width: 100%;
}
.text-input { margin-top: 10px; }
textarea.text-input { max-width: none; resize: vertical; }
.text-input::placeholder { color: rgba(107, 92, 66, .72); }
.text-input:focus-visible,
.setup-panel input:focus-visible { outline: 3px solid rgba(176, 84, 21, .42); outline-offset: 2px; }
.flow-alert {
  background: #fff0ea;
  border: 1px solid rgba(168, 63, 52, .22);
  border-radius: 12px;
  color: var(--danger);
  font-weight: 700;
  line-height: 1.45;
  padding: 12px 14px;
}
.flow-notice {
  background: #fff4df;
  border: 1px solid rgba(178, 126, 31, .26);
  border-radius: 12px;
  color: var(--ink);
  font-weight: 700;
  line-height: 1.45;
  margin: 18px 24px 0;
  padding: 12px 14px;
}
.flow-actions { align-items: center; display: flex; gap: 16px; justify-content: flex-end; padding: 24px; }
.flow-actions form { margin: 0; }
.flow-actions button { font: inherit; font-weight: 850; }
.primary-button,
.setup-panel button {
  align-items: center;
  background: var(--gold);
  border: 0;
  border-radius: 14px;
  box-shadow: 0 4px 0 var(--gold-press);
  color: var(--ink);
  cursor: pointer;
  display: inline-flex;
  font-weight: 850;
  justify-content: center;
  min-height: 52px;
  padding: 0 22px;
  text-decoration: none;
}
.primary-button:disabled { box-shadow: 0 2px 0 rgba(59, 50, 32, .18); cursor: not-allowed; opacity: .5; }
.primary-button:active,
.setup-panel button:active { box-shadow: none; transform: translateY(3px); }
.text-button {
  background: transparent;
  border: 0;
  color: var(--muted);
  cursor: pointer;
  min-height: 48px;
  padding: 0 12px;
  text-decoration: underline;
  text-underline-offset: 4px;
}
.primary-button:focus-visible,
.setup-panel button:focus-visible,
.text-button:focus-visible { outline: 3px solid rgba(176, 84, 21, .42); outline-offset: 4px; }
.centered { text-align: center; }
.waiting-shell .flow-content,
.unavailable-shell .flow-content { margin-top: clamp(190px, 26vh, 280px); width: min(760px, 100%); }
.success-shell .flow-content { margin-top: clamp(190px, 26vh, 280px); width: min(980px, 100%); }
.connection-pair { align-items: center; display: flex; justify-content: center; margin: 0 auto 54px; }
.connection-pair .agent-avatar,
.connection-pair .pair-logo { border-radius: 18px; height: 74px; width: 74px; }
.connection-link { align-items: center; display: flex; height: 26px; position: relative; width: 82px; }
.connection-link::before {
  background: var(--green);
  content: "";
  height: 2px;
  left: 0;
  position: absolute;
  right: 0;
}
.connection-link i {
  background: var(--canvas);
  border: 2px solid var(--green);
  border-radius: 50%;
  height: 10px;
  left: 50%;
  position: absolute;
  transform: translateX(-50%);
  width: 10px;
  z-index: 1;
}
.success-copy { display: inline-block; max-width: 100%; text-align: left; }
.success-line { align-items: center; display: flex; gap: 22px; justify-content: flex-start; max-width: 100%; }
.success-line h1 { font-size: clamp(2.1rem, 3vw, 2.5rem); margin: 0; white-space: nowrap; }
.success-check {
  align-items: center;
  background: var(--green-deep);
  border-radius: 50%;
  color: #fff;
  display: inline-flex;
  flex: 0 0 auto;
  font-size: 1.25rem;
  font-weight: 900;
  height: 46px;
  justify-content: center;
  width: 46px;
}
.lead { color: var(--muted); font-size: 1.35rem; font-weight: 700; line-height: 1.55; margin: 22px auto 0; }
.small-copy { color: var(--muted); font-size: 1.18rem; margin: 11px auto 0; }
.departure-action { margin-top: 30px; }
.waiting-action { margin-top: 24px; }
.waiting-action button { font: inherit; font-weight: 850; }
.success-shell .lead,
.success-shell .small-copy,
.success-shell .departure-action { margin-left: 68px; text-align: left; }
.success-shell .success-summary { font-weight: 400; }
.waiting-shell .flow-content > h1,
.unavailable-shell .flow-content > h1 { font-size: clamp(2rem, 5vw, 3rem); margin-bottom: 0; }
.setup-spinner {
  animation: setup-spin .9s linear infinite;
  border: 4px solid rgba(221, 160, 51, .26);
  border-radius: 50%;
  border-top-color: var(--gold);
  display: block;
  height: 44px;
  margin: 0 auto 30px;
  width: 44px;
}
.setup-spinner[hidden] { display: none; }
@keyframes setup-spin { to { transform: rotate(360deg); } }
.panel-shell .flow-content { margin-top: clamp(48px, 12vh, 120px); width: min(680px, 100%); }
.setup-panel {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 22px;
  box-shadow: 0 12px 34px rgba(59, 50, 32, .09);
  padding: clamp(24px, 5vw, 36px);
}
.setup-panel h1 { font-size: clamp(1.9rem, 4vw, 2.4rem); margin: 0 0 12px; }
.setup-panel p { color: var(--muted); line-height: 1.55; margin: 12px 0 0; }
.setup-panel a { color: var(--ink); font-weight: 800; text-underline-offset: 4px; }
.setup-panel dl { display: grid; gap: 12px; margin: 24px 0 0; }
.setup-panel dl div { display: grid; gap: 12px; grid-template-columns: 150px minmax(0, 1fr); }
.setup-panel dt { color: var(--muted); }
.setup-panel dd { font-weight: 700; margin: 0; overflow-wrap: anywhere; }
.setup-panel form { display: grid; gap: 16px; margin-top: 28px; }
.setup-panel label { display: grid; font-weight: 800; gap: 8px; }
.setup-panel button { font: inherit; font-weight: 850; justify-self: start; }
.setup-panel .eyebrow {
  color: var(--green-deep);
  font-size: .8rem;
  font-weight: 800;
  letter-spacing: .08em;
  margin: 0 0 10px;
  text-transform: uppercase;
}
.setup-panel .warning,
.setup-panel .error { border-radius: 12px; font-weight: 700; padding: 12px 14px; }
.setup-panel .warning { background: #fff4df; border: 1px solid rgba(178, 126, 31, .26); color: var(--ink); }
.setup-panel .error { background: #fff0ea; border: 1px solid rgba(168, 63, 52, .22); color: var(--danger); }
@media (max-width: 760px) {
  .success-copy { display: block; }
  .success-line { align-items: flex-start; }
  .success-line h1 { white-space: normal; }
}
@media (max-width: 620px) {
  .flow-shell { padding: 20px; }
  .brand-wordmark { height: 22px; }
  .flow-content { margin-top: 24px; }
  .agent-identity { margin-bottom: 22px; }
  .agent-identity strong { font-size: 1.4rem; }
  .agent-avatar { border-radius: 15px; height: 54px; width: 54px; }
  .setup-shell .flow-content > h1 { font-size: 2.2rem; }
  .setup-lead br { display: none; }
  .setup-card { border-radius: 18px; }
  .connector-row { min-height: 88px; padding-inline: 18px; }
  .choice-block,
  .security-copy { padding-inline: 18px; }
  .flow-notice { margin-inline: 18px; }
  .owner-option { align-items: start; grid-template-columns: 18px 32px minmax(0, 1fr); }
  .reuse-modes,
  .page-options { grid-template-columns: minmax(0, 1fr); }
  .flow-actions { align-items: stretch; flex-direction: column-reverse; }
  .flow-actions form,
  .flow-actions button { width: 100%; }
  .waiting-shell .flow-content,
  .success-shell .flow-content,
  .unavailable-shell .flow-content { margin-top: 80px; }
  .panel-shell .flow-content { margin-top: 32px; }
  .setup-panel dl div { gap: 2px; grid-template-columns: minmax(0, 1fr); }
  .connection-pair .agent-avatar,
  .connection-pair .pair-logo { height: 62px; width: 62px; }
  .connection-link { width: 52px; }
  .success-line h1 { font-size: 1.8rem; }
  .success-check { height: 40px; width: 40px; }
  .success-shell .lead,
  .success-shell .small-copy,
  .success-shell .departure-action { margin-left: 62px; text-align: left; }
}
@media (prefers-reduced-motion: reduce) {
  .setup-spinner { animation: none; }
}
@media (forced-colors: active) {
  .brand-wordmark { background-color: CanvasText; forced-color-adjust: none; }
}
`;
