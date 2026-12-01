import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';

import {
  FROZEN_MCP_SURFACE,
  NEXT_SURFACE_CLIENT_IDS,
  nextOnlyNameIn,
  type McpSurface,
} from '../src/management/mcp-v5/surface.ts';
import {
  canonical,
  canonicalJson,
  captureSurface,
  differences,
  resolvedForm,
  SURFACE_CLIENTS,
  surfaceFixture,
  type McpSurfaceSnapshot,
  type SurfaceClient,
  type SurfaceFixture,
} from './helpers/mcp-surface.ts';

/**
 * The freeze: a deployment that serves the frozen surface serves every
 * OpenAI and unknown client exactly what tests/fixtures/mcp-v5/directory-1.0.json
 * holds for it, byte for byte. That is the surface OpenAI's review of the
 * ChatGPT plugin 1.0.0 scanned. The fixture is never rewritten: a change
 * the frozen surface must not serve ships to next only (mcp-v5/surface.ts).
 * To see what changed, run this file with CHICKPEA_MCP_SURFACE_OUT=<a file
 * outside the repository>, which gets the fixture this commit would write.
 */
const FIXTURE = new URL('./fixtures/mcp-v5/directory-1.0.json', import.meta.url);
const ABOUT = 'The management MCP surface directory-1.0: what a deployment serving it serves each OpenAI and unknown client. Values of 1024 characters or more are under shared, by digest. Never rewritten; see tests/fixtures/mcp-v5/README.md.';

type Captured = Record<string, { client: SurfaceClient; surface: McpSurfaceSnapshot }>;

const captures = new Map<string, Promise<Captured>>();

/** Each client's snapshot from a deployment that serves `deployment`, taken once per file. */
function captured(deployment: McpSurface, onFrozen: SurfaceClient['onFrozen']): Promise<Captured> {
  const key = `${deployment} ${onFrozen}`;
  let snapshots = captures.get(key);
  if (!snapshots) {
    snapshots = (async () => {
      const taken: Captured = {};
      for (const [name, client] of Object.entries(SURFACE_CLIENTS)) {
        if (client.onFrozen === onFrozen) taken[name] = { client, surface: await captureSurface(client, { surface: deployment }) };
      }
      return taken;
    })();
    captures.set(key, snapshots);
  }
  return snapshots;
}

/** Where each client's snapshot differs from the stored fixture, a few lines per client. */
function explain(stored: string, snapshots: Captured): string {
  const fixture = JSON.parse(stored) as SurfaceFixture;
  const lines: string[] = [];
  for (const name of new Set([...Object.keys(fixture.clients), ...Object.keys(snapshots)])) {
    const kept = fixture.clients[name];
    const expected = kept ? resolvedForm(kept, fixture.shared) : undefined;
    const actual = snapshots[name] ? canonical(snapshots[name]) : undefined;
    for (const line of differences(expected, actual, 6)) lines.push(`${name}: ${line}`);
  }
  return lines.slice(0, 40).join('\n');
}

async function assertMatchesFixture(snapshots: Captured, what: string): Promise<void> {
  const built = canonicalJson(surfaceFixture(ABOUT, snapshots));
  const out = process.env.CHICKPEA_MCP_SURFACE_OUT;
  if (out) await writeFile(out, built);
  const stored = await readFile(FIXTURE, 'utf8');
  if (built === stored) return;
  assert.fail(`${what} differs from directory-1.0. Ship the change to next only (src/management/mcp-v5/surface.ts) ` +
    `instead of changing the frozen surface:\n${explain(stored, snapshots)}`);
}

test('a frozen deployment serves every OpenAI and unknown client the directory-1.0 surface, byte for byte', async () => {
  await assertMatchesFixture(await captured(FROZEN_MCP_SURFACE, 'frozen'), 'What a frozen deployment serves');
});

test('every card host gets one listing and guide, and every other client another', async () => {
  const snapshots = Object.values(await captured(FROZEN_MCP_SURFACE, 'frozen'));
  const audience = (cardHost: boolean) => new Set(snapshots.filter(({ client }) => client.cardHost === cardHost)
    .map(({ surface }) => JSON.stringify(canonical({ tools: surface.tools, guide: guideBodies(surface) }))));
  assert.equal(audience(true).size, 1, 'card hosts differ from one another');
  assert.equal(audience(false).size, 1, 'coding agents differ from one another');
  assert.notDeepEqual([...audience(true)], [...audience(false)], 'a card host gets its own listing and guide');
});

/** The guide as a tool result carries it, without what each protocol revision stamps around it. */
function guideBodies(surface: McpSurfaceSnapshot): unknown {
  return Object.fromEntries(Object.entries(surface.guide).map(([topic, result]) => {
    const { content, structuredContent } = result as { content: unknown; structuredContent: unknown };
    return [topic, { content, structuredContent }];
  }));
}

test('nothing the frozen surface serves names a next-only tool or field', async () => {
  for (const [name, { surface }] of Object.entries(await captured(FROZEN_MCP_SURFACE, 'frozen'))) {
    assert.equal(nextOnlyNameIn(JSON.stringify(surface)), undefined, name);
  }
});

test('an Anthropic client gets next from a frozen deployment, and only an Anthropic client does', async () => {
  const anthropic = Object.values(SURFACE_CLIENTS).filter(({ onFrozen }) => onFrozen === 'next').map(({ clientId }) => clientId);
  assert.deepEqual([...NEXT_SURFACE_CLIENT_IDS].sort(), [...new Set(anthropic)].sort());
  const onFrozen = await captured(FROZEN_MCP_SURFACE, 'next');
  const onNext = await captured('next', 'next');
  for (const name of Object.keys(onNext)) {
    assert.deepEqual(canonical(onFrozen[name]!.surface), canonical(onNext[name]!.surface), name);
  }
});

// Nothing is next-only yet, so next serves the frozen surface too. The first
// change marked next-only makes this fail: delete this test in that change.
test('until a change is marked next-only, a next deployment serves the same surface', async () => {
  await assertMatchesFixture(await captured('next', 'frozen'), 'What a next deployment serves');
});
