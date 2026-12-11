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
  /** What Admin's chat routes ask. Absent from a store built before them, which then serves no route. */
  panel?(request: WebChatPanelRequest): Promise<WebChatPanelResponse>;
}

/** The person a conversation belongs to, and the Agent it is with. */
export interface WebChatPerson {
  workspaceId: string;
  agentId: string;
  membershipId: string;
  slackUserId: string;
}

/** The actions of a person the routes answer once per Idempotency-Key. A send is answered by its client message id. */
export type WebChatAction = 'press' | 'stop' | 'new';

/**
 * What Admin's chat routes ask of the store. The caller has decided the chat
 * rule; the store names the person's own conversation and nobody else's.
 */
export type WebChatPanelRequest =
  /** The person's live conversation with the Agent, started when there is none. */
  | { op: 'open'; person: WebChatPerson }
  /**
   * What the viewer sees, oldest first. With `since`: the messages written
   * after that revision, deleted ones too, when at most `limit` were.
   * Otherwise a page of at most `limit`: the latest, or the one before the
   * message at `before`. A `since` with more changes than `limit` gets the
   * latest page and what was deleted, marked `resync`.
   */
  | {
      op: 'read';
      workspaceId: string;
      channelId: string;
      viewerSlackUserId: string;
      since?: number;
      before?: string;
      limit: number;
    }
  /** One message as the viewer sees it: an ephemeral one sent to them too. With `touch`, counted as changed first. */
  | { op: 'message'; workspaceId: string; channelId: string; viewerSlackUserId: string; ts: string; touch?: true }
  /**
   * An action's Idempotency-Key, bound to the fingerprint of its request.
   * Alone, it reserves the key. With `answer`, the reservation keeps the
   * action's answer. With `release`, a reservation that kept none is dropped.
   */
  | {
      op: 'answer';
      person: WebChatPerson;
      action: WebChatAction;
      key: string;
      fingerprint: string;
      answer?: string;
      release?: true;
    };

/**
 * `unsupported`: the store starts no web conversation, or is from before
 * these requests. `unavailable`: it could not be reached. `conversation_replaced`:
 * the generation named is not live.
 */
export type WebChatPanelResponse =
  | { ok: false; error: 'unsupported' | 'unavailable' | 'conversation_replaced' }
  | { ok: true; op: 'open'; conversation: WebChatConversation }
  | {
      ok: true;
      op: 'read';
      conversation: WebChatConversation;
      messages: WebChatMessage[];
      /** The oldest message of a page that has older ones before it. */
      older?: string;
      /** The Agent's configuration changed after revision `since`. */
      agentChanged: boolean;
      /** More changed after `since` than a page holds: `messages` is the latest page, and what was deleted. */
      resync?: true;
    }
  | { ok: true; op: 'message'; conversation: WebChatConversation; message?: WebChatMessage }
  /**
   * `reserved`: the key is this request's to act under. `pending`: a request
   * with the same fingerprint holds it and has not answered. `answered`: its
   * first answer. `mismatch`: the key was used for another request.
   */
  | { ok: true; op: 'answer'; state: 'reserved' | 'pending' | 'answered' | 'mismatch'; answer?: string };

/**
 * The local authority the chat rule was decided from: the membership's role,
 * whether it is active (its status, its access overlay, and its link to the
 * Slack user who chats), and the Agent's configuration revision with its
 * Channel grants. Work is
 * admitted, and a turn dispatched, only while the store still reads the same.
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
}

/**
 * `conversation_replaced`: the generation is not live. `authority_changed`:
 * the membership or the Agent changed since access was decided.
 * `duplicate_message`: the client message id was sent before with other text.
 * `invalid_message`: the client message id is not one the store keeps.
 * `ts_conflict`: the conversation gained a message since the turn was built,
 * so the caller builds it again. `unsupported`: the store admits no web turn.
 */
export type WebTurnRefusal =
  | 'conversation_replaced' | 'authority_changed' | 'duplicate_message' | 'invalid_message' | 'ts_conflict' | 'unsupported';

/**
 * The two writes that admit work into a web conversation, which only web
 * conversations use: a store from before them knows neither, so it admits
 * nothing. `Admission` is the canonical admission the Slack DM path builds.
 */
export type WebTurnAdmissionRequest<Admission> =
  /** Before a send's turn is built: the `ts` it will carry, or the message an earlier send of the same id stored. It writes nothing. */
  | { kind: 'prepare'; workspaceId: string; channelId: string; clientMessageId: string; text: string }
  /**
   * Admits one turn while the store reads `authority` unchanged. `send` is
   * absent for a press, a modal submit, a setup wake and a follow-up.
   */
  | { kind: 'admit'; admission: Admission; authority: WebChatAuthority; send?: WebChatSend };

export type WebTurnAdmissionResponse<Result> =
  | { ok: false; error: WebTurnRefusal }
  | { ok: true; kind: 'prepared'; conversation: WebChatConversation; ts: string; earlier?: WebChatMessage }
  /** `stored`: the send's message is in the conversation, by this admission or an earlier one of the same message. */
  | { ok: true; kind: 'admitted'; conversation: WebChatConversation; result: Result; stored?: true };

/**
 * New chat: retires the generation, deletes its conversation and starts the
 * next, in one transaction. No conversation is answered when the generation
 * named is not live, or its person may not have one.
 */
export type WebRetirementRequest = {
  op: 'restart';
  workspaceId: string;
  channelId: string;
  /** The Slack user the person is linked to now: the next generation is theirs. */
  slackUserId: string;
};

export type WebRetirementResponse =
  | { op: 'restart'; conversation?: WebChatConversation }
  /** From a store that keeps no web conversations, or from before this request. */
  | { op: 'unsupported' };
