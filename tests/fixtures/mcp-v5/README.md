# 5.0 tool listings

`get-agent-output-ab65a0d30.json` is `get_agent`'s output schema as Core
listed it at `ab65a0d30`, the release before `get_agent` gained a catalog MCP
service's `tools` (#748). It is
`getAgentOutput['~standard'].jsonSchema.output({ target: 'draft-2020-12' })`
evaluated in that commit's tree, which is what the MCP SDK lists.
`tests/management-mcp-v5-open-output-schemas.test.ts` checks a result against
it as a client that kept that listing would.

`card-host-tools.json` is the sha-256 of each tool descriptor a client that
draws cards lists, in order, over its JSON with keys sorted.
`tests/management-mcp-v5-card-host-tools.test.ts` checks the listing against
it, so removing the 4.x surface cannot change what OpenAI reviews. Rewrite it
with `CHICKPEA_UPDATE_CARD_HOST_TOOLS=1` only for a change you mean to make.
To see what changed, run the test on both commits with
`CHICKPEA_CARD_HOST_TOOLS_OUT=<a file outside the repository>` and diff the
two files.

`directory-1.0.json` is the management MCP surface frozen for OpenAI's review
of the ChatGPT plugin 1.0.0, as a deployment with
`CHICKPEA_MCP_SURFACE=directory-1.0` serves it to each OpenAI and unknown
client (`tests/helpers/mcp-surface.ts` names them): the `initialize` or
`server/discover` result, every listing, each card's metadata and HTML
digest, `get_guide` for each topic and for none, and the discovery guide.
It is byte for byte what Core `66967f313`, which production served when the
surface froze, serves those clients through its fetch handler, and the same
as at `b7edfc320`, the commit OpenAI's tool scan ran against. Values of 1024 characters or more sit once
under `shared`, by digest. `tests/management-mcp-surface-freeze.test.ts`
checks the frozen surface against it byte for byte, and
`tests/management-mcp-surface-superset.test.ts` checks that next still
accepts every input it does. Never rewrite it: ship a change to next only
(`src/management/mcp-v5/surface.ts`). To see what changed, run the freeze
test with `CHICKPEA_MCP_SURFACE_OUT=<a file outside the repository>` and
compare that file with this one.
