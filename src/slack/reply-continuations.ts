import { isCompletedSlackArtifactReceipt, isWebFileReceipt, type DeliverableArtifactReceipt } from './artifact-receipts.ts';
import {
  appendSlackReplyFooter,
  renderSlackArtifactMessage,
  renderSlackMessage,
  splitSlackMarkdownReply,
  type RenderedSlackMessage,
  type SlackLiveAgentHandles,
  type SlackReplyFooter,
  type SlackReplyFormat,
} from './message-format.ts';
import { slackMessageText } from './message-text.ts';
import {
  appendSlackTableToRenderedMessage,
  renderSlackTablePresentation,
  type RenderedSlackTablePresentation,
  type SlackTablePresentation,
} from './table-presentation.ts';

/** Host-compiled display components (cards, charts, details), already checked. */
export interface RenderedSlackComponents {
  blocks: Array<Record<string, unknown>>;
  fallbackText: string;
}

/** What rides with the answer's last message besides the footer. */
export interface SlackClosingPresentation {
  table?: SlackTablePresentation;
  components?: RenderedSlackComponents;
}

/** Callers pass a table alone (the original shape) or a table and components. */
export type SlackClosingInput = SlackTablePresentation | SlackClosingPresentation | undefined;

export function slackClosingPresentation(value: SlackClosingInput): SlackClosingPresentation {
  if (!value) return {};
  return 'rows' in value && 'columns' in value ? { table: value } : value as SlackClosingPresentation;
}

/** What only the last message of a reply carries. */
export interface SlackReplyClosing {
  footer: SlackReplyFooter;
  table?: Pick<RenderedSlackTablePresentation, 'block' | 'fallbackText'>;
  /** Added by the Block Kit display components; earlier builds never write it. */
  components?: RenderedSlackComponents;
  files?: readonly DeliverableArtifactReceipt[];
}

/** The closing's native blocks and fallback text, table first. */
export interface RenderedSlackReplyExtras {
  table?: RenderedSlackTablePresentation;
  components?: RenderedSlackComponents;
  blocks: unknown[];
  fallbackText: string;
}

function closingExtras(
  table: Pick<RenderedSlackTablePresentation, 'block' | 'fallbackText'> | undefined,
  components: RenderedSlackComponents | undefined,
): { blocks: unknown[]; fallbackText: string } {
  return {
    blocks: [...(table ? [table.block] : []), ...(components?.blocks ?? [])],
    fallbackText: [table?.fallbackText, components?.fallbackText].filter(Boolean).join('\n\n'),
  };
}

export type RenderedSlackReplyPart = RenderedSlackMessage & {
  unfurl_links?: true;
  unfurl_media?: true;
  /**
   * The ids of the files a web conversation's reply shares, which its own
   * store keeps. Only the web conversation client takes them: each id names
   * its web conversation, so the wire guard refuses a Slack request with one.
   */
  web_files?: string[];
};

/**
 * The messages one canonical answer occupies. Only markdown answers continue;
 * `maxParts: 1` keeps a surface that cannot post follow-ups to one message.
 */
export function slackReplyParts(
  approved: string,
  format: SlackReplyFormat,
  options: Parameters<typeof splitSlackMarkdownReply>[1] = {},
): string[] {
  return format === 'markdown' ? splitSlackMarkdownReply(approved, options) : [approved];
}

/** The native table and display components ride with the footer on the reply's last message. */
export function renderSlackReplyTable(
  value: SlackClosingInput,
  lastPart: string,
): RenderedSlackReplyExtras | undefined {
  const { table, components } = slackClosingPresentation(value);
  const rendered = table
    ? renderSlackTablePresentation(table, Math.max(0, 12_000 - lastPart.length - 2))
    : undefined;
  if (!rendered && !components) return undefined;
  return {
    ...(rendered ? { table: rendered } : {}),
    ...(components ? { components } : {}),
    ...closingExtras(rendered, components),
  };
}

/** The stored closing fields for rendered extras. */
export function slackReplyClosingExtras(
  extras: RenderedSlackReplyExtras | undefined,
): Pick<SlackReplyClosing, 'table' | 'components'> {
  return {
    ...(extras?.table ? { table: { block: extras.table.block, fallbackText: extras.table.fallbackText } } : {}),
    ...(extras?.components ? { components: extras.components } : {}),
  };
}

/**
 * Render one message of a reply. Earlier messages hold answer text only; the
 * closing message adds the table, file links, and the one footer. A web
 * conversation's files have no link: the message names them, and the panel
 * draws each under the reply.
 */
export function renderSlackReplyPart(
  text: string,
  format: SlackReplyFormat,
  closing?: SlackReplyClosing,
  /** The reply's live Agent handles: every message of one reply renders with the same map. */
  live?: SlackLiveAgentHandles,
): RenderedSlackReplyPart {
  const content = renderSlackMessage(text, format, live);
  if (!closing) return content;
  const extras = closingExtras(closing.table, closing.components);
  const uploads = closing.files?.filter(isCompletedSlackArtifactReceipt) ?? [];
  if (uploads.length) {
    return {
      ...renderSlackArtifactMessage(
        text, format, closing.footer, uploads, extras.fallbackText || undefined, live,
      ),
      unfurl_links: true,
      unfurl_media: true,
    };
  }
  const webFiles = closing.files?.filter(isWebFileReceipt).map((file) => file.fileId) ?? [];
  return {
    ...appendSlackReplyFooter(
      extras.blocks.length ? appendSlackTableToRenderedMessage(content, text, extras) : content,
      closing.footer,
    ),
    ...(webFiles.length > 0 ? { web_files: webFiles } : {}),
  };
}

/**
 * One delivered message's words for the thread record, which later turns
 * read in place of Slack's copy: its text and the cards it carries, as a
 * Slack read shows them. A message that shares Slack files goes out without
 * blocks, so it says its components' fallback text instead.
 */
export function recordedSlackReplyText(
  text: string,
  closing?: Pick<SlackReplyClosing, 'components' | 'files'>,
): string {
  if (!closing?.components) return text;
  const { blocks, fallbackText } = closing.components;
  return closing.files?.some(isCompletedSlackArtifactReceipt)
    ? [text, fallbackText].filter(Boolean).join('\n\n')
    : slackMessageText({ text, blocks });
}
