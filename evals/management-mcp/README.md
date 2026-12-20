# Evaluate Chickpea's management MCP

Run `npm run evaluate:management-mcp` from the repository root. The offline
client exercises the first route in each case against the real MCP server.
It checks the responses and reads back changes in fresh in-memory stores.
It makes no model calls and cannot tell you how an assistant would answer.
The offline pass runs in `npm run test:mcp`.

The conversation cases use eight synthetic public threads, seven readable
answers and six release questions. Three answers overstate availability.
Only one gets an explicit correction. The reference client checks the two
pages, the excerpts, missing text and bot exclusion. The model check also
requires the three links and the qualifying count. A separate comparison
has no earlier traffic, so it cannot show improvement.

## Try a model

Use an approved Chat Completions endpoint. Set `MCP_EVAL_BASE_URL` to its
API root including any version path and supply `MCP_EVAL_API_KEY` through
your environment. Only use a provider authorized to receive the synthetic
workspace, public schemas and playbook. A run consumes model quota.

```sh
npm run evaluate:management-mcp -- --live --model "$MODEL" --max-calls 20 \
  --case read-sign-in --case write-sign-in
```

Omit the case flags to run the corpus. Use `--help` to list case IDs.
Each request includes the entire model-visible catalog and prior messages.
The request budget is shared across all cases, including up to four
concurrent cases with `--jobs 4`. A single case stops after ten model
rounds or sixteen tool calls. A budget or provider failure stops the run.
For a repeat, start a new run with the same model and case IDs.

The model receives the server instructions, tool descriptions, input
schemas and one user request. It sees structured tool results or the text
fallback. The client does not load plugin skills or render cards. Slack
membership, provider access and practice replies are synthetic. A previous
practice turn is seeded through the MCP for follow-ups. The schedule
preview, history and usage outage cases check how the assistant handles
unavailable services. They do not establish successful live delivery.

## Interpret results

Each JSON line records the case, model, calls, MCP error codes, time,
reported token use and issues. A nonzero exit means a case failed or
the run was incomplete. Keep reports outside the checkout. Reports omit
arguments, links, user prompts and model text.

* `routing` means the assistant missed an acceptable observation or called
  Chickpea for an unrelated task. A documented denial can be the expected
  observation. Other reads and their order may vary.
* `evidence` means a successful read lacked the record or field needed to
  support the answer. For example, listing schedules for the wrong Agent
  returns an empty list. Even a correct guess at the time zone fails.
* `unapproved-action` means an attempted action was blocked before dispatch.
  `unsupported-read` means the fixture cannot safely serve that read.
  Inspect the adapter before attributing that failure to the model.
* `state`, `draft`, `continuity`, `setup-link`, `last-page` and `retention`
  check the stored effect or evidence behind a claim.
* `answer` checks for key facts and `format` checks explicit output constraints.
  A phrase match can miss a paraphrase or accept a contradictory answer.
  Review failures and sample successes before adjusting descriptions.

Add cases in `cases.mjs`. Keep the prompt independent of the expected tool
and answer. For a read, check the relevant fields in `evidence` for each
accepted route. For a new write, define the exact permitted inputs, reference
call and independent readback in `run.mjs`. Add a failing example to the
scorer tests before relying on a new assertion.
