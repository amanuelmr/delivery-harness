// Calendar-day arithmetic on the scenario's virtual dates. Only the date part counts.

function utcDay(dateLike: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateLike);
  if (!m) throw new Error(`not a date: ${dateLike}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000;
}

/** Day index of `on` counted from `start`, where `start` itself is day 0. */
export const dayIndex = (start: string, on: string): number => utcDay(on) - utcDay(start);

/** Inclusive date-range check on YYYY-MM-DD prefixes. */
export const inRange = (date: string, from: string, to: string): boolean =>
  utcDay(date) >= utcDay(from) && utcDay(date) <= utcDay(to);

/**
 * The calendar date of a moment in a time zone (YYYY-MM-DD). A bare date passes through.
 * Halden Trail runs on US Eastern time, so 20:00 Eastern is still the same day there even
 * though it is already the next day in UTC.
 */
export function datePart(dateLike: string, timeZone?: string): string {
  if (!timeZone || /^\d{4}-\d{2}-\d{2}$/.test(dateLike.trim())) return dateLike.slice(0, 10);
  const d = new Date(dateLike);
  if (Number.isNaN(d.getTime())) return dateLike.slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
