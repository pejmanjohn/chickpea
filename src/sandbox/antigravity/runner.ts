import type { WholeTurnRunner } from '../../slack/whole-turn-driver.ts';
import { runAntigravityTurn, type AcpChannel } from './acp.ts';
import { assignedRunner, type AntigravityAssignment } from './assignment.ts';
import { openReadBridge, openReadCatalog, type ApprovedRead, type ApprovedReadCatalog } from './read-bridge.ts';

interface Assignment extends AntigravityAssignment {
  launch(signal: AbortSignal): Promise<AcpChannel>;
}

type Reads = { read?: Omit<ApprovedRead, 'signal' | 'authorize'>; catalog?: never }
  | { catalog: ApprovedReadCatalog; read?: never };

function unavailable(): never {
  throw new Error('Antigravity execution unavailable.');
}

export function antigravityRunner(assignment: Assignment & Reads): WholeTurnRunner {
  return assignedRunner(assignment, async (message, signal, authorize) => {
    if (!await authorize()) unavailable();
    const read = assignment.catalog
      ? await openReadCatalog(assignment.catalog, { signal, authorize })
      : assignment.read && await openReadBridge({ ...assignment.read, signal, authorize });
    let channel: AcpChannel;
    try {
      if (!await authorize()) unavailable();
      channel = await assignment.launch(signal);
    } catch {
      await read?.close();
      return unavailable();
    }
    return runAntigravityTurn({ channel, message, signal, authorize, ...(read ? { read } : {}) });
  });
}
