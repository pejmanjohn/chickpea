import { parseArgs } from 'node:util';
import { cases } from '../evals/management-mcp/cases.mjs';
import { provider } from '../evals/management-mcp/model.mjs';
import { runCase } from '../evals/management-mcp/run.mjs';

const { values } = parseArgs({ options: {
  live: { type: 'boolean' }, model: { type: 'string' }, 'max-calls': { type: 'string' },
  case: { type: 'string', multiple: true }, jobs: { type: 'string', default: '1' }, help: { type: 'boolean' },
} });
if (values.help) {
  console.log('npm run evaluate:management-mcp -- [--case ID] [--jobs 1..4] [--live --model NAME --max-calls N]');
  console.log('Default: offline reference client. Model mode uses MCP_EVAL_BASE_URL and MCP_EVAL_API_KEY.');
  console.log(cases.map(c => c.id).join(' '));
  process.exit(0);
}
if (!values.live && (values.model || values['max-calls'])) throw new Error('Model options require --live.');
const selected = values.case ?? cases.map(c => c.id);
const jobs = Number(values.jobs);
if (!Number.isInteger(jobs) || jobs < 1 || jobs > 4) throw new Error('Use 1 to 4 jobs.');
if (selected.some(id => !cases.some(c => c.id === id))) throw new Error('Unknown case.');
const complete = values.live ? provider({
  model: values.model, maxCalls: Number(values['max-calls']),
  baseUrl: process.env.MCP_EVAL_BASE_URL, apiKey: process.env.MCP_EVAL_API_KEY,
}) : undefined;
console.info = () => {};
let failures = 0;
const queue = selected.values();
async function worker() {
  for (const id of queue) {
    const scenario = cases.find(c => c.id === id);
    const report = await runCase(scenario, complete);
    if (report.issues.length) failures++;
    console.log(JSON.stringify({ model: values.model ?? 'reference', ...report }));
  }
}
await Promise.all(Array.from({ length: jobs }, worker));
console.error(complete ? values.model : 'Reference client', selected.length, 'cases,', failures, 'failed');
if (failures) process.exitCode = 1;
