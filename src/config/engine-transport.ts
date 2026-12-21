import { loadCredentialKeyring } from '../slack/credential-keyring.ts';
import { decryptSlackSecretEnvelope, encryptSlackSecretEnvelope } from '../slack/secret-envelope.ts';
import { transportContext, transportProof, transportRing } from './engine-transport-keys.ts';
import { bindingDigest, type ClaimSource, type PictureSource } from '../sandbox/native/engine-source-contract.ts';
import { deploymentServesManyInstallations } from './installation-scope.ts';
import { readWorkspaceConnection, workspaceRing, workspaceSealContext, type ConnectionBinding, type ConnectionStore } from './workspace-connection-record.ts';

// State owner only. Recheck the frozen authority on both sides of asynchronous cryptography.
export function issueSource(store: ConnectionStore, expected: ConnectionBinding): Promise<ClaimSource>;
export function issueSource(store: ConnectionStore, expected: ConnectionBinding, requestDigest: string): Promise<PictureSource>;
export async function issueSource(store: ConnectionStore, expected: ConnectionBinding, requestDigest?: string): Promise<ClaimSource | PictureSource> {
  const picture = requestDigest === undefined ? undefined : { requestDigest, permit: crypto.randomUUID() };
  const { vendor, installationId, workspaceId, ref, generation, revision: selectionRevision, accessRevision: revision } = expected;
  if (deploymentServesManyInstallations(store.env) || expected.method !== 'subscription' ||
      !selectionRevision || !generation || !revision || !ref) throw new Error('invalid_engine_binding');
  const transport = transportRing(store.env);
  const read = () => readWorkspaceConnection(store, vendor, expected);
  const current = read();
  if (!current.usable || !current.envelope) throw new Error('invalid_engine_binding');
  const fields = await decryptSlackSecretEnvelope(workspaceRing(loadCredentialKeyring(store.env), 'access', store.env),
    workspaceSealContext(current, 'access', generation, revision), current.envelope);
  const expiresAt = current.expiresAt ?? null;
  if (expiresAt === null ? !fields.token || Object.keys(fields).length !== 1 :
    !fields.accountId || !fields.accessToken || fields.expiresAt !== String(expiresAt) || Object.keys(fields).length !== 3) {
    throw new Error('invalid_engine_access');
  }
  const identity = { installationId, workspaceId, provider: vendor, ref, generation, revision, selectionRevision };
  const accessEnvelope = await encryptSlackSecretEnvelope(transport, transportContext(identity, picture), fields);
  const live = read();
  if (!live.usable || !live.envelope || live.envelope.ciphertext !== current.envelope.ciphertext ||
      live.envelope.nonce !== current.envelope.nonce || live.expiresAt !== current.expiresAt) throw new Error('invalid_engine_binding');
  const source = { version: 1, source: 'workspace-subscription', ...identity,
    accessEnvelope: { ...accessEnvelope, keyId: 'transport_v1' }, bindingDigest: bindingDigest(identity),
    expiresAt, authorizedAt: Date.now() } as const;
  if (picture) {
    if (vendor !== 'openai' || !expiresAt) throw new Error('invalid_engine_binding');
    const scoped = { ...source, ...picture, source: 'workspace-picture-v1', provider: vendor, expiresAt } as const;
    return { ...scoped, proof: transportProof(transport, scoped) };
  }
  return { ...source, proof: transportProof(transport, source) };
}
