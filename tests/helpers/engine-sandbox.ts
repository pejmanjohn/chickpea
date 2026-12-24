import { transportProof, transportRing } from '../../src/config/engine-transport-keys.ts';
import { transport } from '../fixtures/workspace-source.ts';
import { fixtureLauncher } from '../fixtures/claude-code/launcher.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import type { JsonObject } from '@earendil-works/pi-ai';
import { MCP_ACCOUNT, MCP_TOOLS } from './test-run-lane.ts';
import type { Fetcher } from '@cloudflare/workers-types';

import { EngineTiming } from '../../src/sandbox/native/engine-timing.ts';
import { EngineMemory, availableOwner } from '../fixtures/engine-storage.ts';
import { EngineStore } from '../../src/sandbox/native/engine-store.ts';
import { EngineState, type EngineContainer } from '../../src/sandbox/native/engine-container.ts';
import { engineSandboxId } from '../../src/sandbox/native/engine-config.ts';
import { prepareExecution, engineDaemon, type DaemonInput, type DaemonOutput } from '../../src/sandbox/native/daemon.ts';
import { ENGINE_DAEMON_PORT, ENGINE_KEY_HEADER } from '../../src/sandbox/native/daemon-protocol.ts';
import type { EngineLinkCall, EngineRecord, EngineReport } from '../../src/sandbox/native/engine-contract.ts';
import { type EngineSandbox } from '../../src/sandbox/native/engine-host.ts';
const FAKE_CLI = fileURLToPath(new URL('../fixtures/claude-code/fake-cli.mjs', import.meta.url));
const MODEL_ID = 'claude-sonnet-5-5';
const READ = `mcp__${MCP_ACCOUNT}__${MCP_TOOLS.read}`;
export const PARAGRAPH = [
  'Start by checking the shipping label against the order, including the apartment number and postal code.',
  'If the address is correct, look up the tracking number on the carrier’s site and check when the package was last scanned.',
  'A scan at the local depot means the parcel is still with the carrier. A delivery scan usually includes a photo or a short note.',
  'That detail can tell you whether the driver left it at another entrance or with a neighbor.',
].join(' ');
export const ENDING = 'If you still cannot find the parcel, contact the carrier with your tracking number.';
interface ScriptCall { name: string; args: JsonObject }
interface Launch {
  mode: string;
  placeholder: string;
  digest?: string;
  spent?: number;
  grantLaunches?: number;
  previousAllowed?: boolean;
  resultReads?: string[];
  frames(): { method: string; params: { dynamicTools: { name: string; description: string; inputSchema: object }[]; effort?: string; baseInstructions: string; developerInstructions: string; input: { text: string }[] } }[];
  report(): {
    pid: number;
    effort?: string;
    argv: string[];
    refreshed?: string[];
    resume?: { path: string; lines: { message: { role: string; content: unknown } }[] };
    calls: { result: { isError?: boolean; content: { text: string }[] } }[];
    followUps?: string[]; stdin: string; systemPrompt: string; allowed: string[]; listed: string[]; env: Record<string, string>; helper?: number;
  };
}

/** One engine object and container per turn, sharing the fake model server. */
export async function engineSandboxStandIn(enabled: () => boolean, installationId?: string) {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-engine-stand-in-'));
  const closed = new AbortController();
  const seen = {
    render: undefined as import('../../src/sandbox/native/daemon.ts').DaemonOptions['render'],
    refuseCatalog: undefined as ((state: EngineState, placeholder: string) => Promise<void>) | undefined,
    limit: false, elapsed: 0,
    noMedia: false, oldRelay: false, oldDaemon: false as boolean | 'claude-only', pictureResults: 0,
    viewed: [] as { type: string; text?: string; data?: string; mimeType?: string }[][],
    stopped: 0, erased: 0, destroyed: 0, returned: 0,
    interrupt: undefined as ((point: string) => Promise<void>) | undefined,
    pressStop: undefined as (() => void) | undefined,
    early: '' as '' | 'baseline' | 'runner' | 'flue' | 'miss' | 'older' | 'missing' | 'held' | 'retry' | 'expired' | 'dynamic',
    events: [] as string[], worker: false,
    stage: 0, requested: 0, spends: 0, released: 0, consumers: new Set<string>(), starts: 0,
    lose: '', drift: undefined as keyof import('../../src/agents/submission-digest.ts').Digests | undefined,
    parkNext: false, callsBeforeSpend: [] as string[],
    link: [] as string[], launches: [] as Launch[], reports: [] as EngineReport[],
    /** Called once a poll has answered after the report of a request that never finished was stored. */
    onWaiting: undefined as (() => void) | undefined,
    /** The next launch's fake CLI mode. */
    mode: 'answer',
    toolResults: [] as string[],
    catalogs: [] as string[][],
    repair: undefined as ScriptCall[] | undefined,
    script: undefined as { calls: ScriptCall[]; reply: string; wholeTurn?: boolean; receipt?: string } | undefined,
    continueAnswer: undefined as Promise<void> | undefined,
    continueTool: undefined as Promise<void> | undefined,
  };
  function createInstance(ref: string) {
    const storage = new EngineMemory();
    let daemon: { handle(input: DaemonInput): Promise<DaemonOutput> } | undefined;
    let stopSession: DaemonInput | undefined;
    let labels: Record<string, string> = {};
    const image = 'test@sha256:' + 'a'.repeat(64);
    const container: EngineContainer = {
      images: { engine: image },
      get running() { return daemon !== undefined; },
      async inspect() { return daemon || (seen.lose === 'cleanup' && seen.destroyed) ? { image, labels } : null; },
      async interceptAllOutboundHttp() {},
      async interceptOutboundHttps() {},
      async setInactivityTimeout() {},
      getTcpPort(port) {
        return { async fetch(request) {
          assert.equal(port, ENGINE_DAEMON_PORT);
          if (!daemon) throw new TypeError('connection refused');
          if (request.url.endsWith('/page')) {
            const binding = request.headers.get('x-chickpea-pdf-page')!;
            const output = await daemon.handle({ method: 'POST', path: '/page', key: request.headers.get(ENGINE_KEY_HEADER)!,
              body: binding, pdf: new Uint8Array(await request.arrayBuffer()), signal: request.signal });
            return new Response(output.jpeg ? Uint8Array.from(output.jpeg) : null, { status: output.status,
              headers: { 'content-type': 'image/jpeg', 'x-chickpea-pdf-page': binding } });
          }
          const body = await request.text();
          const message = JSON.parse(body);
          const kind = message.request?.command?.kind;
          if (kind === 'start') {
            const { job } = message.request;
            stopSession = {
              method: 'POST', path: '/link', key: request.headers.get(ENGINE_KEY_HEADER)!,
              body: JSON.stringify({ v: message.v, kind: 'command', holdMs: 0, request: { job, command: { kind: 'stop' } } }),
            };
          }
          // The interrupted request never finishes. Return a real poll promptly
          // so the test can observe its started report and deliver Stop.
          const shortPoll = kind === 'poll' && (seen.mode === 'stop-mid-read' || seen.mode === 'stop-stream');
          if (kind === 'poll' || kind === 'result') await seen.interrupt?.(kind);
          const output = await daemon.handle({
            method: request.method, path: new URL(request.url).pathname,
            key: request.headers.get(ENGINE_KEY_HEADER) ?? undefined,
            body: shortPoll ? JSON.stringify({ ...message, holdMs: 10 }) : body,
          });
          if (kind === 'erase' || kind === 'stop') stopSession = undefined;
          if (kind === 'erase' && seen.lose === 'cleanup') throw new Error('Lost daemon reply.');
          return output.body === undefined
            ? new Response(null, { status: output.status })
            : Response.json(output.body, { status: output.status,
              headers: seen.oldDaemon === true ? {} : {
                ...(seen.render ? { 'x-chickpea-pdf-page': '1' } : {}),
                'x-chickpea-image-bytes': '8388608', ...(!seen.oldDaemon ? { 'x-chickpea-codex-image-bytes': '8388608', 'x-chickpea-thread-history': '1', 'x-chickpea-follow-up': 'codex claude-code' } : {}),
              } });
        } };
      },
      start(options) {
        labels = options.labels;
        const timing = new EngineTiming();
        daemon = { handle: engineDaemon({
          timing, ...(seen.render ? { render: seen.render } : {}),
          boot: randomUUID(), preparation: options.env.CHICKPEA_ENGINE_PREPARE, key: options.env.CHICKPEA_ENGINE_KEY!,
          async execution(launch, entry) {
            const home = mkdtempSync(join(directory, 'launch-'));
            const reportFile = join(home, 'report.json');
            const binary = join(home, 'claude');
            const { mode } = seen;
            if (mode === 'script' || mode === 'picture-script') {
              const { script } = seen;
              const skip = script?.wholeTurn && launch.restore?.length;
              writeFileSync(reportFile + '.script', JSON.stringify(skip && script ? { ...script, calls: script.calls.slice(skip) } : script));
            }
            if (entry.driver.id === 'codex') {
              const fake = fileURLToPath(new URL('../fixtures/codex/app-server.mjs', import.meta.url));
              writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${fake}' 'slack-${mode}' '${reportFile}' '${fixtureMessagesUrl}/v1/messages' "$@"\n`);
            } else writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_CLI}' '${mode}' '${reportFile}' '${READ}' "$@"\n`);
            chmodSync(binary, 0o755);
            seen.launches.push({
              mode, placeholder: launch.placeholder,
              frames: () => readFileSync(reportFile, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
              report: () => JSON.parse(readFileSync(reportFile, 'utf8')),
            });
            const execution = await prepareExecution({
              timing, ...launch, ...fixtureLauncher, signal: closed.signal, sweep: () => true, fixtureMessagesUrl, binary, home: join(home, 'home'), uid: process.getuid!(), gid: process.getgid!(),
              caFile: '/etc/cloudflare/certs/cloudflare-containers-ca.crt',
            }, entry);
            return {
              ...execution,
              async stop() { seen.stopped++; return execution.stop(); },
              async erase() { seen.erased++; return execution.erase(); },
            };
          },
        }) };
      },
      async destroy() {
        // Expiry can destroy the container without an explicit Stop. Its
        // in-process daemon would otherwise keep the worker and CLI alive.
        seen.destroyed++;
        if (stopSession) await daemon?.handle(stopSession);
        stopSession = undefined;
        daemon = undefined;
      },
    };
    const state = new EngineState({
      fullSeat: () => !!seen.early, owner: () => ({ ...availableOwner, async release() { seen.returned++; } }), cap: () => 4,
      allowed: target => enabled() && engineSandboxId(target.turnJobId, installationId) === ref, store: new EngineStore(storage, installationId), container, now: () => Date.now() + seen.elapsed,
      until: Date.now() + 3_600_000, wait: async () => {}, outbound: () => ({} as Fetcher),
    });

    async function modelRequest(placeholder: string, model: string) {
      if (seen.refuseCatalog) {
        await seen.refuseCatalog(state, placeholder);
        return;
      }
      const installation = installationId ? { installationId } : {};
      const checked = await state.egress({ op: 'check', placeholder, ...installation }, false);
      if (!checked.allow || !checked.deploymentId || !checked.seal || !checked.bindingDigest) return;
      const scope = { deploymentId: checked.deploymentId, seal: checked.seal, bindingDigest: checked.bindingDigest, ...installation };
      const spent = await state.egress({ op: 'spend', placeholder, model, seq: checked.seq, ...scope });
      if (!spent.allow) return;
      if (seen.early) seen.events.push('request');
      seen.requested ||= performance.now();
      seen.spends++;
      const { seq } = spent;
      const launch = seen.launches.find(item => item.placeholder === placeholder)!;
      const digest = grant()!.catalog?.digest;
      if (digest) launch.digest = digest;
      launch.spent = grant()!.spent;
      launch.grantLaunches = grant()!.launches;
      const request = seen.reports.length + 1;
      const cut = (launch.mode === 'host' && !!seen.interrupt) || (launch.mode === 'stop-mid-read' || launch.mode === 'stop-stream') && seq > 1;
      const report: EngineReport = {
        seq, responseId: `msg_stand_in_${request}`, state: cut ? 'started' : 'final',
        usage: { input: 1_000 + request, output: cut ? 0 : 20 + request, cacheRead: 300, cacheWrite: 40 },
      };
      const first = seen.script?.calls[0];
      const reason = seen.mode === 'host-cut' || seen.mode === 'declared-cut' ? 'max_tokens' : first?.name === '$ENDING' ? first.args.reason : undefined;
      if (seq === (seen.mode === 'declared-cut' ? 3 : 1) && reason) report.ending = {
        stop: reason === 'max_tokens' ? reason : 'end_turn',
        blocks: reason === 'thinking' ? ['thinking'] : reason === 'max_tokens' ? ['text'] : [],
      };
      if (seen.limit) Object.assign(report, { state: 'unknown', responseId: '',
        refusal: { v: 1, kind: 'plan_limit' }, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
      const recorded = await state.egress({ op: 'report', placeholder, report, ...scope });
      if (!recorded.allow || recorded.seq !== seq) return;
      seen.reports.push(report);
      return report;
    }

    function grant() {
      const slot = (storage.value as EngineRecord | undefined)?.slot;
      return slot && 'grant' in slot ? slot.grant : undefined;
    }

    const sandbox: EngineSandbox = {
      async engineLink(call: EngineLinkCall) {
        const command = call.op === 'exchange' ? call.request.command : undefined;
        if (call.op === 'prepare' && call.probe && seen.early && seen.early !== 'miss') {
          assert.ok((await state.link({ op: 'prepare', deploymentId: call.deploymentId!, turn: call.turn, engine: call.engine, readyBy: Date.now() + 15_000 })).ok);
        }
        if (call.op === 'claim' && call.attachBy && !call.consumer && seen.early === 'flue') {
          while (!grant()?.consumer && Date.now() < call.attachBy) await new Promise(resolve => setTimeout(resolve, 2));
        }
        if (seen.parkNext && call.op === 'claim') {
          seen.parkNext = false;
          const parked = await state.link({ op: 'prepare', deploymentId: call.deploymentId!, turn: call.turn, engine: call.turn.engine ?? 'claude-code', readyBy: Date.now() + 15_000 });
          assert.ok(parked.ok);
          assert.equal(grant(), undefined);
          if (call.turn.engine !== 'codex') assert.equal(seen.launches.at(-1)!.report().stdin, undefined);
          seen.callsBeforeSpend = [];
        }
        if (!grant()?.spent) seen.callsBeforeSpend.push(command?.kind ?? call.op);
        if (command?.kind !== 'poll') seen.link.push(command?.kind ?? call.op);
        if (seen.mode === 'script') {
          if (command?.kind === 'result') seen.toolResults.push(command.output);
          if (call.op === 'claim') {
            seen.catalogs.push(call.request.command.turn.reads.map(t => t.name));
            if (call.restoredFileCheck && seen.repair) seen.script = { calls: seen.repair, reply: 'OK' };
          }
        }
        if (command?.kind === 'result' && command.reads) {
          seen.launches.at(-1)!.resultReads = command.reads.map(({ name }) => name);
        }
        if (seen.mode === 'late-spend' && command?.kind === 'result' && command.seq === 4) {
          await modelRequest(seen.launches.at(-1)!.placeholder, MODEL_ID);
        }
        if (command?.kind === 'result' && command.images) seen.pictureResults++;
        // Keep the simulated state-owner clock aligned with the companion during long tools.
        if (seen.elapsed && 'source' in call && call.source) {
          const source = { ...call.source, authorizedAt: call.source.authorizedAt + seen.elapsed };
          call = { ...call, source: { ...source, proof: transportProof(transportRing(transport), source) } };
        }
        const result = await state.link(call);
        if (call.op === 'prepare' && seen.oldRelay && result.ok) Reflect.deleteProperty(result, 'history');
        if (call.op === 'claim' && seen.noMedia && result.ok) delete result.media;
        if (call.op === 'release' && result.ok && seen.lose === 'dispatch') {
          seen.lose = 'released';
          throw new Error('lost release reply');
        }
        if (result.ok && (result.released || call.op === 'release' && !call.unclaimedOnly)) seen.released++;
        if (call.op === 'claim' && call.attachBy && result.ok) {
          if (call.consumer) seen.consumers.add(call.consumer);
          if (call.consumer && seen.lose === 'stop-attached') {
            seen.pressStop!();
            throw new Error('Engine closed after Stop');
          }
          if (seen.lose === (call.consumer ? 'attach' : 'start')) {
            seen.lose = '';
            throw Object.assign(new Error('lost response'), { retryable: true });
          }
        }
        if (call.op === 'claim' && call.replaces && result.ok) {
          const previous = seen.launches.at(-2)!;
          seen.launches.at(-1)!.previousAllowed = (await state.egress({ op: 'check', placeholder: previous.placeholder,
            })).allow;
        }
        if (command?.kind === 'poll' && result.ok && result.report?.state === 'started') seen.onWaiting?.();
        return result;
      },
    };
    return { sandbox, modelRequest, grant };
  }

  const instances = new Map<string, ReturnType<typeof createInstance>>();
  const messages = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/messages') return res.writeHead(404).end();
    const body = await json(req) as { placeholder: string; model: string; viewed?: typeof seen.viewed[number] };
    const instance = [...instances.values()].find(item => item.grant()?.placeholder === body.placeholder);
    const report = await instance?.modelRequest(body.placeholder, body.model);
    if (!report) return res.writeHead(403).end();
    if (seen.limit) return res.writeHead(429).end();
    if (body.viewed) {
      seen.viewed.push(body.viewed);
      return res.end(body.viewed[1]?.type === 'image' ? 'Purple.' : 'No picture.');
    }
    if (seen.continueAnswer && (seen.mode.startsWith('host') ? report.seq === 1 : report.seq > 1)) {
      res.write(JSON.stringify(PARAGRAPH + '\n\n') + '\n');
      await seen.continueAnswer;
      if (res.destroyed) return;
      res.write(JSON.stringify(ENDING + (seen.continueTool ? '\n' : '')) + '\n');
      if (seen.continueTool) await seen.continueTool;
    }
    res.end();
  });
  messages.listen(0, '127.0.0.1');
  await once(messages, 'listening');
  const address = messages.address();
  assert.ok(address && typeof address === 'object');
  const fixtureMessagesUrl = `http://127.0.0.1:${address.port}`;

  return {
    seen,
    forTurn(name: string) {
      if (!instances.has(name)) instances.set(name, createInstance(name));
      return instances.get(name)!.sandbox;
    },
    grant: () => [...instances.values()].map(item => item.grant()).find(Boolean),
    hosted: () => instances.size > 0,
    close() {
      // Claimed processes detach this signal. Dispose unclaimed spares now instead of at their 15 s expiry.
      closed.abort();
      messages.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
