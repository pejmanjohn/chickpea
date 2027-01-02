// Pi rejects this unmounted name before any tool interceptor can run.
export const REJECTED_TOOL = 'cp_rejected_tool';

// Reserved outside the built-in range for Claude's synthetic continuation.
export const BLANK_REPLY = -1000;
// Claude Code summarized its own context, which spent the step's permit. The
// placeholder closes that step so the request that follows gets a new one.
export const COMPACTED = -1001;

// Append only. Positive codes index this launch's mounted reads, negative
// codes index this list. Zero and an absent header never identify a tool.
const builtins = ['Bash', 'Read', 'Grep', 'Glob', 'Edit', 'Write', 'exec_command', 'shell_command', 'apply_patch'];
type Reads = readonly { name: string }[];

export function rejectedToolCode(name: unknown, reads: Reads) {
  if (typeof name !== 'string' || name.length > 256) return 0;
  const bare = name.replace(/^(?:mcp__[a-zA-Z0-9_-]+?__|functions\.)/, '');
  let index = reads.findIndex(read => read.name === name);
  if (index < 0 && bare !== name) index = reads.findIndex(read => read.name === bare);
  return index >= 0 ? index + 1 : -(builtins.indexOf(name) + 1) || 0;
}

export function rejectedToolName(code: number | undefined, reads: Reads, mounted: Map<string, string>) {
  if (!code || !Number.isSafeInteger(code)) return 'unknown';
  if (code < 0) return builtins[-code - 1] ?? 'unknown';
  const alias = reads[code - 1]?.name;
  const tool = alias && mounted.get(alias);
  return tool && /^[a-zA-Z0-9_-]{1,128}$/.test(tool) ? tool : 'unknown';
}
