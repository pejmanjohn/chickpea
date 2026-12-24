import { envValue } from '../config/env-value.ts';
import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import { updateMonthlyCounter } from '../config/monthly-counter.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import { sha256HexNode } from '../security/digest.ts';
import type { WebRefusal } from './page.ts';

const DEFAULT_MONTHLY_SEARCH_CAP = 2_000;
const MONTHLY_SEARCH_PREFIX = 'web.monthlySearches.';
const CONTENDED = 'Could not reserve a web search after concurrent updates';

function monthlySearchCap(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_MONTHLY_SEARCH_CAP;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MONTHLY_SEARCH_CAP;
}

/** Reserve before sending a paid query. A replay of the same Flue call reuses its slot. */
export async function reserveMonthlyWebSearch(options: {
  env: Record<string, unknown> | undefined;
  store: () => SettingsStore;
  turnKey: string;
  toolCallId: string;
  now?: Date;
}): Promise<WebRefusal | undefined> {
  if (!deploymentServesManyInstallations(options.env)) return;
  const cap = monthlySearchCap(envValue(options.env, 'CHICKPEA_WEB_MONTHLY_SEARCH_CAP'));
  try {
    const allowed = await updateMonthlyCounter<{ count: number }, boolean>(options.store(), {
      prefix: MONTHLY_SEARCH_PREFIX,
      id: sha256HexNode(JSON.stringify([options.turnKey, options.toolCallId])).slice(0, 16),
      ...(options.now ? { now: options.now } : {}),
      idsField: 'reservationIds',
      parse: (stored) => {
        const count = stored?.count;
        const ids = stored?.reservationIds;
        return {
          counter: { count: typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : 0 },
          ids: Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [],
        };
      },
      next: ({ count }, { seen }) => {
        if (seen) return { result: true };
        if (count >= cap) return { result: false };
        return { counter: { count: count + 1 }, result: true };
      },
      contendedMessage: CONTENDED,
    });
    if (!allowed) {
      const searches = cap === 1 ? '1 web search' : `${cap.toLocaleString('en-US')} web searches`;
      return {
        outcome: 'refused',
        message: `This workspace has used its ${searches} for this month. Search is back on the 1st at 00:00 UTC.`,
      };
    }
  } catch (error) {
    const reason = error instanceof Error && error.message === CONTENDED ? 'contended' : 'store_failed';
    console.warn({ event: 'chickpea.web.monthly_search_uncounted', reason });
  }
}
