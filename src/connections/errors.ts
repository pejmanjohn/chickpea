/** Credential absence is distinct from a failed authorization fence. */
export class ConnectionCredentialUnavailableError extends Error {
  constructor() {
    super('Connection account authorization is unavailable');
    this.name = 'ConnectionCredentialUnavailableError';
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
