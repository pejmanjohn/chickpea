/**
 * Synthetic credentials the gauntlet target accepts. Every value is fake,
 * public, and grants nothing anywhere but this target. They live in the
 * repository on purpose: the target and the runner must agree on them.
 */
export const GAUNTLET = {
  /** The one API key the keyed shapes accept. */
  key: 'gauntlet_fake_key_7d1c0b9a8e6f5d4c',
  /** A key the target treats as revoked. */
  revokedKey: 'gauntlet_fake_revoked_3a2b1c0d9e8f',
  /** The key that replaces `key` on the revocable shapes once the target revokes it. */
  rotatedKey: 'gauntlet_fake_rotated_4c3b2a1f0e9d',
  /** A key the revocable shapes know but answer 403: it lacks the scope a read needs. */
  limitedKey: 'gauntlet_fake_limited_6e5d4c3b2a1f',
  /** Basic `user:pass`. */
  username: 'gauntlet-fake-user',
  password: 'gauntlet_fake_password_5e4d3c2b',
  /** Two-header auth: an ID plus a secret. */
  appId: 'gauntlet-fake-app-0042',
  appSecret: 'gauntlet_fake_app_secret_9f8e7d6c',
  /** A pre-registered OAuth client, for the shapes that need one. */
  clientId: 'gauntlet-fake-client',
  clientSecret: 'gauntlet_fake_client_secret_1a2b3c4d',
  /** A client secret the pre-registered client's token endpoints refuse with invalid_client. */
  wrongClientSecret: 'gauntlet_fake_wrong_client_secret_7e6d5c4b',
  /** The access token every OAuth shape issues and accepts. */
  accessToken: 'gauntlet_fake_access_token_6b5a4f3e',
  /** The code every authorize endpoint returns. */
  authorizationCode: 'gauntlet_fake_code_0c9b8a7f',
  /**
   * The secret a secret-bearing MCP URL carries in its path. Chickpea cleans
   * each run of letters and digits in it from what the server answers, so it
   * holds no word of 8 characters or more, such as the gauntlet_ of the
   * target's tool names.
   */
  urlSecret: 'fake_url_secret_2f1e0d9c',
  /** Guards the target's drift and revoke switches so a stray request cannot flip them. */
  controlToken: 'gauntlet_fake_control_8a7b6c5d',
} as const;

/** The query parameter the query-key shape reads. */
export const QUERY_KEY_PARAM = 'api_key';
/** The scope the insufficient-scope server says it needs. */
export const REQUIRED_SCOPE = 'tools:read';
/** The scoped sign-in's scopes: read is its default grant, and its write tool needs write. */
export const SCOPED_READ = 'notes:read';
export const SCOPED_WRITE = 'notes:write';
/** A scope the scoped server grants but then fails tools/list for: a sign-in whose check fails after its tokens arrive. */
export const SCOPED_BROKEN = 'notes:broken';
/** A scope the scoped server grants with a token that is already expired and can't be renewed. */
export const SCOPED_EXPIRED = 'notes:expired';
/** The two headers of the two-header shape. */
export const APP_ID_HEADER = 'X-App-Id';
export const APP_SECRET_HEADER = 'X-App-Secret';
/** Where the token-elsewhere issuer's metadata says its tokens come from: a domain that is none of the API's, and serves nothing. */
export const FOREIGN_TOKEN_URL = 'https://tokens.gauntlet-elsewhere.example/oauth/token';
/** The issuer the iss-mismatch sign-in's authorization response names, which is not the one the sign-in started at. */
export const OTHER_ISSUER = 'https://issuer.gauntlet-other.example';
