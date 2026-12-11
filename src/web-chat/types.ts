/** One generation of a person's web conversation with an Agent. Its channel id names it everywhere else. */
export interface WebChatConversation {
  id: string;
  generation: number;
  workspaceId: string;
  agentId: string;
  membershipId: string;
  slackUserId: string;
  channelId: string;
  rootTs?: string;
  revision: number;
  openModal?: WebChatModal;
  statusLine?: unknown;
  createdAt: number;
  updatedAt: number;
  retiredAt?: number;
}

export interface WebChatModal {
  id: string;
  hash: string;
  view: unknown;
}

export interface WebChatReaction {
  name: string;
  users: string[];
}

export interface WebChatMessage {
  ts: string;
  threadTs?: string;
  /** The conversation revision that last wrote this message. */
  revision: number;
  /** The Slack user id of the person or of the bot that posted it. */
  author: string;
  ephemeralRecipient?: string;
  senderName?: string;
  senderAvatar?: string;
  text: string;
  /** `false` for a message Slack shows as literal text. */
  mrkdwn?: false;
  blocks?: unknown[];
  stream?: { state: 'streaming' | 'stopped'; chunks: unknown[] };
  reactions: WebChatReaction[];
  /** The id its author sent it with. Each author's ids are their own, so the bot's never meet the person's. */
  clientMessageId?: string;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
  /** Set on a thread's root when it is listed: its replies and the latest one's `ts`. */
  replyCount?: number;
  latestReply?: string;
}

interface Target {
  workspaceId: string;
  channelId: string;
}

/** A write by the bot `botUserId`, which may change only its own messages, as in Slack. */
interface BotWrite extends Target {
  botUserId: string;
}

/**
 * What the web conversation client asks of the store. Every operation checks
 * in its own transaction that the generation is live, and a write bumps the
 * conversation's revision.
 */
export type WebChatRequest =
  /** With `authority`: refused as `authority_changed` unless the store still reads the same. */
  | (Target & { op: 'describe'; authority?: WebChatAuthority })
  | (BotWrite & {
      op: 'post';
      /** A repeat of this bot's id answers the message stored first and writes nothing. */
      clientMessageId?: string;
      threadTs?: string;
      text: string;
      mrkdwn?: false;
      blocks?: unknown[];
      senderName?: string;
      senderAvatar?: string;
      ephemeralRecipient?: string;
      /** Opens the message as a stream holding these first chunks. */
      stream?: unknown[];
    })
  | (BotWrite & { op: 'update'; ts: string; text?: string; blocks?: unknown[] })
  | (BotWrite & { op: 'delete'; ts: string })
  | (BotWrite & { op: 'append_stream'; ts: string; text: string; chunks: unknown[]; stop?: { blocks?: unknown[] } })
  | (Target & { op: 'set_status'; status: unknown })
  | (BotWrite & { op: 'react'; ts: string; name: string; remove?: boolean })
  | (Target & { op: 'message'; ts: string })
  | (Target & {
      op: 'messages';
      /** A thread's root and replies, oldest first. Absent: the top-level messages, newest first. */
      threadTs?: string;
      oldest?: string;
      latest?: string;
      inclusive?: boolean;
      cursor?: string;
      limit: number;
    })
  /** Opens the modal with a trigger the store issued, which it spends. */
  | (Target & { op: 'open_modal'; triggerId: string; view: unknown })
  /** Redraws the open modal. A `hash` that is not its latest is refused, as in Slack. */
  | (Target & { op: 'update_modal'; viewId: string; hash?: string; view: unknown });

/**
 * `error` is the code Slack answers with: `channel_not_found` for a
 * generation that is not live, and `service_unavailable` from a store that
 * could not be reached, which a caller may retry.
 */
export type WebChatResponse =
  | { ok: false; error: string }
  | {
      ok: true;
      conversation: WebChatConversation;
      message?: WebChatMessage;
      messages?: WebChatMessage[];
      nextCursor?: string;
      modal?: WebChatModal;
    };

/** The store as the web conversation client reaches it: in process, or over the state RPC. */
export interface WebChatStore {
  execute(request: WebChatRequest): Promise<WebChatResponse>;
}

/**
 * The local authority a person's DM access was decided from: their
 * membership's status and role, and the Agent's configuration revision with
 * its Channel grants. A send is admitted only while the store still reads the
 * same.
 */
export interface WebChatAuthority {
  membershipId: string;
  membership: string;
  agentId: string;
  agent: string;
}

/** A person's message, stored in the transaction that admits its turn. */
export interface WebChatSend {
  clientMessageId: string;
  text: string;
  authority: WebChatAuthority;
}

/**
 * `conversation_replaced`: the generation is not live. `authority_changed`:
 * the membership or the Agent changed since access was decided.
 * `duplicate_message`: the client message id was sent before with other text.
 * `ts_conflict`: the conversation gained a message since the turn was built,
 * so the caller builds it again. `unsupported`: the store admits no web turn.
 */
export type WebTurnRefusal =
  | 'conversation_replaced' | 'authority_changed' | 'duplicate_message' | 'ts_conflict' | 'unsupported';

/**
 * The two writes that admit work into a web conversation, which only web
 * conversations use: a store from before them knows neither, so it admits
 * nothing. `Admission` is the canonical admission the Slack DM path builds.
 */
export type WebTurnAdmissionRequest<Admission> =
  /** Before a send's turn is built: the `ts` it will carry, or the message an earlier send of the same id stored. */
  | { kind: 'prepare'; workspaceId: string; channelId: string; clientMessageId: string; text: string }
  /** Admits one turn. `send` is absent for a press, a modal submit, a setup wake and a follow-up. */
  | { kind: 'admit'; admission: Admission; send?: WebChatSend };

export type WebTurnAdmissionResponse<Result> =
  | { ok: false; error: WebTurnRefusal }
  | { ok: true; kind: 'prepared'; conversation: WebChatConversation; ts: string; earlier?: WebChatMessage }
  | { ok: true; kind: 'admitted'; conversation: WebChatConversation; result: Result };

/** One retired generation still to purge, and the Flue instances that hold its transcript. */
export interface RetiredWebConversation {
  workspaceId: string;
  channelId: string;
  /** `pending` while a turn of it may still run or a receipt is being posted. */
  state: 'pending' | 'ready';
  transcripts: Array<{ continuityKey: string; instanceId: string }>;
}

/**
 * New chat, and the purge of retired generations. `restart` retires the
 * generation and starts the next in one transaction. `purge` deletes a
 * retired generation's rows once its work has settled and the transcripts
 * `erased` names (by continuity key) are gone.
 */
export type WebRetirementRequest =
  | { op: 'restart'; workspaceId: string; channelId: string }
  | { op: 'scan' }
  | { op: 'purge'; workspaceId: string; channelId: string; erased: string[] };

export type WebRetirementResponse =
  | { op: 'restart'; conversation?: WebChatConversation }
  | { op: 'scan'; retired: RetiredWebConversation[] }
  | { op: 'purge'; outcome: 'purged' | 'pending' }
  /** From a store that keeps no web conversations, or from before this request. */
  | { op: 'unsupported' };
