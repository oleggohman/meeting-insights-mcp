import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
