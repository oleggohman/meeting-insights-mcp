import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { DEFAULT_HOST, DEFAULT_IAM_HOST } from "../src/config.js";
import { VERSION } from "../src/version.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BUNDLE = join(ROOT, "dist", "index.js");

const ENV_VARS = [
  "MeetingInsights_CLIENT_ID",
  "MeetingInsights_CLIENT_SECRET",
  "MeetingInsights_HOST",
  "MeetingInsights_IAM_HOST",
  "MeetingInsights_TIMEOUT_MS",
  "MeetingInsights_LOG_LEVEL",
];

const USER_CONFIG = {
  client_id: {
    type: "string",
    title: "Client ID",
    description:
      "Client ID of the Meeting Insights API application (Admin Settings → Integrations → API Configuration)",
    required: true,
  },
  client_secret: {
    type: "string",
    title: "Client secret",
    description: "Client secret of that API application",
    required: true,
    sensitive: true,
  },
  host: {
    type: "string",
    title: "Meeting Insights host",
    description:
      "API host, e.g. emea.meetinginsights.com (EMEA SaaS). Change it for other regions or installations.",
    default: "emea.meetinginsights.com",
  },
  iam_host: {
    type: "string",
    title: "IAM (token) host",
    description: "Token endpoint host. Keep the default unless AudioCodes gave you another one.",
    default: "iam.audiocodesaas.com",
  },
};

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(ROOT, path), "utf8")) as Record<string, unknown>;
}

/** Env without any MeetingInsights_* var, so the run never reaches the network. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("MeetingInsights_")) env[key] = value;
  }
  return env;
}

describe("Claude Code plugin manifest", () => {
  it(".claude-plugin/plugin.json is valid and its version matches package.json and the server", () => {
    const manifest = readJson(".claude-plugin/plugin.json");
    expect(manifest).toMatchObject({
      name: "meeting-insights",
      version: pkg.version,
      author: { name: "oleggohman" },
      repository: "https://github.com/oleggohman/meeting-insights-mcp",
      homepage: "https://github.com/oleggohman/meeting-insights-mcp",
    });
    expect(typeof manifest.description).toBe("string");
    expect((manifest.description as string).length).toBeGreaterThan(0);
    // The project is MIT-licensed: package.json, the plugin manifest and LICENSE agree.
    expect(pkg.license).toBe("MIT");
    expect(manifest.license).toBe("MIT");
    expect(readFileSync(join(ROOT, "LICENSE"), "utf8")).toMatch(/^MIT License/);
    expect(VERSION).toBe(pkg.version);
  });

  it("plugin.json declares userConfig for the credentials and hosts", () => {
    const manifest = readJson(".claude-plugin/plugin.json");
    expect(manifest.userConfig).toEqual(USER_CONFIG);
    const config = manifest.userConfig as Record<string, Record<string, unknown>>;
    // Only the client secret is sensitive: masked, and stored in the macOS Keychain or, on other
    // platforms, in Claude Code's credentials file ~/.claude/.credentials.json; never in settings.json.
    expect(
      Object.entries(config)
        .filter(([, v]) => v.sensitive === true)
        .map(([k]) => k),
    ).toEqual(["client_secret"]);
    // The plugin defaults must match the server's own defaults.
    expect(config.host?.default).toBe(DEFAULT_HOST);
    expect(config.iam_host?.default).toBe(DEFAULT_IAM_HOST);
    const allowedKeys = [
      "type",
      "title",
      "description",
      "required",
      "default",
      "sensitive",
      "options",
      "multiple",
      "min",
      "max",
    ];
    for (const [key, value] of Object.entries(config)) {
      expect(key).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
      for (const field of Object.keys(value)) {
        expect(allowedKeys, `userConfig.${key}.${field} is not an allowed option key`).toContain(
          field,
        );
      }
      expect(value.type).toBe("string");
      expect(typeof value.title).toBe("string");
      expect(typeof value.description).toBe("string");
    }
  });

  it(".mcp.json runs the bundle via node and maps userConfig and env vars into the server env", () => {
    const mcp = readJson(".mcp.json") as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    expect(Object.keys(mcp.mcpServers)).toEqual(["meeting-insights"]);
    const server = mcp.mcpServers["meeting-insights"]!;
    expect(server.command).toBe("node");
    expect(server.args).toEqual(["${CLAUDE_PLUGIN_ROOT}/dist/index.js"]);
    expect(server.env).toEqual({
      MeetingInsights_CLIENT_ID: "${user_config.client_id}",
      MeetingInsights_CLIENT_SECRET: "${user_config.client_secret}",
      MeetingInsights_HOST: "${user_config.host}",
      MeetingInsights_IAM_HOST: "${user_config.iam_host}",
      MeetingInsights_TIMEOUT_MS: "${MeetingInsights_TIMEOUT_MS:-}",
      MeetingInsights_LOG_LEVEL: "${MeetingInsights_LOG_LEVEL:-}",
    });
    expect(Object.keys(server.env).sort()).toEqual([...ENV_VARS].sort());
  });

  it("every ${user_config.X} in .mcp.json has a userConfig entry, and every entry is used", () => {
    const raw = readFileSync(join(ROOT, ".mcp.json"), "utf8");
    const referenced = new Set([...raw.matchAll(/\$\{user_config\.([^}]+)\}/g)].map((m) => m[1]!));
    const declared = Object.keys(readJson(".claude-plugin/plugin.json").userConfig as object);
    expect([...referenced].sort()).toEqual([...declared].sort());
  });

  it("skills/meeting-insights/SKILL.md frontmatter version matches package.json", () => {
    const skill = readFileSync(join(ROOT, "skills", "meeting-insights", "SKILL.md"), "utf8");
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1];
    expect(frontmatter, "SKILL.md must start with a YAML frontmatter block").toBeDefined();
    const version = /^version:\s*["']?([^"'\s]+)["']?\s*$/m.exec(frontmatter!)?.[1];
    expect(version).toBe(pkg.version);
  });
});

/**
 * Reads a zip archive's entries without a dependency, checking that each local header agrees with
 * its central-directory entry and that the end record is consistent, as a strict unzip would.
 */
function readZip(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(eocd, "end of central directory").toBe(buf.length - 22);
  const count = buf.readUInt16LE(eocd + 10);
  expect(buf.readUInt16LE(eocd + 8), "entries on this disk").toBe(count);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdStart = buf.readUInt32LE(eocd + 16);
  expect(cdStart + cdSize, "central directory ends at the end record").toBe(eocd);
  let at = cdStart;
  let expectedLocal = 0;
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(at), "central directory header").toBe(0x02014b50);
    const flags = buf.readUInt16LE(at + 8);
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const packedSize = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const mode = buf.readUInt32LE(at + 38) >>> 16;
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
    // UTF-8 names only: no encryption, no data descriptor; deflate; a regular rw-r--r-- file.
    expect(flags, `flags of ${name}`).toBe(0x0800);
    expect(method, `method of ${name}`).toBe(8);
    expect(mode, `mode of ${name}`).toBe(0o100644);
    // Entries are back to back, and the local header repeats the central entry.
    expect(local, `offset of ${name}`).toBe(expectedLocal);
    expect(buf.readUInt32LE(local), `local header of ${name}`).toBe(0x04034b50);
    expect(buf.readUInt16LE(local + 6), `local flags of ${name}`).toBe(flags);
    expect(buf.readUInt16LE(local + 8), `local method of ${name}`).toBe(method);
    expect(buf.readUInt32LE(local + 14), `local crc of ${name}`).toBe(crc);
    expect(buf.readUInt32LE(local + 18), `local compressed size of ${name}`).toBe(packedSize);
    expect(buf.readUInt32LE(local + 22), `local size of ${name}`).toBe(size);
    const localNameLen = buf.readUInt16LE(local + 26);
    expect(buf.toString("utf8", local + 30, local + 30 + localNameLen), "local name").toBe(name);
    const dataAt = local + 30 + localNameLen + buf.readUInt16LE(local + 28);
    const data = inflateRawSync(buf.subarray(dataAt, dataAt + packedSize));
    expect(data.length, name).toBe(size);
    expect(crc32(data) >>> 0, `crc of ${name}`).toBe(crc);
    entries.set(name, Buffer.from(data));
    expectedLocal = dataAt + packedSize;
    at += 46 + nameLen + extraLen + commentLen;
  }
  expect(expectedLocal, "central directory follows the last entry").toBe(cdStart);
  expect(at, "central directory size").toBe(eocd);
  return entries;
}

describe("Claude Desktop extension (.mcpb)", () => {
  const manifest = () => readJson("mcpb/manifest.json");

  it("mcpb/manifest.json follows MCPB manifest 0.3 and matches package.json", () => {
    expect(manifest()).toMatchObject({
      manifest_version: "0.3",
      name: "meeting-insights",
      display_name: "Meeting Insights",
      version: pkg.version,
      author: { name: "oleggohman" },
      homepage: "https://github.com/oleggohman/meeting-insights-mcp",
      repository: { type: "git", url: "https://github.com/oleggohman/meeting-insights-mcp" },
      license: "MIT",
      compatibility: { platforms: ["darwin", "win32", "linux"], runtimes: { node: ">=20.0.0" } },
    });
    expect(manifest().description).toBe(readJson(".claude-plugin/plugin.json").description);
  });

  it("runs the bundle with node from the extension directory", () => {
    expect(manifest().server).toEqual({
      type: "node",
      entry_point: "server/index.mjs",
      mcp_config: {
        command: "node",
        args: ["${__dirname}/server/index.mjs"],
        env: {
          MeetingInsights_CLIENT_ID: "${user_config.client_id}",
          MeetingInsights_CLIENT_SECRET: "${user_config.client_secret}",
          MeetingInsights_HOST: "${user_config.host}",
          MeetingInsights_IAM_HOST: "${user_config.iam_host}",
        },
      },
    });
  });

  it("user_config is the plugin's userConfig: same fields, defaults, and only the secret sensitive", () => {
    expect(manifest().user_config).toEqual(USER_CONFIG);
    const config = manifest().user_config as Record<string, Record<string, unknown>>;
    expect(config.host?.default).toBe(DEFAULT_HOST);
    expect(config.iam_host?.default).toBe(DEFAULT_IAM_HOST);
    expect(
      Object.entries(config)
        .filter(([, v]) => v.sensitive === true)
        .map(([k]) => k),
    ).toEqual(["client_secret"]);
    const raw = readFileSync(join(ROOT, "mcpb", "manifest.json"), "utf8");
    const referenced = new Set([...raw.matchAll(/\$\{user_config\.([^}]+)\}/g)].map((m) => m[1]!));
    expect([...referenced].sort()).toEqual(Object.keys(config).sort());
  });

  it("*.mcpb archives are git-ignored", () => {
    const status = spawnSync("git", ["check-ignore", "-q", "meeting-insights-0.0.0.mcpb"], {
      cwd: ROOT,
    }).status;
    expect(status).toBe(0);
  });

  describe("npm run pack:mcpb", () => {
    let dir: string | undefined;
    afterEach(() => {
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    });

    const pack = (out: string) =>
      spawnSync(process.execPath, [join(ROOT, "scripts", "pack-mcpb.mjs"), out], {
        cwd: ROOT,
        encoding: "utf8",
      });

    it("packs the manifest, the committed bundle and the licence files, nothing else", () => {
      dir = mkdtempSync(join(tmpdir(), "mi-mcpb-"));
      const out = join(dir, "x.mcpb");
      const result = pack(out);
      expect(result.status, result.stderr).toBe(0);
      const entries = readZip(readFileSync(out));
      expect([...entries.keys()].sort()).toEqual(
        ["LICENSE", "README.md", "THIRD_PARTY_NOTICES", "manifest.json", "server/index.mjs"].sort(),
      );
      expect(entries.get("server/index.mjs")!.equals(readFileSync(BUNDLE))).toBe(true);
      expect(
        entries.get("manifest.json")!.equals(readFileSync(join(ROOT, "mcpb", "manifest.json"))),
      ).toBe(true);
      expect(entries.get("LICENSE")!.equals(readFileSync(join(ROOT, "LICENSE")))).toBe(true);
    }, 30_000);

    it("the unpacked server starts as ESM without a package.json, also with no syntax detection", async () => {
      // Node before 20.19 / 22.7 loads a .js file without a package.json as CommonJS; the bundle is ESM.
      dir = mkdtempSync(join(tmpdir(), "mi-mcpb-"));
      const out = join(dir, "x.mcpb");
      expect(pack(out).status).toBe(0);
      const entries = readZip(readFileSync(out));
      const server = join(dir, "server");
      mkdirSync(server);
      for (const [name, data] of entries) writeFileSync(join(dir, name), data);
      const manifest = JSON.parse(entries.get("manifest.json")!.toString("utf8")) as {
        server: { entry_point: string; mcp_config: { args: string[] } };
      };
      const entry = join(dir, manifest.server.entry_point);
      expect(manifest.server.mcp_config.args).toEqual([
        `\${__dirname}/${manifest.server.entry_point}`,
      ]);
      const proc = spawn(process.execPath, ["--no-experimental-detect-module", entry], {
        cwd: dir,
        env: cleanEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      try {
        const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
          proc.on("exit", (code) => reject(new Error(`exited early (${code}): ${stderr}`)));
          proc.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString();
            const line = stdout.split("\n").find((l) => l.trim());
            if (stdout.includes("\n") && line) resolve(JSON.parse(line) as Record<string, unknown>);
          });
          proc.stdin.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "t", version: "0" },
              },
            })}\n`,
          );
        });
        expect(reply).toMatchObject({
          id: 1,
          result: { serverInfo: { name: "meeting-insights-mcp", version: pkg.version } },
        });
      } finally {
        proc.kill("SIGKILL");
      }
    }, 30_000);

    it("is reproducible: two packs are byte-identical", () => {
      dir = mkdtempSync(join(tmpdir(), "mi-mcpb-"));
      const a = join(dir, "a.mcpb");
      const b = join(dir, "b.mcpb");
      expect(pack(a).status).toBe(0);
      expect(pack(b).status).toBe(0);
      expect(readFileSync(a).equals(readFileSync(b))).toBe(true);
    }, 30_000);

    it("defaults to meeting-insights-<version>.mcpb at the repo root", async () => {
      const { defaultOutfile } = await import("../scripts/pack-mcpb.mjs");
      expect(defaultOutfile()).toBe(join(ROOT, `meeting-insights-${pkg.version}.mcpb`));
    });
  });
});

describe("npx / GitHub install", () => {
  it("package.json exposes the bundle as the meeting-insights-mcp bin", () => {
    // `npx -y github:oleggohman/meeting-insights-mcp#<tag>` runs this bin, e.g. from LiteLLM.
    expect(pkg).toHaveProperty("bin", { "meeting-insights-mcp": "dist/index.js" });
  });

  it("package.json publishes only the runtime files", () => {
    expect(pkg).toHaveProperty("files", [
      "dist/index.js",
      ".claude-plugin/",
      ".mcp.json",
      "skills/",
      "README.md",
      "LICENSE",
      "THIRD_PARTY_NOTICES",
    ]);
  });
});

describe("dist/index.js bundle", () => {
  const source = readFileSync(BUNDLE, "utf8");

  it("THIRD_PARTY_NOTICES names every package bundled into dist/index.js, and only those", () => {
    // esbuild marks each bundled module with a `// node_modules/<pkg>/...` path comment.
    const bundled = new Set(
      [...source.matchAll(/^\/\/ node_modules\/((?:@[^/\s]+\/)?[^/\s]+)\//gm)].map((m) => m[1]!),
    );
    expect(bundled.size).toBeGreaterThan(0);
    expect(bundled).toContain("@modelcontextprotocol/sdk");
    const notices = readFileSync(join(ROOT, "THIRD_PARTY_NOTICES"), "utf8");
    // Each entry starts with a "<name> <version> (<licence id>)" header line.
    const listed = new Set(
      [...notices.matchAll(/^(\S+) \d+\.\d+\.\d+\S* \([^)]+\)$/gm)].map((m) => m[1]!),
    );
    for (const name of bundled) {
      const { version, license } = readJson(join("node_modules", name, "package.json")) as {
        version: string;
        license: string;
      };
      expect(notices, name).toContain(`\n${name} ${version} (${license})\n`);
    }
    expect([...listed].sort()).toEqual([...bundled].sort());
  });

  it("starts with a node shebang and the createRequire banner", () => {
    const lines = source.split("\n");
    expect(lines[0]).toBe("#!/usr/bin/env node");
    expect(source).toContain('import { createRequire } from "node:module";');
    expect(source).toContain("const require = createRequire(import.meta.url);");
  });

  it("has no absolute paths, no source map and the version inlined", () => {
    expect(source).not.toMatch(/\/Users\//);
    expect(source).not.toMatch(/\/home\//);
    expect(source).not.toContain(ROOT);
    // Every esbuild module path comment is repo-relative: no absolute or parent paths at all.
    const paths = source.split("\n").filter((line) => /^\/\/ \S+\.(?:[cm]?[jt]s|json)$/.test(line));
    expect(paths.length).toBeGreaterThan(10);
    for (const line of paths) expect(line).toMatch(/^\/\/ (?:node_modules|src)\//);
    expect(source).not.toMatch(/^\/\/ (?:\.\.?\/|\/|[A-Za-z]:[\\/])/m);
    expect(source).not.toContain("sourceMappingURL");
    expect(source).not.toContain("__MI_VERSION__");
    expect(source).toContain(JSON.stringify(pkg.version));
  });

  describe("check:dist", () => {
    let dir: string | undefined;
    afterEach(() => {
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    });

    const run = (...args: string[]) =>
      spawnSync(process.execPath, ["scripts/check-dist.mjs", ...args], {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 30_000,
      });

    it("exits 0 when the committed bundle matches a fresh build", () => {
      const result = run();
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
    }, 30_000);

    it("exits non-zero with a clear message when the bundle differs", () => {
      dir = mkdtempSync(join(tmpdir(), "mi-tampered-"));
      const copy = join(dir, "index.js");
      writeFileSync(copy, `${source}// tampered\n`);
      const result = run(copy);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("differs from a fresh build");
    }, 30_000);
  });

  describe("spawned outside the repo", () => {
    let child: ChildProcessWithoutNullStreams | undefined;
    let dir: string | undefined;

    afterEach(() => {
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child = undefined;
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    });

    it("answers initialize over stdio with the package version", async () => {
      // A copy in an empty temp dir proves the bundle needs neither node_modules nor package.json.
      dir = mkdtempSync(join(tmpdir(), "mi-bundle-"));
      const copy = join(dir, "index.js");
      copyFileSync(BUNDLE, copy);

      const proc = spawn(process.execPath, [copy], {
        cwd: dir,
        env: cleanEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      child = proc;
      let stdout = "";
      let stderr = "";
      proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      const response = new Promise<Record<string, unknown>>((resolve, reject) => {
        proc.on("exit", (code) => reject(new Error(`exited early (${code}): ${stderr}`)));
        proc.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
          const line = stdout.split("\n").find((l) => l.trim());
          if (stdout.includes("\n") && line) resolve(JSON.parse(line) as Record<string, unknown>);
        });
      });

      proc.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "0.0.0" },
          },
        })}\n`,
      );
      expect(await response).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        result: { serverInfo: { name: "meeting-insights-mcp", version: pkg.version } },
      });
      expect(stderr).toContain("MeetingInsights_CLIENT_ID");
    }, 20_000);
  });
});

describe("gateway Docker image and examples", () => {
  const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
  /** Non-comment, non-blank lines with line continuations joined. */
  const instructions = (text: string): string[] =>
    text
      .replace(/\\\n/g, " ")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));

  describe("Dockerfile", () => {
    // Read lazily, so a missing file fails these tests and not the whole suite.
    const dockerfile = (): string[] => instructions(read("Dockerfile"));
    const keyword = (name: string): string[] =>
      dockerfile().filter((line) => line.toUpperCase().startsWith(`${name} `));

    it("builds on an exactly pinned Node 22 Alpine tag", () => {
      expect(keyword("FROM")).toHaveLength(1);
      expect(keyword("FROM")[0]).toMatch(/^FROM node:22\.\d+\.\d+-alpine\d+\.\d+$/);
    });

    it("copies only the bundle, package.json and the licence files, never .env", () => {
      expect(keyword("ADD")).toEqual([]);
      const sources = keyword("COPY").flatMap((line) => {
        const parts = line
          .split(/\s+/)
          .slice(1)
          .filter((part) => !part.startsWith("--"));
        return parts.slice(0, -1);
      });
      expect(sources.sort()).toEqual(
        ["LICENSE", "THIRD_PARTY_NOTICES", "dist/index.js", "package.json"].sort(),
      );
      // A .env path anywhere (not `process.env` in the health check).
      expect(dockerfile().join("\n")).not.toMatch(/(?:^|[\s/"'])\.env\b/m);
    });

    it("runs as the non-root node user in gateway mode on port 8080", () => {
      expect(keyword("USER")).toEqual(["USER node"]);
      expect(keyword("ENV")).toContain("ENV MeetingInsights_MODE=gateway");
      expect(keyword("EXPOSE")).toEqual(["EXPOSE 8080"]);
      expect(keyword("CMD")).toEqual(['CMD ["node", "dist/index.js"]']);
      // USER comes before the command, so nothing runs as root at runtime.
      const lines = dockerfile();
      const userAt = lines.findIndex((line) => line.startsWith("USER "));
      const cmdAt = lines.findIndex((line) => line.startsWith("CMD "));
      expect(userAt).toBeGreaterThan(-1);
      expect(userAt).toBeLessThan(cmdAt);
    });

    it("health-checks /healthz with node fetch, without curl or wget", () => {
      const [healthcheck] = keyword("HEALTHCHECK");
      expect(healthcheck).toBeDefined();
      expect(healthcheck).toContain('CMD ["node", "-e"');
      expect(healthcheck).toContain("fetch(");
      expect(healthcheck).toContain("/healthz");
      expect(dockerfile().join("\n")).not.toMatch(/\b(curl|wget)\b/);
    });

    it("bakes in no credentials or gateway settings", () => {
      const env = keyword("ENV").join("\n") + keyword("ARG").join("\n");
      expect(env).not.toMatch(
        /CLIENT_ID|CLIENT_SECRET|GATEWAY_SECRET|AUTH_JWKS_URL|AUTH_ISSUER|AUTH_AUDIENCE|_HOST=/,
      );
    });
  });

  it(".dockerignore keeps secrets, git data, local tooling and node_modules out of the context", () => {
    const entries = instructions(read(".dockerignore"));
    for (const entry of [".env", ".env.*", "**/.env", "**/.env.*", ".git", ".claude", ".boost"]) {
      expect(entries, entry).toContain(entry);
    }
    expect(entries).toContain("node_modules");
  });

  describe("examples/gateway", () => {
    it("docker-compose.yml joins the external litellm-net network and publishes no host port", () => {
      const compose = read("examples/gateway/docker-compose.yml");
      expect(compose).toMatch(/^ {2}meeting-insights:$/m);
      expect(compose).toMatch(/^networks:\n {2}litellm-net:\n {4}external: true$/m);
      expect(compose).toMatch(/^ {4}networks:\n {6}- litellm-net$/m);
      expect(compose).not.toMatch(/^\s*ports:/m);
      expect(compose).toMatch(/^ {4}env_file:\n {6}- \.env$/m);
    });

    it("litellm-config.yaml signs calls with mcp_jwt_signer and sends the gateway secret from os.environ", () => {
      const config = read("examples/gateway/litellm-config.yaml");
      expect(config).toMatch(/guardrail: mcp_jwt_signer$/m);
      expect(config).toMatch(/mode: "pre_mcp_call"$/m);
      expect(config).toMatch(/issuer: "https:\/\/litellm\.internal"$/m);
      expect(config).toMatch(/audience: "meeting-insights"$/m);
      expect(config).toMatch(/^ {2}meeting_insights:$/m);
      expect(config).toMatch(/url: "http:\/\/meeting-insights:8080\/mcp"$/m);
      expect(config).toMatch(/transport: "http"$/m);
      expect(config).toMatch(
        /static_headers:\n\s+X-MeetingInsights-Gateway-Secret: "os\.environ\/MEETING_INSIGHTS_GATEWAY_SECRET"$/m,
      );
    });

    it(".env.example matches the LiteLLM example and holds placeholders only", () => {
      const lines = instructions(read("examples/gateway/.env.example"));
      const env = Object.fromEntries(
        lines.map((line) => {
          const at = line.indexOf("=");
          return [line.slice(0, at), line.slice(at + 1)];
        }),
      );
      expect(Object.keys(env).sort()).toEqual(
        [
          "MeetingInsights_AUTH_AUDIENCE",
          "MeetingInsights_AUTH_ISSUER",
          "MeetingInsights_AUTH_JWKS_URL",
          "MeetingInsights_CLIENT_ID",
          "MeetingInsights_CLIENT_SECRET",
          "MeetingInsights_GATEWAY_SECRET",
          "MeetingInsights_HOST",
          "MeetingInsights_IAM_HOST",
        ].sort(),
      );
      expect(env.MeetingInsights_AUTH_JWKS_URL).toBe("http://litellm:4000/.well-known/jwks.json");
      expect(env.MeetingInsights_AUTH_ISSUER).toBe("https://litellm.internal");
      expect(env.MeetingInsights_AUTH_AUDIENCE).toBe("meeting-insights");
      expect(env.MeetingInsights_HOST).toBe(DEFAULT_HOST);
      expect(env.MeetingInsights_IAM_HOST).toBe(DEFAULT_IAM_HOST);
      for (const key of [
        "MeetingInsights_CLIENT_ID",
        "MeetingInsights_CLIENT_SECRET",
        "MeetingInsights_GATEWAY_SECRET",
      ]) {
        expect(env[key], key).toMatch(/^<[a-z0-9 -]+>$/);
      }
    });

    it("the .env.example file is not git-ignored, a real .env next to it is", () => {
      const check = (path: string): number =>
        spawnSync("git", ["check-ignore", "-q", path], { cwd: ROOT }).status ?? -1;
      expect(check("examples/gateway/.env.example")).toBe(1);
      expect(check("examples/gateway/.env")).toBe(0);
    });
  });
});
