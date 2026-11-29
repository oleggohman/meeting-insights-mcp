import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, redact } from "../src/logger.js";

const SECRET = "s3cr3t-placeholder-value";

function capture(level: "debug" | "info" | "warn" | "error" = "debug", secrets: string[] = []) {
  const lines: string[] = [];
  const logger = createLogger({ level, secrets, write: (line) => lines.push(line) });
  return { logger, lines };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createLogger", () => {
  it("writes to stderr by default and never to stdout", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const logger = createLogger({ level: "debug" });
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    expect(stderr).toHaveBeenCalledTimes(4);
    expect(stdout).not.toHaveBeenCalled();
    expect(String(stderr.mock.calls[0]?.[0])).toMatch(/\n$/);
  });

  it("formats level, message and data on one line", () => {
    const { logger, lines } = capture();
    logger.info("token refreshed", { expiresIn: 900 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\S+ INFO token refreshed {"expiresIn":900}\n$/);
  });

  it.each([
    ["debug", 4],
    ["info", 3],
    ["warn", 2],
    ["error", 1],
  ] as const)("level %s emits %i of 4 messages", (level, count) => {
    const { logger, lines } = capture(level);
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    expect(lines).toHaveLength(count);
  });

  it("redacts the configured secret in message and data", () => {
    const { logger, lines } = capture("debug", [SECRET]);
    logger.error(`failed with ${SECRET}`, { body: `x${SECRET}y` });
    expect(lines[0]).not.toContain(SECRET);
    expect(lines[0]).toContain("[REDACTED]");
  });

  it("redacts Bearer tokens", () => {
    const { logger, lines } = capture();
    logger.info("request", { headers: { Authorization: "Bearer eyJhbGciOi.abc-def_123" } });
    expect(lines[0]).not.toContain("eyJhbGciOi");
    expect(lines[0]).toContain("Bearer [REDACTED]");
  });

  it.each(["access_token", "refresh_token", "id_token", "client_secret"])(
    "redacts the %s field in objects, JSON strings and form bodies",
    (field) => {
      const { logger, lines } = capture();
      logger.info("obj", { [field]: "tok-value-1" });
      logger.info("json", { body: JSON.stringify({ [field]: "tok-value-2" }) });
      logger.info(`form ${field}=tok-value-3&grant_type=client_credentials`);
      for (const line of lines) expect(line).not.toMatch(/tok-value-\d/);
      expect(lines[2]).toContain("grant_type=client_credentials");
    },
  );

  it("logs Error objects by name and message", () => {
    const { logger, lines } = capture("debug", [SECRET]);
    logger.error("boom", new TypeError(`bad ${SECRET}`));
    expect(lines[0]).toContain("TypeError");
    expect(lines[0]).toContain("bad [REDACTED]");
    expect(lines[0]).not.toContain(SECRET);
  });

  it("redacts a secret with quotes or backslashes inside serialized data", () => {
    const secret = 'pa"ss\\wo\nrd';
    const { logger, lines } = capture("debug", [secret]);
    logger.error(`plain ${secret}`, { body: `x${secret}y`, cause: new Error(`bad ${secret}`) });
    expect(lines[0]).not.toContain(secret);
    expect(lines[0]).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(lines[0]).not.toContain("wo");
    expect(lines[0]!.match(/\[REDACTED\]/g)).toHaveLength(3);
  });

  it("ignores empty secrets", () => {
    const { logger, lines } = capture("debug", [""]);
    logger.info("plain");
    expect(lines[0]).toContain("plain");
  });
});

describe("redact", () => {
  it("leaves harmless text untouched", () => {
    expect(redact("GET /recordings?limit=1 -> 200", [SECRET])).toBe(
      "GET /recordings?limit=1 -> 200",
    );
  });
});
