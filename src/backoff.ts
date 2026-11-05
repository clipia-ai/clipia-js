/**
 * Retry backoff with jitter and a floor: the wait before retry number `attempt`
 * is a uniform random value in `[ceiling / 2, ceiling]`, where
 * `ceiling = min(capMs, baseMs * 2 ** attempt)`.
 *
 * Plain exponential backoff makes every client that failed at the same moment
 * retry at the same moment again, so a short outage turns into synchronized
 * retry waves; the random half of the wait decorrelates them. The floor keeps
 * the retry budget useful: the number of retries is small, and with a window
 * that starts at zero they could all be spent within the first instants of an
 * outage. A server-sent `Retry-After` always takes precedence over this value.
 *
 * @param baseMs   Backoff base in milliseconds (`retryDelayMs` / poll interval).
 * @param attempt  Zero-based retry number: 0 for the first retry.
 * @param capMs    Upper bound of the wait in milliseconds.
 * @param random   Source of `[0, 1)` numbers; injectable for tests.
 */
export function jitteredBackoff(
  baseMs: number,
  attempt: number,
  capMs: number,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(baseMs * 2 ** attempt, capMs);
  if (!(ceiling > 0)) return 0;
  return ceiling / 2 + random() * (ceiling / 2);
}
