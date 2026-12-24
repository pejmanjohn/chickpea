import { sha256HexNode } from '../security/digest.ts';

/** The census class, and the key prefix, of connection secrets in the encrypted realm. */
export const CONNECTION_SECRET_CREDENTIAL_CLASS = 'connection_secret';

const CREDENTIAL_REF = 'connection_[0-9a-f]{32}';
const OAUTH_RECORD = String.raw`oauth\.(?:client|pending|tokens)`;
/**
 * The settings keys that hold a connection secret, as connector-secrets.ts,
 * mcp-secrets.ts, mcp-oauth.ts, api-oauth.ts, eventSourceSecretKey and eventSourceOfferKey build them. An OAuth record
 * is one whether or not its reference names a credential. OAuth leases,
 * cleanup markers and policy rows hold none and stay plaintext.
 */
const CONNECTION_SECRET_KEYS: readonly RegExp[] = [
  /^connection-account\.[a-z0-9][a-z0-9_-]{0,127}\.(?:credential|key\.[1-4])$/,
  new RegExp(String.raw`^connector\.[^.]+\.credential\.${CREDENTIAL_REF}\.credential$`),
  new RegExp(String.raw`^mcp\.[^.]+\.credential\.${CREDENTIAL_REF}\.(?:bearer|header\..+)$`),
  new RegExp(String.raw`^(?:mcp|connector)\.[^.]+\.(?:credential\.${CREDENTIAL_REF}|[^.]+)\.${OAUTH_RECORD}$`),
  /^event_source\.[A-Za-z0-9_-]{1,200}\.(?:secret|offer)$/,
];

/** What an event trigger's sender signs with. The state store deletes it with the trigger (routines/store.ts). */
export function eventSourceSecretKey(triggerId: string): string {
  return `event_source.${triggerId}.secret`;
}

/**
 * What a sender that makes its own secret posted to the address, which anyone could have. Nothing is ever checked
 * against it. It goes once the trigger has a secret, and with the trigger.
 */
export function eventSourceOfferKey(triggerId: string): string {
  return `event_source.${triggerId}.offer`;
}

const CONNECTION_SECRET_CREDENTIAL_KEY = /^connection_secret\.([0-9a-f]{64})$/;

export function isConnectionSecretSettingKey(key: string): boolean {
  return CONNECTION_SECRET_KEYS.some((pattern) => pattern.test(key));
}

/** Binds an envelope to the exact settings key it was written for. */
export function connectionSecretContextId(settingKey: string): string {
  return sha256HexNode(settingKey);
}

/** The encrypted-realm key of a connection secret's settings key. */
export function connectionSecretCredentialKey(settingKey: string): string {
  return `${CONNECTION_SECRET_CREDENTIAL_CLASS}.${connectionSecretContextId(settingKey)}`;
}

/** The context ID an encrypted-realm key names, when it is a connection secret's. */
export function connectionSecretKeyContextId(credentialKey: string): string | undefined {
  return CONNECTION_SECRET_CREDENTIAL_KEY.exec(credentialKey)?.[1];
}
