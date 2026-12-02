/** A scheduled run's report date: the calendar date of its due time in its schedule's time zone. */

const formatters = new Map<string, Intl.DateTimeFormat>();

/** `YYYY-MM-DD` of `scheduledFor` (ms) in `timezone`. */
export function routineReportDate(timezone: string, scheduledFor: number): string {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US-u-ca-iso8601', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    formatters.set(timezone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(scheduledFor).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** The local day of `scheduledFor` in `timezone`, as UTC ms `[from, to)`; 23 or 25 hours on a clock change. */
export function routineReportDay(timezone: string, scheduledFor: number): { reportDate: string; from: number; to: number } {
  const reportDate = routineReportDate(timezone, scheduledFor);
  return {
    reportDate,
    from: firstInstantAfter(timezone, scheduledFor - MAX_DAY_MS, scheduledFor, (date) => date >= reportDate),
    to: firstInstantAfter(timezone, scheduledFor, scheduledFor + MAX_DAY_MS, (date) => date > reportDate),
  };
}

const MAX_DAY_MS = 26 * 60 * 60 * 1_000;

/** The earliest ms in `(low, high]` whose local date passes `reached`; `reached` holds at `high`. */
function firstInstantAfter(timezone: string, low: number, high: number, reached: (date: string) => boolean): number {
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    if (reached(routineReportDate(timezone, middle))) high = middle;
    else low = middle;
  }
  return high;
}
