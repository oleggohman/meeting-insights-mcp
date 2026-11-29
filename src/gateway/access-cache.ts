// Gateway-mode access cache: per-caller recording access decisions with a short TTL and a size bound.

/** One cached decision for (caller, recording id). */
export interface AccessEntry {
  readonly allowed: boolean;
  /** Every `system*[].id` of the recording (incl. nested meeting-prep ids), once known. */
  readonly insightIds?: ReadonlySet<string>;
  /** Every `systemTemplates[].id` of the recording, once known. */
  readonly templateIds?: ReadonlySet<string>;
}

export interface AccessCacheOptions {
  readonly ttlMs: number;
  readonly maxEntries: number;
  /** Clock in ms; defaults to Date.now. */
  readonly now?: () => number;
}

export interface AccessCache {
  get(caller: string, recordingId: string): AccessEntry | undefined;
  /** Stores (or replaces) the entry and restarts its TTL. */
  set(caller: string, recordingId: string, entry: AccessEntry): void;
  /**
   * Replaces a live entry and keeps its expiry, so adding id sets never extends a decision.
   * Returns false, and stores nothing, when there is no live entry.
   */
  update(caller: string, recordingId: string, entry: AccessEntry): boolean;
  /** Number of stored entries, including expired ones not yet pruned. */
  size(): number;
}

/**
 * Created once per gateway process and shared by every scoped API. A single Map keyed by the
 * JSON-encoded (caller, id) pair: the encoding is unambiguous, so one caller's entry can never
 * serve another, and Map insertion order gives the oldest entry for eviction across all callers.
 */
export function createAccessCache(options: AccessCacheOptions): AccessCache {
  const { ttlMs, maxEntries, now = Date.now } = options;
  if (!(ttlMs > 0) || !Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new Error("createAccessCache: ttlMs must be > 0 and maxEntries an integer >= 1");
  }
  const entries = new Map<string, { entry: AccessEntry; expiresAt: number }>();
  const keyOf = (caller: string, recordingId: string) => JSON.stringify([caller, recordingId]);

  return {
    get(caller, recordingId) {
      const key = keyOf(caller, recordingId);
      const hit = entries.get(key);
      if (!hit) return undefined;
      if (now() >= hit.expiresAt) {
        entries.delete(key);
        return undefined;
      }
      return hit.entry;
    },
    set(caller, recordingId, entry) {
      const key = keyOf(caller, recordingId);
      // Delete first so a replaced entry moves to the newest position.
      entries.delete(key);
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value as string;
        entries.delete(oldest);
      }
      entries.set(key, { entry, expiresAt: now() + ttlMs });
    },
    update(caller, recordingId, entry) {
      const hit = entries.get(keyOf(caller, recordingId));
      if (!hit || now() >= hit.expiresAt) return false;
      hit.entry = entry;
      return true;
    },
    size: () => entries.size,
  };
}
