import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { z } from 'zod';

import { REMOVED_PROMPT_NAMES, REMOVED_RESOURCE_URIS, REMOVED_TOOL_NAMES } from '../src/management/mcp-v5/removed-v4.ts';
import { changeResultOutput } from '../src/management/mcp-v5/schemas.ts';
import { FROZEN_MCP_SURFACE } from '../src/management/mcp-v5/surface.ts';
import { FIVE_ZERO_TOOLS, servedTool, servedToolNames } from '../src/management/mcp-v5/tools.ts';

// The install guides tell the installing coding agent which management MCP
// tools to call once it is connected. v0.1.44 shipped them naming tools that
// contract 5.0 removed, because their tests pinned the old names. These
// checks take the names from the server's own lists instead, so a tool the
// server stops serving fails here rather than in someone's install.

const GUIDES = ['INSTALL_CHICKPEA_CLOUDFLARE.md', 'INSTALL_CHICKPEA_NODE.md'] as const;
const CONNECT_HEADING = /^## (?:8\. )?Connect this coding agent$/m;
const TEAMMATE_HEADING = /^## (?:9\. )?Create the first teammate$/m;

const frozen = new Set<string>(servedToolNames(FROZEN_MCP_SURFACE));
/** A guide serves every deployment, frozen or next, so it names only tools both serve. */
const BOTH_SURFACES = new Set<string>(servedToolNames('next').filter((name) => frozen.has(name)));
const GONE_TOOLS = REMOVED_TOOL_NAMES.filter((name) => !(name in FIVE_ZERO_TOOLS));
const CREATE_STATUSES = new Set<string>(changeResultOutput.shape.status.options);

async function guide(file: string): Promise<string> {
  return readFile(new URL(`../${file}`, import.meta.url), 'utf8');
}

/** One `## ` section: from its heading to the next `## ` heading. */
function section(text: string, heading: RegExp): string {
  const start = text.search(heading);
  assert.ok(start >= 0, `section heading ${heading}`);
  const rest = text.slice(start + 1);
  const next = rest.search(/^## /m);
  return next >= 0 ? text.slice(start, start + 1 + next) : text.slice(start);
}

function spans(text: string): string[] {
  return [...text.matchAll(/`([^`\n]+)`/g)].map(([, span]) => span!);
}

/** Whether a dotted path such as agent.links.admin names a field of the schema. */
function fieldOf(schema: z.ZodType, path: readonly string[]): boolean {
  let at: z.ZodType = schema;
  for (const key of path) {
    while (at instanceof z.ZodOptional) at = at.unwrap() as z.ZodType;
    if (!(at instanceof z.ZodObject)) return false;
    const next = (at.shape as Record<string, z.ZodType | undefined>)[key];
    if (!next) return false;
    at = next;
  }
  return true;
}

test('create_agent returns the change result these checks read its fields from', () => {
  for (const surface of ['next', FROZEN_MCP_SURFACE] as const) {
    assert.equal(servedTool(FIVE_ZERO_TOOLS.create_agent, surface)?.output, changeResultOutput, surface);
    // The guides name these two arguments for the retry after similar_agent_exists.
    for (const argument of ['createEvenIfSimilar', 'idempotencyKey']) {
      assert.ok(fieldOf(servedTool(FIVE_ZERO_TOOLS.create_agent, surface)!.input, [argument]), `${surface} ${argument}`);
    }
  }
  assert.ok(fieldOf(changeResultOutput, ['agent', 'links', 'admin']));
  assert.ok(!fieldOf(changeResultOutput, ['links', 'admin']), 'a 4.x receipt path does not resolve');
});

for (const file of GUIDES) {
  test(`${file}: names no tool, prompt or resource the management MCP server removed`, async () => {
    const text = await guide(file);
    for (const name of GONE_TOOLS) assert.doesNotMatch(text, new RegExp(`\\b${name}\\b`), `${name} was removed in 5.0`);
    for (const name of REMOVED_PROMPT_NAMES) {
      assert.doesNotMatch(text, new RegExp(`/mcp__\\w+__${name}\\b`), `the ${name} prompt was removed in 5.0`);
    }
    for (const uri of REMOVED_RESOURCE_URIS) assert.ok(!text.includes(uri), `${uri} was removed in 5.0`);
  });

  test(`${file}: the connect and first-teammate steps call only tools both surfaces serve`, async () => {
    const text = await guide(file);
    const named = [CONNECT_HEADING, TEAMMATE_HEADING].flatMap((heading) => spans(section(text, heading)))
      .filter((span) => /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(span));
    assert.ok(named.length > 0, 'the steps name tools');
    for (const name of named) {
      assert.ok(BOTH_SURFACES.has(name) || CREATE_STATUSES.has(name), `\`${name}\` is no tool both surfaces serve`);
    }
  });

  test(`${file}: the first-teammate step reads only fields create_agent returns`, async () => {
    const paths = spans(section(await guide(file), TEAMMATE_HEADING)).filter((span) => /^[a-z]\w*(?:\.[a-z]\w*)+$/.test(span));
    assert.ok(paths.length > 0, 'the step names result fields');
    for (const path of paths) assert.ok(fieldOf(changeResultOutput, path.split('.')), `create_agent returns no \`${path}\``);
  });
}
