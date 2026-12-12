import type { BrowserActionScope } from '../browser/actions.ts';
import type { SlackTurnAdmissionOutcome } from '../channels/slack-admission-contract.ts';
import type { TurnSteeringDecision, TurnSteeringRequest } from '../slack/turn-job-types.ts';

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
 * `conversation_replaced`: the generation is not live. `chat_unavailable`:
 * the conversation is not the person's who asks. `authority_changed`: the
 * membership or the Agent changed since access was decided.
 * `duplicate_message`: the client message id was sent before with other text.
 * `invalid_message`: the client message id is not one the store keeps.
 * `ts_conflict`: the conversation gained a message since the turn was built,
 * so the caller builds it again. `judging`: another call is reading the
 * send's words now, so this one may ask again. `unsupported`: the store
 * admits no web turn.
 */
export type WebTurnRefusal =
  | 'conversation_replaced' | 'chat_unavailable' | 'authority_changed' | 'duplicate_message' | 'invalid_message'
  | 'ts_conflict' | 'judging' | 'unsupported';

/** Whose turn a send is, and where its message goes. */
export interface WebSendTurn {
  workspaceId: string;
  channelId: string;
  userId: string;
  messageTs: string;
  threadTs: string;
}

/**
 * The browser step a send's "approve" or "stop" was read against. The
 * admission's transaction answers that step only: one that replaced it, or
 * that is no longer pending, is left as it is.
 */
export interface WebBrowserReply {
  id: string;
  word: 'approve' | 'stop';
  scope: BrowserActionScope;
}

/**
 * A send, as its message records it. `stored`: the conversation holds its
 * words and no turn. While a call reads those words against a waiting change
 * it holds the message (`judging`), so a repeat can neither admit the send
 * without that reading nor read it a second time, and a call whose hold
 * another replaced never admits what it read. `admitted`: the send's one
 * admission, with what its words answered then: the browser step, and the
 * change set approved or declined. An admitted send is never admitted again.
 */
export type WebSendRecord =
  | {
      judging: {
        by: string;
        until: number;
        /** What the message's first reading was against. Its later readings and its admission answer nothing else. */
        proposalId?: string;
        browserStepId?: string;
      };
    }
  | {
      admitted: {
        at: number;
        /** The turn queued for it. Absent when the running turn took it as a stop or a check-in. */
        turnId?: string;
        browser?: { id: string; word: 'approve' | 'stop'; answered: boolean };
        proposal?: { id: string; decision: 'approve' | 'decline'; declined?: boolean };
      };
    };

/**
 * The writes that admit work into a web conversation, which only web
 * conversations use: a store from before them knows none, so it admits
 * nothing. `Admission` is the canonical admission the Slack DM path builds.
 */
export type WebTurnAdmissionRequest<Admission> =
  /**
   * Before a send's turn is built: the `ts` it will carry and the thread's
   * root, for the conversation's own person. It writes nothing. Only with an
   * `authority` the store still reads does it answer the conversation and
   * the message an earlier send of the same id stored, or refuse an id sent
   * before with other text.
   */
  | {
      kind: 'prepare';
      workspaceId: string;
      channelId: string;
      person: { agentId: string; membershipId: string; slackUserId: string };
      clientMessageId: string;
      text: string;
      authority?: WebChatAuthority;
    }
  /**
   * Stores a send's message, under the checks its admission makes, and
   * queues nothing: what reads the message's words before its turn is built
   * reads a message the conversation holds. The caller `judging` holds the
   * message while it reads them, and its admission follows. `proposalId` is
   * the change set they are read against, and `browserStepId` the browser
   * step: the message keeps the ones its first reading named.
   */
  | {
      kind: 'store'; turn: WebSendTurn; authority: WebChatAuthority; send: WebChatSend; judging: string;
      proposalId: string; browserStepId?: string;
    }
  /**
   * Admits one turn while the store reads `authority` unchanged. `send` is
   * absent for a press, a modal submit, a setup wake and a follow-up. A
   * send's answers are written here and nowhere else: `browserReply`, the
   * step its word answers, and `declinedProposalId`, the change set its
   * words decline. `judging` names the caller that holds the message.
   */
  | {
      kind: 'admit';
      admission: Admission;
      authority: WebChatAuthority;
      send?: WebChatSend;
      browserReply?: WebBrowserReply;
      declinedProposalId?: string;
      judging?: string;
    };

export type WebTurnAdmissionResponse<Result> =
  | { ok: false; error: WebTurnRefusal }
  | { ok: true; kind: 'prepared'; ts: string; rootTs?: string; conversation?: WebChatConversation; earlier?: WebChatMessage }
  /**
   * `admitted`: the send was admitted before, so its words are read no more.
   * `answers`: they may be read against the change set named. False for a
   * message first read against another, or whose change set waits no longer.
   */
  | { ok: true; kind: 'stored'; conversation: WebChatConversation; admitted: boolean; answers: boolean }
  /**
   * `stored`: the send's message is in the conversation, by this admission
   * or an earlier one of the same message. `browserAnswered`: its browser
   * step was answered with it. `declined`: its change set was retired with it.
   */
  | {
      ok: true; kind: 'admitted'; conversation: WebChatConversation; result: Result;
      stored?: true; browserAnswered?: true; declined?: true;
    };

/**
 * New chat: retires the generation, deletes its conversation and starts the
 * next, in one transaction. No conversation is answered when the generation
 * named is not live, or its person may not have one.
 */
export type WebRetirementRequest =
  | {
      op: 'restart';
      workspaceId: string;
      channelId: string;
      /** The Slack user the person is linked to now: the next generation is theirs. */
      slackUserId: string;
    }
  /**
   * Asks the turn running in the conversation to stop, as its person: the
   * one stop a web thread takes from outside its admission. The store
   * decides it only for the live generation of `membershipId`, and only in
   * that generation's own thread.
   */
  | { op: 'stop'; workspaceId: string; channelId: string; membershipId: string; threadKey: string; cutoffTs: string };

/** The stop the store decides for a web conversation's person (WebRetirementRequest `stop`). */
export type WebTurnStop = (request: Extract<TurnSteeringRequest, { kind: 'stop' }>) => TurnSteeringDecision;

export type WebRetirementResponse =
  | { op: 'restart'; conversation?: WebChatConversation }
  /** No decision when the generation is not the person's live one, or holds no thread. */
  | { op: 'stop'; decision?: TurnSteeringDecision }
  /** From a store that keeps no web conversations, or from before this request. */
  | { op: 'unsupported' };

/** What only an admission into a web conversation carries, and how the store answered it. */
export interface SlackWebAdmission {
  /** Whose live conversation the turn's channel id names, read from the web conversation store. */
  conversation?: { agentId: string; membershipId: string };
  /** A person's send, stored with its turn. Absent for a press, a modal submit, a setup wake and a follow-up. */
  send?: WebChatSend;
  /**
   * Decides the chat rule for the turn's person now. True leaves the
   * authority it read in `authority`; false leaves `refusal`. Admission asks
   * before anything reads the turn's text, and again when the store finds the
   * authority changed.
   */
  authorize?: () => Promise<boolean>;
  authority?: WebChatAuthority;
  /**
   * Set when the admission was refused: nothing was claimed, queued or
   * stored. `chat_unavailable`: the person does not pass the chat rule.
   * `unavailable`: Slack or a store could not answer for it.
   */
  refusal?: WebTurnRefusal | 'unavailable' | 'failed';
  /**
   * Set when the send's message is in the conversation by its admission,
   * whether a turn was queued for it or the running turn took it as a stop.
   */
  stored?: true;
  /** The browser step the send's reply was read against, answered by the admission's transaction. */
  browserReply?: WebBrowserReply;
  /** Set when that transaction answered the step. */
  browserAnswered?: true;
  /** The change set the send's words decline, retired by the admission's transaction. */
  declinedProposalId?: string;
  /** Set when that transaction retired it. */
  declined?: true;
  /** Names this admission where it holds the send's message while its words are read. */
  judging?: string;
  /**
   * The conversation as the admitting transaction read it, under the authority
   * the rule passed on. Set only when this admission took the turn: a repeat
   * of a send admitted before leaves it unset.
   */
  admitted?: WebChatConversation;
  /** Set once admission ends, for a caller that reaches it through an event. */
  outcome?: SlackTurnAdmissionOutcome;
}
