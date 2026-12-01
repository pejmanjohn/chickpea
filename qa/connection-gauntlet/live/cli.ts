/**
 * The live gauntlet's command line. See README.md.
 *
 *   npm run gauntlet:live -- rows --target <origin> --agent <name>
 *   npm run gauntlet:live -- turn --client claude|codex --origin <deployment> --plugin <dist> --home <dir> --out <dir> --turn <n> --prompt <text> [--resume <session>] [--model <id>]
 *   npm run gauntlet:live -- score <scoreboard.json> [--out <file.md>]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { LIVE_ROWS, openingFor } from './rows.ts';
import { checkScoreboard, renderScoreboard, type LiveScoreboard } from './sheet.ts';
import { runTurn, type Client } from './turn.ts';

const [command, ...rest] = process.argv.slice(2);

function need(values: Record<string, string | undefined>, name: string): string {
  const value = values[name];
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

if (command === 'rows') {
  const { values } = parseArgs({ args: rest, options: { target: { type: 'string' }, agent: { type: 'string' } } });
  for (const row of LIVE_ROWS) {
    console.log(`## ${row.id} (goal: ${row.goal})`);
    console.log(`First message: ${openingFor(row, values.agent ?? '{agent}', values.target ?? '{target}')}`);
    for (const fact of row.facts) console.log(`If asked: ${fact}`);
    const secrets = Object.keys(row.secrets);
    if (secrets.length > 0) console.log(`Secrets (from ../target/credentials.ts, entered only where the agent sends the person): ${secrets.join(', ')}`);
    console.log('');
  }
} else if (command === 'turn') {
  const { values } = parseArgs({
    args: rest,
    options: {
      client: { type: 'string' }, origin: { type: 'string' }, plugin: { type: 'string' }, home: { type: 'string' },
      out: { type: 'string' }, turn: { type: 'string' }, prompt: { type: 'string' }, resume: { type: 'string' }, model: { type: 'string' },
    },
  });
  const client = need(values, 'client');
  if (client !== 'claude' && client !== 'codex') throw new Error('--client is claude or codex');
  const turn = Number(need(values, 'turn'));
  if (!Number.isInteger(turn) || turn < 1) throw new Error('--turn is 1 or more');
  const result = await runTurn({
    client: client as Client,
    origin: need(values, 'origin'),
    plugin: need(values, 'plugin'),
    home: need(values, 'home'),
    out: need(values, 'out'),
    turn,
    prompt: need(values, 'prompt'),
    ...(values.resume ? { resume: values.resume } : {}),
    ...(values.model ? { model: values.model } : {}),
  });
  console.log(JSON.stringify({ ...result, finalText: undefined }));
  console.log(result.finalText);
  process.exitCode = result.exit === 0 ? 0 : 1;
} else if (command === 'score') {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { out: { type: 'string' } } });
  const file = positionals[0];
  if (!file) throw new Error('score needs a scoreboard JSON file');
  const board: unknown = JSON.parse(readFileSync(file, 'utf8'));
  const problems = checkScoreboard(board);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  const markdown = renderScoreboard(board as LiveScoreboard);
  if (values.out) writeFileSync(values.out, markdown);
  else process.stdout.write(markdown);
} else {
  console.error('Usage: npm run gauntlet:live -- rows|turn|score … (see qa/connection-gauntlet/live/README.md)');
  process.exit(1);
}
