import type {
  AgentConnectionBinding,
  ConnectionAccount,
  ConnectionAccountManagedPolicy,
  ConnectionAccountPolicy,
  ManagedBindingResourceConstraints,
} from '../config/types.ts';
import type { AgentReach } from './agent-reach.ts';

type ManagedConnectionAccountViewPolicy = Pick<
  ConnectionAccountManagedPolicy,
  'kind' | 'adapterId' | 'toolkit' | 'allowedCapabilities' | 'oauthAttemptId'
> & {
  grantSummary?: { items: Array<{ type: 'page' | 'database'; label: string }>; truncated: boolean };
  resourceConstraints?: Record<string, Array<{ handle: string; label: string }>>;
};

export type ConnectionAccountView = Omit<ConnectionAccount, 'secretRefId' | 'policy'> & {
  policy: Exclude<ConnectionAccountPolicy, ConnectionAccountManagedPolicy> |
    ManagedConnectionAccountViewPolicy;
  credentialConfigured: boolean;
  /** Why Chickpea turned it off, in the sentence Admin shows, and since when. */
  attentionNote?: { summary: string; since: number };
};

/** A managed policy as one Agent may use it: its binding's ceiling, and what it may reach. */
export type EffectiveManagedPolicy = ConnectionAccountManagedPolicy & { reach?: AgentReach };

export type EffectiveConnectionPolicy =
  | Exclude<ConnectionAccountPolicy, ConnectionAccountManagedPolicy>
  | EffectiveManagedPolicy;

export interface EffectiveConnectionAccount {
  account: ConnectionAccount;
  binding: AgentConnectionBinding;
  policy: EffectiveConnectionPolicy;
  scope: 'team' | 'personal';
}

/** Secret-free managed connection declaration safe to freeze in a runtime plan. */
export interface ManagedConnectionDeclaration {
  id: string;
  providerId: string;
  adapterId: string;
  toolkit: string;
  allowedCapabilities: string[];
  resourceConstraints?: ManagedBindingResourceConstraints;
}

export interface PersonalConnectionAuthorizationOption {
  providerId: string;
  templateAccountId: string;
  policy: ConnectionAccountPolicy;
  allowedCapabilities: string[];
  accounts: Array<{
    id: string;
    label: string;
    purpose?: string;
    lifecycle: ConnectionAccount['lifecycle'];
  }>;
}

/** A team account this Agent cannot use until an admin reconnects it, or the requester's own that is off. */
export interface TeamConnectionNeedingReconnect {
  providerId: string;
  label: string;
  reason?: string;
}

export type ConnectionSelection =
  | { kind: 'selected'; connection: EffectiveConnectionAccount; reason: 'only_eligible' | 'language' | 'previous' }
  | { kind: 'missing'; providerId: string }
  | { kind: 'ambiguous'; providerId: string; choices: EffectiveConnectionAccount[] };

/** Routing context only; every invocation still checks current authority. */
export interface ConnectionAccountSelection {
  group: string;
  providerId: string;
  accountId: string;
}

export interface ConnectionRequestResolution {
  selected: EffectiveConnectionAccount[];
  selections: ConnectionAccountSelection[];
  ambiguous: Array<{
    providerId: string;
    previousAccountUnavailable?: boolean;
    choices: Array<{ label: string; purpose?: string; scope: 'team' | 'personal' }>;
  }>;
}

type OAuthContinuationStatus =
  | 'pending'
  | 'authorized'
  | 'resumed'
  | 'cancelled'
  | 'expired';

export interface OAuthContinuation {
  id: string;
  workspaceId: string;
  actorMembershipId: string;
  agentId: string;
  channelId: string;
  threadTs: string;
  taskId: string;
  providerId: string;
  accountId: string;
  /**
   * Set when the running task itself asked for the authorization, so the
   * conversation, thread and task named are its own. Absent for coordinates
   * a browser supplied, which name no task Chickpea saw.
   */
  taskVerified?: true;
  stateHash: string;
  status: OAuthContinuationStatus;
  createdAt: number;
  expiresAt: number;
  updatedAt: number;
}

/**
 * How resuming a continuation's task ended. `refused` is final: the task's
 * conversation admits it no longer. A failure that may pass later is thrown.
 */
export type OAuthResumeOutcome = 'admitted' | 'refused';

export interface OAuthContinuationResult {
  continuation: OAuthContinuation;
  state: string;
}
