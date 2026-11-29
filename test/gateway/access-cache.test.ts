import { describe, expect, it } from "vitest";
import { createAccessCache, type AccessEntry } from "../../src/gateway/access-cache.js";

const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const ALLOW: AccessEntry = { allowed: true };
const DENY: AccessEntry = { allowed: false };

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

describe("createAccessCache", () => {
  it("returns undefined for an unknown entry", () => {
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 10 });
    expect(cache.get(ALICE, "rec-1")).toBeUndefined();
  });

  it("hits within the TTL (allow and deny)", () => {
    const c = clock();
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 10, now: c.now });
    cache.set(ALICE, "rec-1", ALLOW);
    cache.set(ALICE, "rec-2", DENY);
    c.advance(59_999);
    expect(cache.get(ALICE, "rec-1")).toEqual(ALLOW);
    expect(cache.get(ALICE, "rec-2")).toEqual(DENY);
  });

  it("keeps the insight and template id sets", () => {
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 10 });
    cache.set(ALICE, "rec-1", {
      allowed: true,
      insightIds: new Set(["sum_1"]),
      templateIds: new Set(["tpl_1"]),
    });
    const entry = cache.get(ALICE, "rec-1");
    expect(entry?.insightIds?.has("sum_1")).toBe(true);
    expect(entry?.templateIds?.has("tpl_1")).toBe(true);
  });

  it("expires an entry after 60 s", () => {
    const c = clock();
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 10, now: c.now });
    cache.set(ALICE, "rec-1", ALLOW);
    c.advance(60_000);
    expect(cache.get(ALICE, "rec-1")).toBeUndefined();
    expect(cache.size()).toBe(0);
  });

  it("re-setting an entry restarts its TTL", () => {
    const c = clock();
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 10, now: c.now });
    cache.set(ALICE, "rec-1", ALLOW);
    c.advance(30_000);
    cache.set(ALICE, "rec-1", { allowed: true, insightIds: new Set(["x"]) });
    c.advance(45_000);
    expect(cache.get(ALICE, "rec-1")?.insightIds?.has("x")).toBe(true);
  });

  it("update replaces the entry but keeps its original expiry", () => {
    const c = clock();
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 10, now: c.now });
    cache.set(ALICE, "rec-1", ALLOW);
    c.advance(30_000);
    expect(cache.update(ALICE, "rec-1", { allowed: true, insightIds: new Set(["x"]) })).toBe(true);
    c.advance(29_999);
    expect(cache.get(ALICE, "rec-1")?.insightIds?.has("x")).toBe(true);
    c.advance(1);
    expect(cache.get(ALICE, "rec-1")).toBeUndefined();
  });

  it("update never creates an entry (unknown or expired)", () => {
    const c = clock();
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 10, now: c.now });
    expect(cache.update(ALICE, "rec-1", ALLOW)).toBe(false);
    expect(cache.get(ALICE, "rec-1")).toBeUndefined();
    cache.set(ALICE, "rec-1", ALLOW);
    c.advance(60_000);
    expect(cache.update(ALICE, "rec-1", ALLOW)).toBe(false);
    expect(cache.get(ALICE, "rec-1")).toBeUndefined();
    expect(cache.size()).toBe(0);
  });

  it("evicts the oldest entry when the size bound is reached", () => {
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 2 });
    cache.set(ALICE, "rec-1", ALLOW);
    cache.set(BOB, "rec-2", ALLOW);
    cache.set(ALICE, "rec-3", ALLOW);
    expect(cache.size()).toBe(2);
    expect(cache.get(ALICE, "rec-1")).toBeUndefined();
    expect(cache.get(BOB, "rec-2")).toEqual(ALLOW);
    expect(cache.get(ALICE, "rec-3")).toEqual(ALLOW);
  });

  it("re-setting an existing key does not evict another entry", () => {
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 2 });
    cache.set(ALICE, "rec-1", ALLOW);
    cache.set(BOB, "rec-2", ALLOW);
    cache.set(ALICE, "rec-1", DENY);
    expect(cache.size()).toBe(2);
    expect(cache.get(BOB, "rec-2")).toEqual(ALLOW);
    expect(cache.get(ALICE, "rec-1")).toEqual(DENY);
  });

  it("never serves one caller's entry to another caller", () => {
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 10 });
    cache.set(ALICE, "rec-1", ALLOW);
    expect(cache.get(BOB, "rec-1")).toBeUndefined();
    cache.set(BOB, "rec-1", DENY);
    expect(cache.get(ALICE, "rec-1")).toEqual(ALLOW);
    expect(cache.get(BOB, "rec-1")).toEqual(DENY);
  });

  it("keys cannot collide through separator characters in caller or id", () => {
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 10 });
    cache.set("a", "b\u0000c", ALLOW);
    expect(cache.get("a\u0000b", "c")).toBeUndefined();
    cache.set('a","b', "c", ALLOW);
    expect(cache.get("a", 'b","c')).toBeUndefined();
  });

  it("rejects invalid options", () => {
    expect(() => createAccessCache({ ttlMs: 0, maxEntries: 10 })).toThrow();
    expect(() => createAccessCache({ ttlMs: 60_000, maxEntries: 0 })).toThrow();
  });
});
