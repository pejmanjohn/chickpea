import type { EngineEgressCall, EngineEgressResult } from '../../src/sandbox/native/engine-contract.ts';
import { outboundSink, recordOutbound } from '../../src/sandbox/native/outbound-log.ts';

// Exercise NativeEngine's log receiver with the in-process grant doubles.
export function withOutboundLogs(stub: { engineEgress(call: EngineEgressCall, local?: boolean): Promise<EngineEgressResult> }) {
  const id = 'a'.repeat(64);
  return {
    async recordDenied(engine: string, line: unknown) { recordOutbound(engine, id, line); },
    async engineEgress(call: EngineEgressCall, local?: boolean, engine?: string) {
      const reply = await stub.engineEgress(call, local);
      return engine ? { ...reply, sink: outboundSink(engine, id, reply.allow ? reply.timing : undefined) } : reply;
    },
  };
}
