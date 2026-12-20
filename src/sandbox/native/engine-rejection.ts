import { sha256HexNode } from '../../security/digest.ts';
import type { EngineMember } from './engine-contract.ts';

// A receipt can identify the rejected seal without retaining any of its fields.
export function rejectionId({ scope, contextId, revision }: Pick<EngineMember, 'scope' | 'contextId' | 'revision'>) {
  return sha256HexNode(JSON.stringify([scope.installationId, scope.membershipId, scope.engine, contextId, revision]));
}
