import { type Context, type ErrorHandler, type ExecutionContext, Hono } from 'hono';
import { routePath } from 'hono/route';

import { errorFacts } from '../observability/error-facts.ts';
import { onDemand } from '../runtime/on-demand.ts';

export function requestFacts(c: Context) {
  return { method: c.req.method, route: routePath(c, -1) };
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

/**
 * Routes whose module loads on the first request to one of `paths` and never
 * at Worker startup. Every module the entry imports statically loads before a
 * Durable Object's constructor runs, so a request-only surface mounts through
 * this and a Slack turn never pays for it. The loaded sub-app answers the
 * request itself, so `paths` must cover every route it registers. It answers
 * through its own context: the parent's error handler and per-request caches
 * keyed on the parent context do not reach it (no surface uses them; the
 * request's auth control read follows the Request, auth/request-auth-control.ts).
 */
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
