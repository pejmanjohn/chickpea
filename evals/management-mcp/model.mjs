// Only this adapter talks to a model. The expected behavior never enters its request.
export function provider({ model, maxCalls, baseUrl, apiKey, request = fetch }) {
  if (!baseUrl || !model || !apiKey || !Number.isSafeInteger(maxCalls) || maxCalls < 1) {
    throw new Error('Set MCP_EVAL_BASE_URL, MCP_EVAL_API_KEY, --model and a positive --max-calls budget.');
  }
  const endpoint = new URL(baseUrl.replace(/\/$/, '') + '/chat/completions');
  if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname))) {
    throw new Error('Use HTTPS or a loopback endpoint.');
  }
  let remaining = maxCalls;
  return async ({ instructions, tools, messages }) => {
    if (remaining-- <= 0) throw new Error('Model request budget exhausted.');
    const response = await request(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90_000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model, messages: [{ role: 'system', content: instructions }, ...messages],
        tools: tools.map(({ name, description, inputSchema }) => ({
          type: 'function', function: { name, description, parameters: inputSchema },
        })),
      }),
    });
    if (!response.ok) throw new Error('Model request failed (HTTP ' + response.status + ').');
    const body = await response.json().catch(() => { throw new Error('Invalid model response.'); });
    const choice = body.choices?.[0];
    if (!choice?.message || !['stop', 'tool_calls'].includes(choice.finish_reason)) throw new Error('Model returned an incomplete response.');
    return { message: choice.message, tokens: body.usage?.total_tokens };
  };
}

export async function converse({ instructions, tools, prompt, invoke, complete }) {
  const messages = [{ role: 'user', content: prompt }];
  let tokens = 0;
  for (let round = 1; round <= 10; round++) {
    const reply = await complete({ instructions, tools, messages });
    const { content, tool_calls: calls } = reply.message;
    tokens += reply.tokens ?? 0;
    if (!calls?.length) return { answer: content, tokens, rounds: round };
    messages.push({ role: 'assistant', content: content ?? null, tool_calls: calls });
    for (const call of calls) {
      let args;
      try {
        args = JSON.parse(call.function.arguments);
      } catch {
        throw new Error('Model returned malformed tool arguments.');
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected a tool argument object.');
      const result = await invoke(call.function.name, args);
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  throw new Error('Model round limit exceeded.');
}
