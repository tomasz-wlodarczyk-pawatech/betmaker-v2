/**
 * Cache a per-brand events loader for `ttlMs`. BetMaker's live match count is
 * called on every Leg Options change, and each uncached call would fetch the
 * whole `events/all` feed (about a second). Concurrent callers share the same
 * in-flight request, and a failed load is not cached.
 *
 * Stale prices are fine here: the frontend loads the returned selection IDs
 * into its own betslip with live prices.
 */
export function cachedByBrand<T>(
  load: (brandIdentifier: string) => Promise<T>,
  ttlMs: number,
): (brandIdentifier: string) => Promise<T> {
  const entries = new Map<string, { expiresAt: number; value: Promise<T> }>();

  return (brandIdentifier: string) => {
    const now = Date.now();
    const hit = entries.get(brandIdentifier);
    if (hit && hit.expiresAt > now) {
      return hit.value;
    }

    const value = load(brandIdentifier);
    entries.set(brandIdentifier, { expiresAt: now + ttlMs, value });
    value.catch(() => {
      if (entries.get(brandIdentifier)?.value === value) {
        entries.delete(brandIdentifier);
      }
    });
    return value;
  };
}
