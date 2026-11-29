import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { DEFAULT_HOST, loadConfig, type Config } from "../src/config.js";

const SECRET = "s3cr3t-placeholder-value";

const baseEnv = {
  MeetingInsights_CLIENT_ID: "client-id-placeholder",
  MeetingInsights_CLIENT_SECRET: SECRET,
  MeetingInsights_HOST: "api.example.com",
};

function ok(env: Record<string, string | undefined>): Config {
  const result = loadConfig(env);
  if (!result.ok) throw new Error(`expected ok, got: ${result.errors.join("; ")}`);
  return result.config;
}

function errors(env: Record<string, string | undefined>): string[] {
  const result = loadConfig(env);
  if (result.ok) throw new Error("expected config errors");
  return result.errors;
}

describe("loadConfig", () => {
  it("loads all vars when present", () => {
    const config = ok({
      ...baseEnv,
      MeetingInsights_IAM_HOST: "iam.example.com",
      MeetingInsights_TIMEOUT_MS: "5000",
      MeetingInsights_LOG_LEVEL: "debug",
    });
    expect(config.clientId).toBe("client-id-placeholder");
    expect(config.clientSecret).toBe(SECRET);
    expect(config.host).toBe("api.example.com");
    expect(config.iamHost).toBe("iam.example.com");
    expect(config.timeoutMs).toBe(5000);
    expect(config.logLevel).toBe("debug");
  });

  it.each([
    ["api.example.com", "api.example.com"],
    ["https://api.example.com", "api.example.com"],
    ["https://api.example.com/", "api.example.com"],
    ["api.example.com/", "api.example.com"],
    ["  HTTPS://API.Example.com/  ", "api.example.com"],
  ])("normalizes host %j", (input, expected) => {
    expect(ok({ ...baseEnv, MeetingInsights_HOST: input }).host).toBe(expected);
  });

  it("normalizes the IAM host the same way", () => {
    expect(ok({ ...baseEnv, MeetingInsights_IAM_HOST: "https://iam.example.com/" }).iamHost).toBe(
      "iam.example.com",
    );
  });

  it("defaults the IAM host, timeout and log level", () => {
    const config = ok(baseEnv);
    expect(config.iamHost).toBe("iam.audiocodesaas.com");
    expect(config.timeoutMs).toBe(30000);
    expect(config.logLevel).toBe("info");
  });

  it.each(["abc", "0", "-5", "1.5", "10ms", "1e3"])("rejects invalid timeout %j", (value) => {
    const errs = errors({ ...baseEnv, MeetingInsights_TIMEOUT_MS: value });
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("MeetingInsights_TIMEOUT_MS");
  });

  it.each(["2147483648", "4294967295", "4294967296", "9007199254740991"])(
    "rejects timeout %j above the largest timer Node supports",
    (value) => {
      const errs = errors({ ...baseEnv, MeetingInsights_TIMEOUT_MS: value });
      expect(errs).toEqual([
        "MeetingInsights_TIMEOUT_MS must be a positive integer (milliseconds), at most 2147483647",
      ]);
    },
  );

  it("accepts the largest supported timeout", () => {
    expect(ok({ ...baseEnv, MeetingInsights_TIMEOUT_MS: "2147483647" }).timeoutMs).toBe(2147483647);
  });

  it("returns the log level even when the config is invalid", () => {
    const result = loadConfig({ MeetingInsights_LOG_LEVEL: "DEBUG" });
    expect(result).toMatchObject({ ok: false, logLevel: "debug" });
    expect(loadConfig({})).toMatchObject({ ok: false, logLevel: "info" });
    expect(loadConfig({ MeetingInsights_LOG_LEVEL: "verbose" })).toMatchObject({
      ok: false,
      logLevel: "info",
    });
  });

  it("rejects an invalid log level", () => {
    const errs = errors({ ...baseEnv, MeetingInsights_LOG_LEVEL: "verbose" });
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("MeetingInsights_LOG_LEVEL");
  });

  it("accepts a log level case-insensitively", () => {
    expect(ok({ ...baseEnv, MeetingInsights_LOG_LEVEL: "WARN" }).logLevel).toBe("warn");
  });

  it("treats empty-string vars as unset", () => {
    const config = ok({
      ...baseEnv,
      MeetingInsights_IAM_HOST: "",
      MeetingInsights_TIMEOUT_MS: "",
      MeetingInsights_LOG_LEVEL: "",
    });
    expect(config.iamHost).toBe("iam.audiocodesaas.com");
    expect(config.timeoutMs).toBe(30000);
    expect(config.logLevel).toBe("info");

    const errs = errors({ ...baseEnv, MeetingInsights_CLIENT_SECRET: "" });
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("MeetingInsights_CLIENT_SECRET");
  });

  it("reports every missing required var by name without throwing", () => {
    const errs = errors({});
    const text = errs.join("\n");
    expect(text).toContain("MeetingInsights_CLIENT_ID");
    expect(text).toContain("MeetingInsights_CLIENT_SECRET");
    expect(text).not.toContain("MeetingInsights_HOST");
    expect(errs).toHaveLength(2);
  });

  it("reports missing vars and malformed values together", () => {
    const errs = errors({ MeetingInsights_HOST: "http://api.example.com" });
    expect(errs).toHaveLength(3);
    expect(errs.join("\n")).toContain("MeetingInsights_HOST");
  });

  it("defaults the API host to emea.meetinginsights.com when unset", () => {
    const env: Record<string, string | undefined> = { ...baseEnv };
    delete env.MeetingInsights_HOST;
    expect(ok(env).host).toBe("emea.meetinginsights.com");
    expect(DEFAULT_HOST).toBe("emea.meetinginsights.com");
  });

  it.each(["", "   "])("treats an empty API host %j as unset and applies the default", (value) => {
    expect(ok({ ...baseEnv, MeetingInsights_HOST: value }).host).toBe("emea.meetinginsights.com");
  });

  it("an explicit API host wins over the default", () => {
    expect(ok({ ...baseEnv, MeetingInsights_HOST: "https://api.example.com/" }).host).toBe(
      "api.example.com",
    );
  });

  it.each([
    "http://api.example.com",
    "user@api.example.com",
    "https://user:pw@api.example.com",
    "api.example.com/path",
    "https://api.example.com/api/integration/v1",
    "api.example.com:8443",
    "https://api.example.com:443",
    "api.example.com?x=1",
    "api.example.com/?x=1",
    "api.example.com#frag",
    "ftp://api.example.com",
    "https://",
    "localhost",
    "-bad.example.com",
    "api..example.com",
    "api.example.com.",
    "192.168.0.1",
    "api example.com",
  ])("rejects malformed host %j", (value) => {
    const errs = errors({ ...baseEnv, MeetingInsights_HOST: value });
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("MeetingInsights_HOST");
  });

  it("rejects a malformed IAM host", () => {
    const errs = errors({ ...baseEnv, MeetingInsights_IAM_HOST: "http://iam.example.com" });
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("MeetingInsights_IAM_HOST");
  });

  it("never echoes the secret in error messages", () => {
    const errs = errors({ ...baseEnv, MeetingInsights_HOST: SECRET });
    expect(errs.join("\n")).not.toContain(SECRET);
  });

  it("keeps the secret out of JSON.stringify, String() and inspect", () => {
    const config = ok(baseEnv);
    expect(JSON.stringify(config)).not.toContain(SECRET);
    expect(String(config)).not.toContain(SECRET);
    expect(`${config}`).not.toContain(SECRET);
    expect(inspect(config, { depth: 5 })).not.toContain(SECRET);
    expect(Object.keys(config)).not.toContain("clientSecret");
    // The other fields remain serializable.
    expect(JSON.parse(JSON.stringify(config))).toMatchObject({ host: "api.example.com" });
  });

  it("exposes only the env-derived fields and ignores unknown vars", () => {
    const config = ok({ ...baseEnv, MeetingInsights_UNKNOWN: "on" });
    expect(Object.keys(config)).toEqual(["clientId", "host", "iamHost", "timeoutMs", "logLevel"]);
  });
});
