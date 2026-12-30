import * as v from 'valibot';
import { sha256HexNode } from '../../security/digest.ts';
import { AntigravityCleanupFailure, runAntigravityTurn, type AcpChannel } from './acp.ts';
import type { IsolatedTurnAccess } from './isolated-runner.ts';
import { openReadCatalog } from './read-bridge.ts';
import { sessionCatalog } from './read-session.ts';
import { validTurnPrompt } from './turn-limits.ts';

const request = v.strictObject({
  message: v.pipe(v.string(), v.check(validTurnPrompt)),
  descriptor: v.unknown(),
});

function unavailable(): never {
  throw new Error('Isolated Antigravity turn unavailable.');
}

/** Run once in a fresh runtime. The supervisor binds the launcher and
 * connection to the same assignment, forwards revocation to signal and
 * confirms shutdown on every exit. Forward each authorize call to the
 * host, including the check immediately before the prompt. A successful
 * begin alone cannot establish continued permission to use the profile. */
export async function runIsolatedAntigravityTurn(
  input: unknown,
  access: IsolatedTurnAccess & { launch(signal: AbortSignal): Promise<AcpChannel> },
) {
  const { signal, authorize, exchange } = access;
  try {
    const parsed = v.safeParse(request, input);
    if (!parsed.success || signal.aborted) return unavailable();
    const { message, descriptor } = parsed.output;
    const catalog = sessionCatalog(descriptor, exchange);
    const digest = sha256HexNode(JSON.stringify([message, descriptor]));
    // A context-only session has no MCP server to perform the opening check.
    if (catalog.contextOnly && (await authorize() !== true || signal.aborted)) return unavailable();
    const read = catalog.contextOnly ? undefined : await openReadCatalog(catalog, { signal, authorize });
    let channel: AcpChannel;
    try {
      if (signal.aborted || await exchange({ version: 1, kind: 'begin', digest }, signal) !== true ||
          signal.aborted) return unavailable();
      channel = await access.launch(signal);
    } catch (error) {
      await read?.close();
      throw error;
    }
    const report = await runAntigravityTurn({ channel, signal, authorize, message, ...(read && { read }) });
    // With no bridge, ask the host once, after ACP has closed successfully.
    if (catalog.contextOnly && (signal.aborted ||
        await catalog.reviewWithoutRead?.(report.text, signal) !== true || signal.aborted)) return unavailable();
    return report;
  } catch (error) {
    if (error instanceof AntigravityCleanupFailure) throw error;
    return unavailable();
  }
}
