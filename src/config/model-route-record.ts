import * as v from 'valibot';
import type { EngineId } from '../sandbox/native/engine-spec.ts';
import { PROVIDER_KEY_IDS } from './provider-key-ids.ts';
import type { Vendor } from './workspace-connection-record.ts';

export const payers = ['workspace-key', 'workspace-subscription', 'platform-credit', 'deployment-binding'] as const;
export type Payer = typeof payers[number];
type Harness = 'standard' | EngineId;
const registry: Record<Harness, {
  place: 'worker' | 'platform-container';
  custody: 'platform-at-send';
  accepts: Partial<Record<Payer, readonly string[]>>;
}> = {
  standard: { place: 'worker', custody: 'platform-at-send', accepts: {
    'workspace-key': PROVIDER_KEY_IDS, 'platform-credit': PROVIDER_KEY_IDS,
    'deployment-binding': ['cloudflare', 'cloudflare-workers-ai', 'local-stub'],
  } },
  'claude-code': { place: 'platform-container', custody: 'platform-at-send', accepts: { 'workspace-subscription': ['anthropic'] } },
  codex: { place: 'platform-container', custody: 'platform-at-send', accepts: { 'workspace-subscription': ['openai'] } },
};
export const defaults = Object.entries(registry).flatMap(([harness, entry]) =>
  Object.entries(entry.accepts).flatMap(([payer, providers]) => providers.map(provider => ({ provider, payer, harness }))));
const text = v.pipe(v.string(), v.nonEmpty());
export const row = v.strictObject({ provider: text, payer: v.picklist(payers), harness: v.picklist(['standard', 'claude-code', 'codex']) });

/** Validate the whole overlay before using any row. Registry checks are per pair. */
export function parseRouteOverlay(raw: unknown) {
  try {
    if (typeof raw === 'string') {
      const rows = v.parse(v.array(v.strictObject({ provider: text, payer: v.picklist(payers), harness: text })), JSON.parse(raw));
      const pairs = new Set(rows.map(r => r.provider + '/' + r.payer));
      if (pairs.size === rows.length) return rows;
    }
  } catch { /* Never log the operator's input. */ }
  throw new Error('Invalid CHICKPEA_MODEL_ROUTES. Expected a list of distinct provider and payer pairs with a harness.');
}

const binding = v.strictObject({
  installationId: text, workspaceId: text, ref: text, generation: text, selectionRevision: v.nullable(text), endpointPolicyId: text,
});
// null denies Worker keys, including for an unusable subscription. Only
// an affirmative implicit key selection may omit its connection binding.
const toolSelection = v.nullable(v.union([v.literal('implicit'), binding]));
const toolSelections = v.strictObject({
  version: v.literal(1), anthropic: toolSelection, openai: toolSelection,
});
export interface FrozenToolSelections extends v.InferOutput<typeof toolSelections> {}
export function parseToolSelections(value: unknown): FrozenToolSelections {
  return v.parse(toolSelections, value);
}

const schema = v.strictObject({
  ...row.entries, version: v.literal(1), tableRevision: text, modelsPolicyId: text, sendPolicyId: text,
  connection: v.exactOptional(binding), incarnation: v.exactOptional(text),
});
export type FrozenModelRoute = v.InferOutput<typeof schema>;
export function registered({ provider, payer, harness }: v.InferOutput<typeof row>) {
  return registry[harness].accepts[payer]?.includes(provider) === true;
}

export function parseModelRoute(value: unknown, model: string, engine?: EngineId) {
  const route = v.parse(schema, value);
  if (!registered(route) || route.modelsPolicyId !== route.provider + '.catalog.v1' ||
      route.sendPolicyId !== route.harness + '.v1' || route.tableRevision !== '1/' + route.provider + '/' + route.payer + '/' + route.harness ||
      route.provider !== model.split('/')[0] || route.harness !== (engine ?? 'standard') ||
      (route.payer === 'workspace-subscription' && !route.connection?.selectionRevision)) {
    throw new Error('Invalid model route.');
  }
  return route;
}

export function workspaceVendor(provider: string): provider is Vendor {
  return provider === 'anthropic' || provider === 'openai';
}
