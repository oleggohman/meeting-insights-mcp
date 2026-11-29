// Fails when the committed bundle differs from a fresh build of the current sources.
// Usage: node scripts/check-dist.mjs [committed-bundle]   (default: dist/index.js)
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBundle } from "./build.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const committed = resolve(ROOT, process.argv[2] ?? "dist/index.js");

const dir = mkdtempSync(join(tmpdir(), "mi-check-dist-"));
let code = 0;
try {
  const fresh = join(dir, "index.js");
  await buildBundle(fresh);
  let current;
  try {
    current = readFileSync(committed);
  } catch {
    current = undefined;
  }
  if (!current) {
    console.error(`check:dist: ${committed} is missing; run \`npm run build\` and commit it.`);
    code = 1;
  } else if (!current.equals(readFileSync(fresh))) {
    console.error(
      `check:dist: ${committed} differs from a fresh build of src/; run \`npm run build\` and commit dist/index.js.`,
    );
    code = 1;
  } else {
    console.log(`check:dist: ${committed} matches a fresh build`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exitCode = code;
