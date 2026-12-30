import { bindNativeTools } from '../../agents/native-tool-name.ts';
import { MAX_READS, type ApprovedReadCatalog } from './read-catalog.ts';

/** Check the actual MCP declarations, including aliases and annotations.
 * The host can do this without starting the guest's loopback server. */
export function readListing(tools: ApprovedReadCatalog['tools'], maxReads = MAX_READS) {
  if (!tools.length || tools.length > 128 || new Set(tools.map(tool => tool.name)).size !== tools.length ||
      tools.some(tool => {
        const { type, properties } = tool.inputSchema;
        return !tool.name.trim() || !tool.description.trim() || tool.description.length > 1024 || type !== 'object' ||
          (properties && typeof properties === 'object' && !Array.isArray(properties) && Object.hasOwn(properties, 'toolSummary'));
      })) {
    throw new Error('Unavailable read.');
  }
  const reserved = maxReads === 1 ? /^$/ : /^(mcp__|cp_)/;
  const bindings = bindNativeTools(tools, reserved, tool => structuredClone(tool.inputSchema));
  if (!bindings) throw new Error('Unavailable read.');
  const listing = bindings.reads.map(tool => ({
    ...tool, annotations: { readOnlyHint: true, destructiveHint: false },
  }));
  if (Buffer.byteLength(JSON.stringify(listing)) > 512 * 1024) throw new Error('Unavailable read.');
  return { aliases: bindings.tools, listing };
}
