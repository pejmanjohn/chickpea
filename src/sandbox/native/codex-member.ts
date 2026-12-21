import { loadWorkerCredentialKeyring } from '../../slack/worker-credential-keyring.ts';

// Check names only. Credential getters may run only at the authorized send.
export function codexOperatorConfigured(env: { CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED?: string }) {
  return env.CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED === 'on' &&
    Object.hasOwn(env, 'NATIVE_ENGINE_CODEX_AUTH') && !Object.hasOwn(env, 'CHICKPEA_ENGINE_MEMBER_KEY_ID') &&
    !Object.getOwnPropertyNames(env).some(key => key.startsWith('CHICKPEA_CREDENTIAL_KEY_'));
}

// Routing and launch admission check binding names. Readiness also loads and
// validates the companion's single key and compares its current ID with main's
// selector. It neither compares key bytes across Workers nor opens an envelope.
export function codexMemberConfigured(env: object) {
  const slots = Object.getOwnPropertyNames(env).filter(name => name.startsWith('CHICKPEA_CREDENTIAL_KEY_'));
  return slots.length === 2 && slots.includes('CHICKPEA_CREDENTIAL_KEY_CURRENT_ID') &&
    slots.some(name => /^CHICKPEA_CREDENTIAL_KEY_ENGINE_[A-Z0-9_]{1,57}$/.test(name)) &&
    !['NATIVE_ENGINE_CODEX_AUTH', 'CHICKPEA_ENGINE_MEMBER_KEY_ID', 'CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED',
      'CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED'].some(key => Object.hasOwn(env, key));
}

export function codexMemberRing(env: object) {
  if (!codexMemberConfigured(env)) throw new Error('Invalid engine arrangement.');
  return loadWorkerCredentialKeyring(env as Parameters<typeof loadWorkerCredentialKeyring>[0]);
}
