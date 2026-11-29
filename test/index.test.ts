import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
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

const GATEWAY_SECRET = "gateway-secret-placeholder-0123456789abcdef";

/** Gateway settings; the JWKS URL points at a closed local port and is never fetched. */
function gatewayEnv(port: number): Record<string, string> {
  return {
    ...VALID_ENV,
    MeetingInsights_MODE: "gateway",
    MeetingInsights_HTTP_HOST: "127.0.0.1",
    MeetingInsights_HTTP_PORT: String(port),
    MeetingInsights_AUTH_JWKS_URL: "http://127.0.0.1:9/.well-known/jwks.json",
    MeetingInsights_AUTH_ISSUER: "https://issuer.example.com",
    MeetingInsights_AUTH_AUDIENCE: "meeting-insights",
    MeetingInsights_GATEWAY_SECRET: GATEWAY_SECRET,
  };
}

/** A port that was free a moment ago on 127.0.0.1. */
async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Children spawned by spawnEntry; killed after each test so a failure leaves none behind. */
const spawned: ReturnType<typeof spawn>[] = [];
afterEach(() => {
  for (const child of spawned.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

/** Spawns the entry point, writes a stdio initialize and collects its output. */
function spawnEntry(env: Record<string, string>) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: ROOT,
    env: { ...cleanEnv(), ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  spawned.push(child);
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => (out.stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (out.stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  // Gateway mode must ignore stdio; an EPIPE after an early exit is expected.
  child.stdin.on("error", () => undefined);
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
  return { child, out, exited };
}

/** Resolves once `check` holds, or rejects after `ms`. */
async function waitFor(check: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("gateway entry (src/index.ts)", () => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    it(`listens on the configured port, answers /healthz and exits 0 on ${signal}`, async () => {
      const port = await freePort();
      const { child, out, exited } = spawnEntry(gatewayEnv(port));
      try {
        await waitFor(() => out.stderr.includes("listening on"));
        const res = await fetch(`http://127.0.0.1:${port}/healthz`);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("ok");
      } finally {
        child.kill(signal);
      }
      expect(await exited).toBe(0);
      // No MCP on stdout; startup logs name mode and address only, never secrets.
      expect(out.stdout).toBe("");
      expect(out.stderr).toContain(`127.0.0.1:${port}`);
      expect(out.stderr).toContain("gateway");
      expect(out.stderr).not.toContain(GATEWAY_SECRET);
      expect(out.stderr).not.toContain(VALID_ENV.MeetingInsights_CLIENT_SECRET);
    }, 20_000);
  }

  it.each([
    [
      "missing gateway settings",
      { MeetingInsights_AUTH_ISSUER: "" },
      "MeetingInsights_AUTH_ISSUER",
    ],
    ["missing API credentials", { MeetingInsights_CLIENT_ID: "" }, "MeetingInsights_CLIENT_ID"],
  ])(
    "exits non-zero with %s and does not speak MCP",
    async (_label, override, name) => {
      const { out, exited } = spawnEntry({ ...gatewayEnv(await freePort()), ...override });
      const code = await exited;
      expect(code).not.toBe(0);
      expect(code).not.toBeNull();
      expect(out.stdout).toBe("");
      expect(out.stderr).toContain(name);
      expect(out.stderr).not.toContain(GATEWAY_SECRET);
      expect(out.stderr).not.toContain(VALID_ENV.MeetingInsights_CLIENT_SECRET);
    },
    20_000,
  );

  it("never echoes a too-short gateway secret", async () => {
    const short = "short-gateway-secret";
    const { out, exited } = spawnEntry({
      ...gatewayEnv(await freePort()),
      MeetingInsights_GATEWAY_SECRET: short,
    });
    expect(await exited).not.toBe(0);
    expect(out.stderr).toContain("MeetingInsights_GATEWAY_SECRET");
    expect(out.stderr).not.toContain(short);
  }, 20_000);

  it("exits non-zero for an unknown mode and does not speak MCP", async () => {
    const { out, exited } = spawnEntry({ ...VALID_ENV, MeetingInsights_MODE: "http" });
    expect(await exited).not.toBe(0);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("MeetingInsights_MODE");
  }, 20_000);

  it("explicit local mode still serves stdio with the config error", async () => {
    const { message, code, stderr } = await runServer({ MeetingInsights_MODE: "local" });
    expect(message).toMatchObject({
      id: 1,
      result: { serverInfo: { name: "meeting-insights-mcp" } },
    });
    expect(code).toBe(0);
    expect(stderr).toContain("MeetingInsights_CLIENT_ID");
  }, 20_000);
});
