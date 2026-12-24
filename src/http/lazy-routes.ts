import { type Context, type ErrorHandler, type ExecutionContext, Hono } from 'hono';
import { matchedRoutes } from 'hono/route';

import { errorFacts } from '../observability/error-facts.ts';
import { onDemand } from '../runtime/on-demand.ts';

export function requestFacts(c: Context) {
  const routes = matchedRoutes(c);
  const route = routes.findLast(r => !r.path.includes('*')) ?? routes.at(-1);
  const method = c.req.method;
  return { method: /^(GET|HEAD|POST|PUT|DELETE|PATCH|OPTIONS)$/.test(method) ? method : 'other', route: route?.path };
}

export const requestError: ErrorHandler = (error, c) => {
  // Preserve Hono's response-bearing exceptions, including their headers.
  if ('getResponse' in error) {
    const response = error.getResponse();
    return c.newResponse(response.body, response);
  }
  console.error('[chickpea] Request failed:', { ...requestFacts(c), ...errorFacts(error) });
  return c.text('Internal Server Error', 500);
};

/** Load only on a matching request. The sub-app gets its own context, caches and
 * error handler, so paths must cover every route. Auth control follows the Request. */
export function lazyRoutes(name: string, paths: readonly string[], load: () => Promise<Hono>): Hono {
  const routes = onDemand(name, async () => (await load()).onError(requestError));
  const app = new Hono().onError(requestError);
  const handle = async (c: Context): Promise<Response> =>
    (await routes.load()).fetch(c.req.raw, c.env, executionContext(c));
  for (const path of paths) app.all(path, handle);
  return app;
}

/** Hono's getter throws where the request has no ExecutionContext (Node, tests). */
function executionContext(c: Context): ExecutionContext | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}
