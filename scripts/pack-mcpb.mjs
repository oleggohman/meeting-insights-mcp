// Packs the Claude Desktop extension: mcpb/manifest.json plus the committed bundle into one .mcpb (zip).
// Usage: node scripts/pack-mcpb.mjs [outfile]   (default: meeting-insights-<version>.mcpb at the repo root)
// No dependency: a small deterministic zip writer (fixed timestamps, fixed order), so two packs of the
// same commit are byte-identical. Node 22.2+ (zlib.crc32), like the rest of the development tooling.
import { Buffer } from "node:buffer";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Archive path -> repo path, in archive order. */
const FILES = [
  ["manifest.json", "mcpb/manifest.json"],
  // .mjs: the bundle is ESM and the archive has no package.json with "type": "module".
  ["server/index.mjs", "dist/index.js"],
  ["LICENSE", "LICENSE"],
  ["THIRD_PARTY_NOTICES", "THIRD_PARTY_NOTICES"],
  ["README.md", "README.md"],
];

// 1980-01-01 00:00:00 in MS-DOS format: the earliest zip date, used for every entry.
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1;

export function defaultOutfile() {
  const { version } = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
  return resolve(ROOT, `meeting-insights-${version}.mcpb`);
}

/** Builds the zip bytes for [name, data] pairs. */
function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const packed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed: 2.0 (deflate)
    local.writeUInt16LE(0x0800, 6); // flags: UTF-8 names
    local.writeUInt16LE(8, 8); // method: deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, packed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, zip 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file, rw-r--r--
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + packed.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** Writes the .mcpb to `outfile` (absolute, or relative to the repo root) and returns its path. */
export function packMcpb(outfile = defaultOutfile()) {
  const out = resolve(ROOT, outfile);
  writeFileSync(out, zip(FILES.map(([name, path]) => [name, readFileSync(resolve(ROOT, path))])));
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(`pack:mcpb: wrote ${packMcpb(process.argv[2])}`);
}
