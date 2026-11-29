// Server version: inlined at build time; tests (no build) fall back to package.json.
import pkg from "../package.json" with { type: "json" };

export const VERSION: string = typeof __MI_VERSION__ === "string" ? __MI_VERSION__ : pkg.version;
