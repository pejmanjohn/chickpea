// Typed config errors so route boundaries classify failures with instanceof
// instead of matching message substrings authored in other modules (which
// silently break on rewording).

// The constructor args are kept as readonly fields so boundaries that must
// SERIALIZE these errors (the state Durable Object's RPC envelope) can carry
// the args and reconstruct the identical error on the other side — never by
// parsing them back out of the message.

import type { AgentIdentityField } from './agent-id.ts';

export class UnknownAgentError extends Error {
  constructor(readonly agentId: string) {
    super(`Unknown agent ${agentId}`);
    this.name = 'UnknownAgentError';
  }
}

export class AgentExistsError extends Error {
  constructor(readonly agentId: string) {
    super(`Agent ${agentId} already exists`);
    this.name = 'AgentExistsError';
  }
}

export class AgentRevisionConflictError extends Error {
  constructor(
    readonly agentId: string,
    readonly expectedRevision: number,
    readonly actualRevision: number,
  ) {
    super(
      `Agent ${agentId} changed (expected revision ${expectedRevision}, actual ${actualRevision})`,
    );
    this.name = 'AgentRevisionConflictError';
  }
}

export class AgentConnectionCredentialConflictError extends Error {
  constructor(
    readonly agentId: string,
    readonly lane: 'mcp' | 'api',
    readonly connectionId: string,
  ) {
    super(`Agent ${agentId} ${lane} connection ${connectionId} changed`);
    this.name = 'AgentConnectionCredentialConflictError';
  }
}

export class ReservedAgentIdentityError extends Error {
  constructor(readonly field: AgentIdentityField) {
    super(`The Agent ${field} is reserved for Chickpea`);
    this.name = 'ReservedAgentIdentityError';
  }
}

export class WorkspaceModelDefaultRevisionConflictError extends Error {
  constructor(
    readonly workspaceId: string,
    readonly expectedRevision: number,
    readonly actualRevision: number,
  ) {
    super(
      `Workspace default ${workspaceId} changed ` +
      `(expected revision ${expectedRevision}, actual ${actualRevision})`,
    );
    this.name = 'WorkspaceModelDefaultRevisionConflictError';
  }
}

/**
 * Optimistic-concurrency failure on one model-role row. Role rows carry their
 * own revision (one per role), so a Workspace image-role write never conflicts
 * with a chat-default write.
 */
export class ModelRoleRevisionConflictError extends Error {
  constructor(
    readonly scope: 'workspace' | 'agent',
    readonly targetId: string,
    readonly role: string,
    readonly expectedRevision: number,
    readonly actualRevision: number,
  ) {
    super(
      `${scope === 'workspace' ? 'Workspace' : 'Agent'} ${targetId} ${role} model role changed ` +
      `(expected revision ${expectedRevision}, actual ${actualRevision})`,
    );
    this.name = 'ModelRoleRevisionConflictError';
  }
}

export class AgentStillAssignedError extends Error {
  constructor(
    readonly agentId: string,
    readonly keys: string,
  ) {
    super(`Agent ${agentId} is still assigned to ${keys}`);
    this.name = 'AgentStillAssignedError';
  }
}

export class AgentStillReferencedError extends Error {
  constructor(readonly agentId: string, readonly references: string) {
    super(`Agent ${agentId} is still referenced by ${references}`);
    this.name = 'AgentStillReferencedError';
  }
}

/** The Agent is answering in a web chat: its deletion waits for that turn to end. */
export class AgentWebChatAtWorkError extends Error {
  constructor(readonly agentId: string) {
    super(`Agent ${agentId} is answering in a web chat`);
    this.name = 'AgentWebChatAtWorkError';
  }
}

export class ChannelRevisionConflictError extends Error {
  constructor(
    readonly workspaceId: string,
    readonly channelId: string,
    readonly expectedRevision: number,
    readonly actualRevision: number,
  ) {
    super(
      `Channel ${workspaceId}/${channelId} changed (expected revision ${expectedRevision}, actual ${actualRevision})`,
    );
    this.name = 'ChannelRevisionConflictError';
  }
}

export class ConnectionAccountRevisionConflictError extends Error {
  constructor(
    readonly accountId: string,
    readonly expectedRevision: number,
    readonly actualRevision: number,
  ) {
    super(
      `Connection account ${accountId} changed (expected revision ${expectedRevision}, actual ${actualRevision})`,
    );
    this.name = 'ConnectionAccountRevisionConflictError';
  }
}

export class ConnectionAccountAlreadyBoundError extends Error {
  constructor(
    readonly accountId: string,
    readonly agentId: string,
  ) {
    super(`Connection account ${accountId} already belongs to Agent ${agentId}`);
    this.name = 'ConnectionAccountAlreadyBoundError';
  }
}

export class ManagedRemoteAccountAlreadyUsedError extends Error {
  constructor(
    readonly adapterId: string,
    readonly accountRef: string,
  ) {
    super(`Managed account ${accountRef} is already committed to another connection`);
    this.name = 'ManagedRemoteAccountAlreadyUsedError';
  }
}

/** A write would leave the accounts sharing one remote account unequal, or the group changed. */
export class ManagedSignInGroupConflictError extends Error {
  constructor(
    readonly adapterId: string,
    readonly accountRef: string,
  ) {
    super(`Connections sharing managed account ${accountRef} must change together`);
    this.name = 'ManagedSignInGroupConflictError';
  }
}

// "Nothing enabled answers in this channel" — the resolver's not-found family.
export class NoAssignmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoAssignmentError';
  }
}

// Assigned but disabled: still "nothing answers here", so it subclasses
// NoAssignmentError and any instanceof NoAssignmentError check covers both.
export class DisabledAgentError extends NoAssignmentError {
  constructor(agentId: string) {
    super(`Assigned agent ${agentId} is disabled`);
    this.name = 'DisabledAgentError';
  }
}

export class ModelResolutionError extends Error {
  constructor(
    message: string,
    readonly repair?: {
      status: 'provider_setup_required' | 'unsupported';
      providerId: string;
      path: string;
    },
  ) {
    super(message);
    this.name = 'ModelResolutionError';
  }
}
