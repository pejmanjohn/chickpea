import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import type { WebClient } from '@slack/web-api';

import { ADMIN_UI_SLACK_RENDER_SCRIPT_PATH } from '../../src/admin/ui-assets.ts';
import { formatSlackChangeSetProposal } from '../../src/management/slack-presentation.ts';
import { SlackAgentViewPresentation } from '../../src/slack/agent-view-presentation.ts';
import {
  appendSlackReplyFooter,
  renderSlackFileBlocks,
  renderSlackMessage,
  type SlackReplyFooter,
} from '../../src/slack/message-format.ts';
import { localSlackPresentationStatePort } from '../../src/slack/presentation-state-port.ts';
import { SlackRunPresentationStoreLogic } from '../../src/slack/run-presentations.ts';
import { appendSlackTableToRenderedMessage, renderSlackTablePresentation } from '../../src/slack/table-presentation.ts';
import { renderKeyCard, type KeyRow } from '../../src/slack/ui/key-card.ts';
import type { AskUserSpec, FormFieldSpec } from '../../src/slack/ui/presentation-tools.ts';
import { renderCards, renderCardSet, renderChart, renderDetails } from '../../src/slack/ui/render-display.ts';
import { formModalView } from '../../src/slack/ui/render-form.ts';
import { renderUiSurface } from '../../src/slack/ui/render.ts';
import { uiSurfaceId, type UiSurfaceRecord } from '../../src/slack/ui/surface.ts';
import { openStateDb } from '../../src/state/node-state-db.ts';
import type { DisplayOptions, StoredSlackMessage } from '../../src/web-chat/display-model.ts';

/** Synthetic Slack ids. The projection must never let one through. */
export const SLACK_IDS = {
  workspace: 'T0WEBCHAT01',
  dm: 'D0WEBCHAT01',
  requester: 'U0REQUESTER',
  teammate: 'U0TEAMMATE1',
  stranger: 'U0STRANGER1',
  channel: 'C0DEALDESK1',
  privateChannel: 'C0PRIVATE01',
  agentGroup: 'S0AGENTGRP1',
} as const;

export const SELF_ORIGIN = 'https://chickpea.example';
export const NOW = Date.UTC(2026, 11, 10, 22, 14);
const TS = `${NOW / 1000}.000200`;
const AGENT = { username: 'Pipeline', icon_url: `${SELF_ORIGIN}/chickpea-avatars/agent-defaults/teal.png` } as const;
const FOOTER: SlackReplyFooter = { agentName: 'Pipeline', agentId: 'agent_pipeline', modelLabel: 'gpt-5.5', publicUrl: SELF_ORIGIN };

/** The viewer sees the requester, one teammate and one Channel; the stranger and the private Channel stay hidden. */
export const DISPLAY_OPTIONS: DisplayOptions = {
  selfOrigin: SELF_ORIGIN,
  names: {
    user: (id) => ({ [SLACK_IDS.requester]: 'Sam Rivera', [SLACK_IDS.teammate]: 'Dana Ruiz' } as Record<string, string>)[id],
    channel: (id) => (id === SLACK_IDS.channel ? 'deal-desk' : undefined),
    group: () => undefined,
  },
  pickerOptions: (kind) => (kind === 'user' ? ['Sam Rivera', 'Dana Ruiz'] : ['deal-desk', 'revenue']),
};

export const RENDER_OPTIONS = { timeZone: 'UTC', now: NOW };

function agent(message: Pick<StoredSlackMessage, 'text' | 'blocks' | 'chunks' | 'mrkdwn' | 'streaming' | 'reactions'>): StoredSlackMessage {
  return { from: 'agent', ts: TS, ...AGENT, ...message };
}

function surface(spec: UiSurfaceRecord['spec'], patch: Partial<UiSurfaceRecord> = {}): UiSurfaceRecord {
  return {
    id: uiSurfaceId(`msg:${SLACK_IDS.dm}:${TS}`, 'interactive'), namespace: 'ui', workspaceId: SLACK_IDS.workspace,
    channelId: SLACK_IDS.dm, threadTs: TS, conversationThreadTs: TS, conversationKind: 'im', agentId: 'agent_pipeline',
    turnJobId: `msg:${SLACK_IDS.dm}:${TS}`, requesterUserId: SLACK_IDS.requester, spec, status: 'open',
    createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 60_000, ...patch,
  };
}

function question(patch: Partial<AskUserSpec>, record: Partial<UiSurfaceRecord> = {}): StoredSlackMessage {
  return agent(renderUiSurface(
    surface({ kind: 'question', question: { question: 'Which deals should I include?', answerFrom: 'requester', ...patch } }, record),
    { withHeader: true },
  ));
}

function form(fields: FormFieldSpec[], record: Partial<UiSurfaceRecord> = {}): UiSurfaceRecord {
  return surface({
    kind: 'form',
    form: { title: 'Schedule the digest', description: 'Posts to #deal-desk & nowhere else.', answerFrom: 'requester', fields },
  }, record);
}

const labels = (count: number, patch: Record<string, unknown> = {}) =>
  Array.from({ length: count }, (_, index) => ({ label: `Tier ${index + 1}`, ...patch }));

const resolved = (patch: Partial<NonNullable<UiSurfaceRecord['resolution']>>): Partial<UiSurfaceRecord> => ({
  status: 'resolved',
  resolution: { byUserId: SLACK_IDS.requester, at: NOW, choice: 0, ...patch },
});

const keyRow = (patch: Partial<KeyRow> = {}): KeyRow => ({
  setupOperationId: 'setup_one', connectionId: 'connection_one', kind: 'api_credential', label: 'Linear',
  destinations: ['https://api.linear.app/graphql'], state: { is: 'waiting' }, ...patch,
});

/** Seven rows: with six or fewer, Chickpea sends a markdown table instead of a native one. */
const DEALS = [
  ['Copperleaf <Energy>', 120000, 'Nov 24', 'Priya Shah'],
  ['Northwind Logistics', 84000, 'Nov 19', 'Dana Ruiz'],
  ['Halcyon & Health', 62500, 'Nov 21', 'Marcus Lee'],
  ['Brightline Foods', 55000, 'Nov 14', 'Dana Ruiz'],
  ['Kestrel Labs', 54000, 'Nov 12', 'Priya Shah'],
  ['Larkspur Freight', 52500, 'Nov 11', 'Marcus Lee'],
  ['Meridian Paper', 51000, 'Nov 10', 'Dana Ruiz'],
] as const;

const MARKDOWN_REPLY = [
  '# Stale deals',
  'Four open deals **over $50k** have had _no touch_ since Nov 26, ~~five~~ per `hubspot.deals`.',
  '',
  `Owner: <@${SLACK_IDS.teammate}>, with <@${SLACK_IDS.stranger}> in <#${SLACK_IDS.channel}|deal-desk> and <#${SLACK_IDS.privateChannel}|secret-plans>.`,
  'Ask @here? No, ask @sprout. See [the report](https://example.com/report?a=1&b=2) or https://example.com/raw.',
  '',
  '- Copperleaf Energy',
  '  - $120,000',
  '- [x] Northwind Logistics',
  '',
  '1. Nudge Dana',
  '2. Close the loop',
  '',
  '> Brightline has been quiet longest.',
  '',
  '| Deal | Amount |',
  '| --- | ---: |',
  '| Halcyon Health | $62,500 |',
  '',
  '```sql',
  'select * from deals where amount > 50000 and note = \'<b>&amp;</b>\';',
  '```',
].join('\n');

/** A run of the real stream presentation against a client that records what Slack would receive. */
async function streamedReply(): Promise<StoredSlackMessage> {
  const db = openStateDb(':memory:');
  try {
    const presentations = new SlackRunPresentationStoreLogic(db, () => NOW);
    const runId = 'run_web_chat';
    presentations.create({
      runId, turnJobId: `turn_${runId}`, bindingId: 'binding_web_chat', workBindingGeneration: 1, runFencingToken: 0,
      root: { workspaceId: SLACK_IDS.workspace, channelId: SLACK_IDS.dm, threadTs: TS, requesterUserId: SLACK_IDS.requester },
      taskLabels: ['Check HubSpot', 'Write the summary'],
      features: { progressiveStreaming: true, nativeTasks: true },
      persona: { name: AGENT.username, avatarUrl: AGENT.icon_url, avatarRevision: 1 },
    });
    const sent: Array<Record<string, unknown>> = [];
    const record = async (payload: Record<string, unknown>) => {
      sent.push(payload);
      return { ok: true, ts: TS };
    };
    const presentation = new SlackAgentViewPresentation({
      client: { chat: { startStream: record, appendStream: record, stopStream: record } } as unknown as WebClient,
      state: localSlackPresentationStatePort({ presentations, matchFlueObservation: () => undefined }),
      runId, runFencingToken: 0, footer: FOOTER, now: () => NOW, onFinalized: () => undefined,
    });
    const eligibility = { allowed: false, reason: 'effect_capable' } as const;
    await presentation.freezeProgressiveEligibility(eligibility);
    await presentation.prepareReceipt({
      instanceId: 'instance_web_chat', receipt: { submissionId: 'submission_web_chat', acceptedAt: 'now', uid: 'uid' }, eligibility,
    });
    await presentation.finalize(
      'Four open deals over $50k have had **no touch** in two weeks.', 'markdown', 'complete',
      { before: async () => 'attempt', after: async () => undefined },
      {
        caption: 'Stale deals over $50k', presentation: 'explore', rowHeaderIndex: 0,
        columns: [{ header: 'Deal' }, { header: 'Amount', type: 'number' }, { header: 'Owner' }],
        rows: DEALS.map(([deal, amount, , owner]) => [deal, amount, owner]),
      },
    );
    const first = sent[0] ?? {};
    return {
      from: 'agent', ts: TS,
      username: first.username as string, icon_url: first.icon_url as string,
      chunks: sent.flatMap((payload) => (payload.chunks as unknown[] | undefined) ?? []),
      blocks: sent.flatMap((payload) => (payload.blocks as unknown[] | undefined) ?? []),
    };
  } finally {
    db.close();
  }
}

/** Recorded messages built by Chickpea's own emitters, by fixture name. */
export async function webChatFixtures(): Promise<Record<string, StoredSlackMessage>> {
  const markdown = renderSlackMessage(MARKDOWN_REPLY, 'markdown', new Map([['sprout', SLACK_IDS.agentGroup]]));
  const table = renderSlackTablePresentation({
    caption: 'Stale deals', presentation: 'static',
    columns: [{ header: 'Deal' }, { header: 'Amount', type: 'number' }, { header: 'Last touch', align: 'center', wrap: false }],
    rows: DEALS.map(([deal, amount, touched]) => [deal, amount, touched]),
  });
  const cards = {
    caption: 'Renewals this week',
    cards: [
      { title: 'Copperleaf Energy', subtitle: '$120,000 · Priya Shah', body: 'No touch since Nov 24.', footnote: 'HubSpot',
        imageUrl: 'https://files.slack-edge.com/logo.png', link: 'https://example.com/deals/1', actions: [{ label: 'Nudge owner' }] },
      { title: 'Northwind Logistics', imageUrl: 'https://images.example.net/northwind.png',
        actions: [{ label: 'Open CRM', url: 'https://example.com/deals/2' }, { label: 'Snooze' }] },
    ],
  };
  const cardSet = surface({ kind: 'cards', cards }, {
    cardSettlements: {
      0: { pick: { slot: 1, byUserId: SLACK_IDS.requester, at: NOW }, outcome: { tone: 'done', text: 'Nudged Priya.', at: NOW } },
    },
  });
  return {
    'person-message': { from: 'person', ts: TS, username: 'Sam Rivera', text: 'Which deals over $50k haven\'t had a touch, &amp; *why*?' },
    'streamed-reply': await streamedReply(),
    'streaming-partial': agent({
      streaming: true,
      chunks: [
        { type: 'task_update', id: 'task_1', title: 'Check HubSpot', status: 'in_progress' },
        { type: 'markdown_text', text: 'Looking at **four** deals\n\n```sql\nselect 1' },
        { type: 'task_update', id: 'task_1', title: 'Check HubSpot', status: 'complete', details: 'Read 4 deals.' },
        { type: 'task_update', id: 'task_2', title: 'Write the summary', status: 'error', details: 'HubSpot timed out.' },
      ],
    }),
    'markdown-reply': agent({ ...appendSlackReplyFooter(markdown, { ...FOOTER, scheduled: true, memoryItems: ['Memory updated'] }), reactions: ['eyes', 'merged'] }),
    'plain-text-reply': agent(appendSlackReplyFooter(renderSlackMessage('2 < 3 & *not bold* <@U0REQUESTER>', 'plain_text'), FOOTER)),
    'mrkdwn-text-only': agent(renderSlackMessage(`Done, <@${SLACK_IDS.requester}>. *Posted* to <#${SLACK_IDS.channel}>.`, 'mrkdwn')),
    'file-reply': agent({ blocks: renderSlackFileBlocks(MARKDOWN_REPLY, 'markdown', FOOTER) }),
    'static-table': agent(appendSlackTableToRenderedMessage(renderSlackMessage('Here they are.', 'markdown'), 'Here they are.', table)),
    'proposal': agent({
      text: formatSlackChangeSetProposal({
        summary: '1 reviewed workspace change',
        changes: [{
          itemId: 'create', operationKind: 'create_agent', target: 'agent:agent_paid_marketing',
          after: {
            id: 'agent_paid_marketing', revision: 1, name: 'Paid <Marketing>', description: 'Helps with Google Ads budgets & copy.',
            instructions: 'Review spend, flag budget risks, and improve ad copy.', enabled: true, kind: 'user', lifecycle: 'active',
            editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [], repositories: [],
            slackPresence: {
              requestedHandle: 'Paid Marketing', normalizedHandle: 'paid-marketing', desiredState: 'unpublished',
              health: 'unpublished', avatar: { kind: 'generated', revision: 1, seed: 'private-seed' },
            },
          },
        }],
        missingSetup: [],
      }),
    }),
    'approval-open': agent(renderUiSurface(surface({ kind: 'approval', approval: 'workspace_change', proposalId: 'proposal_0123456789' }, { namespace: 'host' }))),
    'approval-approved': agent(renderUiSurface(surface(
      { kind: 'approval', approval: 'browser_step', browserActionId: 'browser_action_1', description: 'click "Confirm <change>"', host: 'app.example.com' },
      { namespace: 'host', ...resolved({ byUserId: SLACK_IDS.teammate, typed: true }) },
    ))),
    'agent-choice': agent(renderUiSurface(surface(
      { kind: 'agent_choice', requesterUserId: SLACK_IDS.requester, options: [{ agentId: 'agent_pipeline', name: 'Pipeline' }, { agentId: 'agent_sprout', name: 'Sprout' }] },
      { namespace: 'host' },
    ))),
    'question-buttons': question({ options: [{ label: 'All four', recommended: true }, { label: 'Delete them', destructive: true }, { label: 'None' }] }),
    'question-option-rows': question({ options: labels(2, { description: 'Deals & renewals over <$50k>' }) }),
    'question-select': question({ options: labels(7) }),
    'question-checkboxes': question({ options: labels(3, { description: 'Includes renewals' }), multiSelect: true }),
    'question-multi-select': question({ options: labels(12), multiSelect: true }),
    'question-person': question({ pick: 'person' }),
    'question-people': question({ pick: 'person', multiSelect: true, answerFrom: 'thread' }),
    'question-channel': question({ pick: 'channel' }),
    'question-channels': question({ pick: 'channel', multiSelect: true }),
    'question-date': question({ pick: 'date' }),
    'question-answered-person': question({ pick: 'person' }, resolved({ values: [SLACK_IDS.stranger], byUserId: SLACK_IDS.teammate })),
    'offer-actions': agent(renderUiSurface(surface({
      kind: 'actions',
      actions: { actions: [{ label: 'Open the report', url: 'https://example.com/report', recommended: true }, { label: 'Draft the nudge' }] },
    }))),
    'form-inline': agent(renderUiSurface(form([
      { key: 'title', label: 'Title', type: 'text', required: true, placeholder: 'Monday digest', hint: 'Shown in <#deal-desk>', initial: 'Stale "deals"' },
      { key: 'tier', label: 'Tier', type: 'choice', options: ['Gold', 'Silver'], initial: 'Silver' },
      { key: 'day', label: 'First run', type: 'date', initial: '2026-12-14' },
    ]))),
    'form-inline-pickers': agent(renderUiSurface(form([
      { key: 'time', label: 'At', type: 'time', initial: '09:00' },
      { key: 'owners', label: 'Owners', type: 'people' },
      { key: 'where', label: 'Channel', type: 'channel' },
    ]))),
    'form-inline-moments': agent(renderUiSurface(form([
      { key: 'when', label: 'When', type: 'datetime' },
      { key: 'tiers', label: 'Tiers', type: 'choices', options: ['Gold', 'Silver'] },
      { key: 'owner', label: 'Owner', type: 'person' },
    ]))),
    'form-fill-in': agent(renderUiSurface(form([{ key: 'notes', label: 'Notes', type: 'long_text' }]))),
    'form-modal-fields': agent({
      blocks: formModalView(form([]), {
        title: 'Schedule the digest', answerFrom: 'requester',
        fields: [
          { key: 'notes', label: 'Notes', type: 'long_text', placeholder: 'Anything else?' },
          { key: 'count', label: 'How many', type: 'number', initial: '5' },
          { key: 'email', label: 'Reply-to', type: 'email', initial: 'sam@example.com' },
          { key: 'url', label: 'Dashboard', type: 'url', initial: 'https://example.com/dash' },
        ],
      }).blocks as unknown[],
    }),
    'form-submitted': agent(renderUiSurface(form(
      [{ key: 'title', label: 'Title', type: 'text' }],
      resolved({ values: [JSON.stringify({ title: '<i>Monday</i> digest' })] }),
    ))),
    'card-single': agent({ blocks: renderCards({ cards: [cards.cards[0]!] }).blocks }),
    'card-carousel-settled': agent({ blocks: renderCardSet(cardSet).blocks }),
    'chart-bar': agent({ blocks: renderChart({
      title: 'Pipeline by stage', type: 'bar', categories: ['Qualified', 'Proposal'], xLabel: 'Stage', yLabel: 'Deals',
      series: [{ name: 'Q3', values: [12, 7] }, { name: 'Q4', values: [9, 11] }],
    }).blocks }),
    'chart-pie': agent({ blocks: renderChart({
      title: 'Owners', type: 'pie', categories: ['Dana', 'Priya'], series: [{ name: 'Deals', values: [2, 1] }],
    }).blocks }),
    'details': agent({ blocks: renderDetails({ title: 'How I counted', markdown: '**Open** deals only.\n\n- amount > $50k\n- `last_touch` before Nov 26' }).blocks }),
    'key-card': agent(renderKeyCard(
      surface({ kind: 'key_card', agentName: 'Pipeline', rows: [keyRow()] }, { namespace: 'host' }) as Parameters<typeof renderKeyCard>[0],
      { kind: 'key_card', agentName: 'Pipeline', rows: [keyRow()] },
    )),
    'key-card-rows': agent(renderKeyCard(
      surface({ kind: 'key_card', agentName: 'Pipeline', rows: [keyRow(), keyRow({ setupOperationId: 'setup_two', label: 'Notion' })] }, { namespace: 'host' }),
      { kind: 'key_card', agentName: 'Pipeline', rows: [keyRow(), keyRow({ setupOperationId: 'setup_two', label: 'Notion' })] },
    )),
  };
}

export interface SlackRenderer {
  TYPES: Record<string, string[]>;
  message(message: unknown, options?: unknown): string;
  repaint(node: Record<string, unknown>, message: unknown, options?: unknown): boolean;
  status(text: unknown): string;
  mrkdwn(text: unknown, names?: unknown, options?: unknown): string;
  markdown(text: unknown, names?: unknown, options?: unknown): string;
  plain(text: unknown, emoji?: boolean): string;
}

/** The shipped renderer, run the way a browser runs it: as a script with no module system. */
export function loadSlackRenderer(): SlackRenderer {
  const sandbox: { ChickpeaSlackRender?: SlackRenderer; URL: typeof URL } = { URL };
  vm.runInNewContext(readFileSync(new URL(`../../assets/${ADMIN_UI_SLACK_RENDER_SCRIPT_PATH}`, import.meta.url), 'utf8'), sandbox);
  if (!sandbox.ChickpeaSlackRender) throw new Error('slack-render.js did not define ChickpeaSlackRender.');
  return sandbox.ChickpeaSlackRender;
}
