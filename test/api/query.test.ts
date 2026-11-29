import { describe, expect, it } from "vitest";
import { buildQuery } from "../../src/api/query.js";

describe("buildQuery", () => {
  it("returns an empty string for no params", () => {
    expect(buildQuery({})).toBe("");
  });

  it("returns an empty string when every value is undefined", () => {
    expect(buildQuery({ from: undefined, limit: undefined })).toBe("");
  });

  it("skips undefined values and prefixes with ?", () => {
    expect(buildQuery({ from: "2025-01-01T00:00:00Z", to: undefined, limit: 5 })).toBe(
      "?from=2025-01-01T00%3A00%3A00Z&limit=5",
    );
  });

  it("repeats array values", () => {
    expect(buildQuery({ ownersUpns: ["a@example.com", "b@example.com"] })).toBe(
      "?ownersUpns=a%40example.com&ownersUpns=b%40example.com",
    );
  });

  it("skips empty arrays", () => {
    expect(buildQuery({ ownersUpns: [], limit: 1 })).toBe("?limit=1");
  });

  it("serializes booleans as true/false", () => {
    expect(buildQuery({ withContent: true, includeFailed: false })).toBe(
      "?withContent=true&includeFailed=false",
    );
  });

  it("serializes numbers, including 0 and negatives", () => {
    expect(buildQuery({ page: 0, sortDirection: -1 })).toBe("?page=0&sortDirection=-1");
  });

  it("keeps empty strings", () => {
    expect(buildQuery({ item: "" })).toBe("?item=");
  });

  it("URL-encodes UPNs with @ and +", () => {
    const query = buildQuery({ participants: ["first.last+tag@example.com"] });
    expect(query).toBe("?participants=first.last%2Btag%40example.com");
    expect(new URLSearchParams(query).get("participants")).toBe("first.last+tag@example.com");
  });

  it("encodes spaces and reserved characters", () => {
    const query = buildQuery({ description: "a b&c=d" });
    expect(new URLSearchParams(query).get("description")).toBe("a b&c=d");
    expect(query).not.toContain("&c=");
  });
});
