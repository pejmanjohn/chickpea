/**
 * The dates and times a browser's inputs send, read as Slack's pickers send
 * them: a date `YYYY-MM-DD`, a time `HH:MM`, and a date and time as epoch
 * seconds.
 */

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/;

/** A real calendar date, as `<input type="date">` gives it. */
export function calendarDate(value: string): string | undefined {
  const at = DATE.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
  return Number.isFinite(at) && new Date(at).toISOString().startsWith(value) ? value : undefined;
}

/** `HH:MM` of a time as `<input type="time">` gives it, which may carry seconds. */
export function clockTime(value: string): string | undefined {
  return TIME.test(value) ? value.slice(0, 5) : undefined;
}

/** How far `timeZone`'s wall clock is ahead of UTC at `at`; zero for a zone the runtime does not know. */
function offsetMs(at: number, timeZone: string): number {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(new Date(at));
  } catch {
    return 0;
  }
  const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
  return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second')) - Math.floor(at / 1_000) * 1_000;
}

/**
 * Epoch seconds of a wall-clock date and time (`YYYY-MM-DDTHH:MM`, as
 * `<input type="datetime-local">` gives it) in `timeZone`, or in UTC when
 * there is none.
 */
export function localDateTimeSeconds(value: string, timeZone: string | undefined): number | undefined {
  const [date = '', time = ''] = value.split('T');
  const clock = clockTime(time);
  if (!calendarDate(date) || !clock) return undefined;
  const wall = Date.parse(`${date}T${clock}:00Z`);
  if (!timeZone) return wall / 1_000;
  const first = wall - offsetMs(wall, timeZone);
  return (wall - offsetMs(first, timeZone)) / 1_000;
}
