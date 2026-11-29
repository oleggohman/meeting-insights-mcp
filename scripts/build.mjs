// Deterministic esbuild bundle: src/index.ts -> one self-contained ESM file (dist/index.js by default).
// Usage: node scripts/build.mjs [outfile]
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Builds the bundle into `outfile` (absolute, or relative to the repo root). */
export async function buildBundle(outfile = "dist/index.js") {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
  await build({
    absWorkingDir: ROOT,
    entryPoints: ["src/index.ts"],
    outfile: resolve(ROOT, outfile),
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    sourcemap: false,
    minify: false,
    legalComments: "none",
    charset: "utf8",
    logLevel: "warning",
    // The version is inlined, so the bundle never reads package.json at runtime.
    define: { __MI_VERSION__: JSON.stringify(pkg.version) },
    banner: {
      js: [
        "#!/usr/bin/env node",
        // CJS dependencies (ajv etc.) call require(); ESM has none, so provide one.
        'import { createRequire } from "node:module";',
        "const require = createRequire(import.meta.url);",
      ].join("\n"),
    },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildBundle(process.argv[2]);
}
