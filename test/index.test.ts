import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Env without any MeetingInsights_* var, so the run never reaches the network. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("MeetingInsights_")) env[key] = value;
  }
  return env;
}

/** Starts the server, sends initialize, stops it with `signal` and returns what it wrote. */
async function runServer(extraEnv: Record<string, string>, signal: NodeJS.Signals = "SIGTERM") {
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: ROOT,
    env: { ...cleanEnv(), ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const response = new Promise<Record<string, unknown>>((resolve) => {
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const line = stdout.split("\n").find((l) => l.trim());
      if (stdout.includes("\n") && line) resolve(JSON.parse(line) as Record<string, unknown>);
    });
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));

  child.stdin.write(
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
  const message = await response;
  child.kill(signal);
  const code = await exited;
  return { message, code, stdout, stderr };
}

/** Levels of the logger lines on stderr (`<ISO time> LEVEL message`). */
function loggedLevels(stderr: string): string[] {
  return [...stderr.matchAll(/^\S+Z (DEBUG|INFO|WARN|ERROR) /gm)].map((m) => m[1]!);
}

/** Placeholder credentials: the server starts but no test calls a tool, so nothing is fetched. */
const VALID_ENV = {
  MeetingInsights_CLIENT_ID: "client-id",
  MeetingInsights_CLIENT_SECRET: "client-secret-value",
  MeetingInsights_HOST: "api.example.com",
};

describe("stdio entry (src/index.ts)", () => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    it(`answers initialize over stdio and exits 0 on ${signal}`, async () => {
      const { message, code, stdout, stderr } = await runServer({}, signal);
      expect(message).toMatchObject({
        id: 1,
        result: { serverInfo: { name: "meeting-insights-mcp", version: pkg.version } },
      });
      expect(code).toBe(0);
      // Missing config is reported on stderr (names only), stdout carries only protocol lines.
      expect(stderr).toContain("MeetingInsights_CLIENT_ID");
      expect(stderr).not.toContain("MeetingInsights_HOST");
      for (const line of stdout.split("\n").filter((l) => l.trim())) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    }, 20_000);
  }

  describe("MeetingInsights_LOG_LEVEL reaches the logger", () => {
    it("logs warn and info lines by default", async () => {
      const { stderr } = await runServer({});
      expect(loggedLevels(stderr)).toEqual(expect.arrayContaining(["WARN", "INFO"]));
    }, 20_000);

    it("with an invalid config, warn keeps the config warning and drops info lines", async () => {
      const { code, stderr } = await runServer({ MeetingInsights_LOG_LEVEL: "warn" });
      expect(code).toBe(0);
      expect(stderr).toContain("WARN configuration incomplete");
      expect(loggedLevels(stderr)).not.toContain("INFO");
    }, 20_000);

    it("with an invalid config, error drops the config warning too", async () => {
      const { code, stderr } = await runServer({ MeetingInsights_LOG_LEVEL: "error" });
      expect(code).toBe(0);
      expect(loggedLevels(stderr)).toEqual([]);
    }, 20_000);

    it("with a valid config, info lines appear by default and not at warn", async () => {
      const quiet = await runServer({ ...VALID_ENV, MeetingInsights_LOG_LEVEL: "warn" });
      expect(quiet.code).toBe(0);
      expect(loggedLevels(quiet.stderr)).toEqual([]);
      const normal = await runServer(VALID_ENV);
      expect(loggedLevels(normal.stderr)).toContain("INFO");
      expect(normal.stderr).not.toContain(VALID_ENV.MeetingInsights_CLIENT_SECRET);
    }, 40_000);
  });
});
