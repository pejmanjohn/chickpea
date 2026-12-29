import { EngineStepError } from '../observability/engine-failure.ts';

/** Early submission and the mounted catalog must agree on the name the CLI
 * sees. Use the position in the final catalog so equal truncated names stay
 * distinct. Both engines reserve cp_ for these generated aliases. */
export function nativeToolName(name: string, index: number, reserved: RegExp): string {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(name) && !reserved.test(name)) return name;
  return ('cp_' + index + '_' + name.replace(/[^A-Za-z0-9_-]/g, '_')).slice(0, 64);
}

export type ToolBinding = { name: string; alias: string };

/** Only reads go to the harness. Resolve each call through tools so the host
 * still applies access, activity and fee rules to the original operation. */
export function bindNativeTools<T extends { name: string; description: string }>(
  mounted: readonly T[],
  reserved: RegExp,
  schema: (tool: T) => Record<string, unknown>,
  selection: 'mounted' | readonly ToolBinding[] = 'mounted',
) {
  const bindings = selection === 'mounted' ? mounted.map(({ name }, index) => ({
    name, alias: nativeToolName(name, index, reserved),
  })) : selection;
  const tools = new Map<string, string>();
  const reads = bindings.map(({ name, alias }) => {
    const tool = mounted.find(item => item.name === name);
    if (!tool || !alias || tools.has(alias)) throw new EngineStepError('engine_tool_binding_invalid');
    tools.set(alias, name);
    return { name: alias, description: tool.description, inputSchema: schema(tool) };
  });
  return { tools, reads };
}
