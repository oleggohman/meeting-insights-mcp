import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };

// Proves the toolchain works: vitest runs, TS compiles, JSON imports resolve.
describe("scaffold", () => {
  it("runs vitest", () => {
    expect(1 + 1).toBe(2);
  });

  it("reads package.json as an ESM module", () => {
    expect(pkg.type).toBe("module");
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
