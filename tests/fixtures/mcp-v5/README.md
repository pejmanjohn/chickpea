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

`directory-1.0.json` is the management MCP surface the ChatGPT plugin 1.0.0
shipped with, and the floor installed plugins rely on: what Core `66967f313`
served each OpenAI and unknown client through its fetch handler, the same as
at `b7edfc320`, the commit OpenAI's tool scan ran against. It holds the
`initialize` or `server/discover` result, every listing, each card's metadata
and HTML digest, `get_guide` for each topic and for none, and the discovery
guide. Values of 1024 characters or more sit once under `shared`, by digest.
`tests/management-mcp-surface-superset.test.ts` checks that the surface still
lists every tool it lists and accepts every input its schemas accept. Never
rewrite it.
