/**
 * Operator-supplied Worker secrets for a guarded deployment.
 *
 * A QA lane sometimes needs a provider credential that the product reads from
 * the environment, for example BROWSERBASE_API_KEY. Uploading it with the
 * Wrangler secret command outside the wrapper creates a new live Worker
 * version behind the lane registry's back, and every later guarded deploy and
 * attestation then refuses with a serving-version mismatch. Carrying the
 * secret inside the wrapper's own `--secrets-file` keeps one version per
 * deploy, so the receipt and the live Worker stay identical.
 *
 * The file is an owner-only JSON object of string values in an owner-only
 * directory. Names are plain environment identifiers. The wrapper's managed
 * authority names cannot be overridden here.
 */
import { isAbsolute } from 'node:path';

import { readPrivateJson } from './upgrade-receipt.mjs';

export const OPERATOR_SECRETS_ENV = 'CHICKPEA_DEPLOY_SECRETS_FILE';

const NAME = /^[A-Z][A-Z0-9_]*$/;
const MAX_SECRETS = 32;
const MAX_VALUE_LENGTH = 4096;
const RESERVED_PREFIXES = ['CHICKPEA_'];

export const ringPrefix = 'CHICKPEA_CREDENTIAL_KEY_';
export const currentSlot = ringPrefix + 'CURRENT_ID';
export const ringSlot = /^CHICKPEA_CREDENTIAL_KEY_[A-Z0-9][A-Z0-9_]{0,63}$/;

export const memberSlot = /^CHICKPEA_CREDENTIAL_KEY_ENGINE_[A-Z0-9_]{1,57}$/;
export const codexSwitch = 'CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED';
export const operatorSwitch = 'CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED';
export const memberSelector = 'CHICKPEA_ENGINE_MEMBER_KEY_ID';

export function engineMode(env) {
  const operator = env[OPERATOR_SECRETS_ENV] ? readOperatorSecretsFile(env[OPERATOR_SECRETS_ENV], { existingSlots: new Set() }) : {};
  const slot = Object.keys(operator).find(name => memberSlot.test(name));
  const pays = env[operatorSwitch] === 'on';
  const codexPays = env[codexSwitch] === 'on';
  if (slot && (pays || codexPays)) throw new Error('Operator funding and member credentials are mutually exclusive.');
  return { pays, codexPays, slot, id: slot?.slice(ringPrefix.length).toLowerCase(), material: operator[slot] };
}

export function readOperatorSecretsFile(filePath, { existingSlots } = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new Error(`${OPERATOR_SECRETS_ENV} must be an absolute path to an owner-only JSON file.`);
  }
  if (!isAbsolute(filePath)) {
    throw new Error(`${OPERATOR_SECRETS_ENV} must be an absolute path.`);
  }
  // Both the file and its directory must be private and owner-controlled.
  const parsed = readPrivateJson(filePath, { label: OPERATOR_SECRETS_ENV });
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${OPERATOR_SECRETS_ENV} must contain one JSON object of string values.`);
  }
  const entries = Object.entries(parsed);
  if (entries.length === 0) throw new Error(`${OPERATOR_SECRETS_ENV} names no secrets.`);
  if (entries.length > MAX_SECRETS) throw new Error(`${OPERATOR_SECRETS_ENV} names too many secrets.`);
  const secrets = {};
  const ring = existingSlots && entries.filter(([name]) => name.startsWith(ringPrefix));
  if (ring?.length) {
    const [[name, value]] = ring;
    if (ring.length !== 1 || !memberSlot.test(name) || typeof value !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(value) || Buffer.from(value, 'base64url').toString('base64url') !== value) {
      throw new Error('Invalid Worker credential ring. Supply one dedicated member slot.');
    }
    // A lane can add a fresh member-only slot without moving the ordinary selector. Existing material is write-only
    // at the provider and can never be compared or safely replaced here.
    if (!existingSlots.has(name)) secrets[name] = value;
  }
  for (const [name, value] of entries) {
    if (existingSlots && name.startsWith(ringPrefix)) continue;
    if (name.startsWith(ringPrefix)) throw new Error('Worker credential slots are managed by the deployment wrapper.');
    if (!NAME.test(name)) throw new Error(`${OPERATOR_SECRETS_ENV}: "${name}" is not a valid secret name.`);
    if (name === 'NATIVE_ENGINE_CLAUDE_TOKEN' || name === 'NATIVE_ENGINE_CODEX_AUTH' || name === 'ENGINE' || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      throw new Error(`${OPERATOR_SECRETS_ENV}: "${name}" is managed by the deployment wrapper and cannot be supplied here.`);
    }
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_VALUE_LENGTH) {
      throw new Error(`${OPERATOR_SECRETS_ENV}: "${name}" must be a non-empty string.`);
    }
    secrets[name] = value;
  }
  return secrets;
}

/** Merge wrapper-generated secrets with operator secrets; the wrapper's win. */
export function mergeDeploymentSecrets(generated, operator) {
  const merged = { ...(operator ?? {}) };
  for (const [name, value] of Object.entries(generated ?? {})) merged[name] = value;
  return merged;
}
