import catalog from './shared-prefix-tools.json' with { type: 'json' };

type PinnedTool = Pick<(typeof catalog.tools)[number], 'name' | 'description'> & { input_schema: object };

// The pinned Anthropic catalog drops root additionalProperties and supplies required: []
// on inputless tools. Restore the Flue declarations, before provider conversion.
const openSchemas = new Set([
  'read', 'write', 'edit', 'bash', 'grep', 'glob', 'task', 'activate_skill', 'read_skill_resource',
  'post_artifact', 'manage_scheduled_work', 'request_chickpea_handoff', 'recover_image',
  ...catalog.segments.coding.map(tool => tool.name),
]);

/** A pinned tool as a Slack turn declares it. `npm run verify:engines` mounts these too. */
export function pinnedDeclaration({ name, description, input_schema }: PinnedTool) {
  const inputSchema: Record<string, unknown> = openSchemas.has(name) ? { ...input_schema } : { ...input_schema, additionalProperties: false };
  return { name, description, inputSchema };
}
