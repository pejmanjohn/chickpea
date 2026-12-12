/** Credential absence is distinct from a failed authorization fence. */
export class ConnectionCredentialUnavailableError extends Error {
  constructor() {
    super('Connection account authorization is unavailable');
    this.name = 'ConnectionCredentialUnavailableError';
  }
}

/**
 * A typed key stopped because the place it was typed no longer takes it: a
 * web conversation New chat replaced, or whose person lost the chat rule.
 * Nothing more is sent to the service, and nothing is written.
 */
export class KeyNoLongerTakenError extends Error {
  constructor() {
    super('The place this key was typed no longer takes it');
    this.name = 'KeyNoLongerTakenError';
  }
}

/**
 * The connection's key is stored in a shape this build does not send yet
 * (connections/key-sending.ts). Nothing is sent, and it is not a missing key.
 */
export class ConnectionKeyShapeUnsupportedError extends Error {
  constructor() {
    super('This connection sends its key in a way this version of Chickpea does not support yet');
    this.name = 'ConnectionKeyShapeUnsupportedError';
  }
}
