import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { CliError, describeError } from '../packages/cli/src/errors.ts';
import { connectManagementClient } from '../packages/cli/src/oauth.ts';
import { normalizeDeploymentOrigin } from '../packages/cli/src/origin.ts';
import { CredentialStore, resolveConfigDir } from '../packages/cli/src/store.ts';
import { requireManagementTools } from '../packages/cli/src/tools.ts';
import { guideFindings, guideVocabulary, type ListedTool } from '../src/management/playbook/names.ts';

const USAGE = 'Usage: npm run verify:plugin-guide -- <plugin-dir> [--origin <url>] [--tools <tools-list.json>]';

export interface PluginGuideDeps {
  store: CredentialStore;
  fetch: typeof fetch;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

/**
 * Checks each skill under a plugin build against the tools the server it
 * points at lists, by the rules the playbook test applies to the playbook,
 * so a plugin built from newer Core than its server fails before it ships.
 * Returns the exit code.
 */
export async function verifyPluginGuide(argv: readonly string[], deps: PluginGuideDeps): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: { origin: { type: 'string' }, tools: { type: 'string' } },
    });
    if (positionals.length !== 1) throw new CliError('USAGE', 'Pass one plugin directory', USAGE);
    const given = positionals[0]!;
    const skills = skillFiles(given);
    if (!skills.length) throw new CliError('NO_SKILLS', `Found no skills/<name>/SKILL.md under ${given}`);
    const { tools, source } = values.tools
      ? { tools: savedTools(values.tools), source: values.tools }
      : await liveTools(values.origin ?? pluginOrigin(given, skills), deps);
    const vocabulary = guideVocabulary(tools);
    const findings = skills.flatMap((file) => {
      const words = new Set([...vocabulary.words, ...bundledWords(file)]);
      return guideFindings(readFileSync(file, 'utf8'), { ...vocabulary, words }).map((finding) => ({ file, ...finding }));
    });
    for (const { file, line, name, reason } of findings) deps.stdout(`${file}:${line}: ${name}: ${reason}`);
    const failing = new Set(findings.map(({ file }) => file)).size;
    const served = `${source} (${count(tools.length, 'tool')})`;
    deps.stdout(findings.length
      ? `verify:plugin-guide: ${count(findings.length, 'name')} in ${failing} of ${count(skills.length, 'skill')} ${findings.length === 1 ? 'is' : 'are'} not served by ${served}.`
      : `verify:plugin-guide: every name in ${count(skills.length, 'skill')} is served by ${served}.`);
    return findings.length ? 1 : 0;
  } catch (error) {
    const { code, message, hint } = describeError(error);
    deps.stderr(`verify:plugin-guide: ${message.endsWith('.') ? message : `${message}.`}${hint && code !== 'UNEXPECTED' ? ` ${hint}` : ''}`);
    return 1;
  }
}

/** Each skills/<name>/SKILL.md under `root`: a plugin repository, its plugins/chickpea, or a build's output. */
function skillFiles(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => {
      const parts = file.split(path.sep);
      return parts.at(-1) === 'SKILL.md' && parts.at(-3) === 'skills' && !parts.includes('.git') && !parts.includes('node_modules');
    })
    .sort()
    .map((file) => path.join(root, file));
}

/**
 * The all-lowercase words a skill's other files use, such as the labels its
 * own script prints: the skill defines those, not the server. A snake_case
 * tool name and a camelCase field or value never come whole from here, so
 * those always come from the server.
 */
function bundledWords(skill: string): string[] {
  return readdirSync(path.dirname(skill), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => file !== skill)
    .flatMap((file) => readFileSync(file, 'utf8').match(/\b[a-z][a-z0-9]*\b/g) ?? []);
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** A saved `tools/list` result. */
function savedTools(file: string): ListedTool[] {
  const { tools } = JSON.parse(readFileSync(file, 'utf8')) as { tools?: unknown };
  if (!Array.isArray(tools) || !tools.every((tool) => typeof (tool as ListedTool | null)?.name === 'string')) {
    throw new CliError('NOT_A_TOOL_LIST', `${file} is not a tools/list result with a tools array`);
  }
  return tools as ListedTool[];
}

/** The deployment the .mcp.json beside the plugin's skills names. */
function pluginOrigin(root: string, skills: readonly string[]): string {
  const origins = new Set<string>();
  for (const plugin of new Set(skills.map((file) => path.dirname(path.dirname(path.dirname(file)))))) {
    const file = path.join(plugin, '.mcp.json');
    if (!existsSync(file)) continue;
    const { mcpServers } = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, { url?: unknown }> };
    for (const { url } of Object.values(mcpServers ?? {})) {
      if (typeof url === 'string') origins.add(normalizeDeploymentOrigin(url));
    }
  }
  if (origins.size !== 1) {
    throw new CliError('NO_ORIGIN', `The .mcp.json beside the skills under ${root} names ${origins.size ? [...origins].join(' and ') : 'no server'}`, 'Pass --origin <url>');
  }
  return [...origins][0]!;
}

/** Every tool the deployment lists, through the chickpea CLI's saved session for it. */
async function liveTools(origin: string, deps: PluginGuideDeps): Promise<{ tools: ListedTool[]; source: string }> {
  const source = normalizeDeploymentOrigin(origin);
  const connection = await connectManagementClient(source, {
    fetch: deps.fetch,
    store: deps.store,
    now: Date.now,
    openBrowser: async () => {},
    note: () => {},
  });
  try {
    return { tools: [...(await requireManagementTools(connection.client, [])).values()], source };
  } finally {
    await connection.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await verifyPluginGuide(process.argv.slice(2), {
    store: new CredentialStore(resolveConfigDir(process.env)),
    fetch,
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  });
}
