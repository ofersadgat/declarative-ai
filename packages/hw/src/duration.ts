/**
 * A length of time as an author writes it — `"4h"`, `"2 days"`, `"1h 30m"`, or a number of seconds —
 * in milliseconds. One reading of it for every place a workflow says how long (SCRIPTS.md §17):
 * `sleep("2 days")`, `input({ idle: "4h" })`, and the hosts that serve them.
 */

const UNITS: Readonly<Record<string, number>> = Object.fromEntries(
  (
    [
      [1, "ms", "millisecond"],
      [1000, "s", "sec", "second"],
      [60_000, "m", "min", "minute"],
      [3_600_000, "h", "hr", "hour"],
      [86_400_000, "d", "day"],
      [604_800_000, "w", "week"],
    ] as Array<[number, ...string[]]>
  ).flatMap(([ms, ...names]) => names.flatMap((name): Array<[string, number]> => (name.length < 2 || name === "ms" ? [[name, ms]] : [[name, ms], [`${name}s`, ms]]))),
);

const PART = /(\d+(?:\.\d+)?)\s*([a-z]+)\s*/giy;

/** Milliseconds, or `undefined` for what is not a length of time. A string with no unit is seconds. */
export function durationMs(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value * 1000 : undefined;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text) * 1000;
  let total = 0;
  let at = 0;
  PART.lastIndex = 0;
  while (at < text.length) {
    const part = PART.exec(text);
    const unit = part !== null ? UNITS[part[2]!.toLowerCase()] : undefined;
    if (part === null || unit === undefined) return undefined;
    total += Number(part[1]) * unit;
    at = PART.lastIndex;
  }
  return text.length > 0 ? total : undefined;
}

/** How a length of time is written, for a message that says one was not. */
export const DURATION_FORM = `a number of seconds, or a length like "30m", "4h", "2 days"`;

/** A moment — an ISO date and time, or epoch milliseconds — in epoch milliseconds; `undefined` for neither. */
export function momentMs(value: unknown): number | undefined {
  const at = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
}

/** The longest one timer is set for: past 2^31 ms Node fires it at once, so a longer wait is made of several. */
export const MAX_TIMER_MS = 24 * 3_600_000;

/**
 * Wait until a moment, however far off, or until `signal` aborts: `true` when the moment came. The
 * clock is read again at each timer, so a machine that slept through it wakes to a wait that is over.
 */
export function waitUntil(until: number, signal?: AbortSignal, now: () => number = Date.now): Promise<boolean> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (came: boolean): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(came);
    };
    const stop = (): void => done(false);
    const arm = (): void => {
      const left = until - now();
      if (left <= 0) return done(true);
      timer = setTimeout(arm, Math.min(left, MAX_TIMER_MS));
    };
    if (signal?.aborted === true) return resolve(false);
    signal?.addEventListener("abort", stop, { once: true });
    arm();
  });
}
