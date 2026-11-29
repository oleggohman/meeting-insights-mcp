import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  canonicalEmail,
  DEFAULT_HOST,
  loadConfig,
  stripSpaces,
  type Config,
  type GatewaySettings,
} from "../src/config.js";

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

const GATEWAY_SECRET = "gateway-secret-placeholder-0123456789abcdef";

const gatewayEnv = {
  ...baseEnv,
  MeetingInsights_MODE: "gateway",
  MeetingInsights_AUTH_JWKS_URL: "http://litellm.example.com:4000/.well-known/jwks.json",
  MeetingInsights_AUTH_ISSUER: "https://issuer.example.com",
  MeetingInsights_AUTH_AUDIENCE: "meeting-insights",
  MeetingInsights_GATEWAY_SECRET: GATEWAY_SECRET,
};

function gateway(env: Record<string, string | undefined>): GatewaySettings {
  const result = loadConfig(env);
  if (!result.ok) throw new Error(`expected ok, got: ${result.errors.join("; ")}`);
  if (result.mode !== "gateway") throw new Error(`expected gateway mode, got ${result.mode}`);
  return result.config.gateway;
}

describe("loadConfig mode and gateway settings", () => {
  it.each([undefined, "", "  ", "local", "LOCAL"])(
    "defaults to local mode without gateway fields for MODE %j",
    (value) => {
      const result = loadConfig({ ...baseEnv, MeetingInsights_MODE: value });
      expect(result).toMatchObject({ ok: true, mode: "local" });
      if (!result.ok) throw new Error("expected ok");
      expect(result.config).not.toHaveProperty("gateway");
    },
  );

  it("ignores gateway vars in local mode, even invalid ones", () => {
    const result = loadConfig({
      ...baseEnv,
      MeetingInsights_HTTP_PORT: "not-a-port",
      MeetingInsights_GATEWAY_SECRET: "short",
    });
    expect(result).toMatchObject({ ok: true, mode: "local" });
  });

  it("loads all gateway settings", () => {
    const result = loadConfig({
      ...gatewayEnv,
      MeetingInsights_HTTP_HOST: "127.0.0.1",
      MeetingInsights_HTTP_PORT: "9090",
    });
    if (!result.ok || result.mode !== "gateway") throw new Error("expected gateway config");
    // The API key settings are unchanged in gateway mode.
    expect(result.config.clientSecret).toBe(SECRET);
    expect(result.config.host).toBe("api.example.com");
    expect(result.config.gateway).toMatchObject({
      httpHost: "127.0.0.1",
      httpPort: 9090,
      jwksUrl: "http://litellm.example.com:4000/.well-known/jwks.json",
      issuer: "https://issuer.example.com",
      audience: "meeting-insights",
    });
    expect(result.config.gateway.secret).toBe(GATEWAY_SECRET);
  });

  it("accepts the mode case-insensitively", () => {
    expect(loadConfig({ ...gatewayEnv, MeetingInsights_MODE: " Gateway " })).toMatchObject({
      ok: true,
      mode: "gateway",
    });
  });

  it("defaults the HTTP host to 0.0.0.0 and the port to 8080", () => {
    const settings = gateway(gatewayEnv);
    expect(settings.httpHost).toBe("0.0.0.0");
    expect(settings.httpPort).toBe(8080);
  });

  it.each([
    "MeetingInsights_AUTH_JWKS_URL",
    "MeetingInsights_AUTH_ISSUER",
    "MeetingInsights_AUTH_AUDIENCE",
    "MeetingInsights_GATEWAY_SECRET",
  ])("requires %s in gateway mode", (name) => {
    const errs = errors({ ...gatewayEnv, [name]: undefined });
    expect(errs).toEqual([`${name} is not set`]);
  });

  it("names every missing gateway setting together with the missing API keys", () => {
    const result = loadConfig({ MeetingInsights_MODE: "gateway" });
    expect(result).toMatchObject({ ok: false, mode: "gateway" });
    if (result.ok) throw new Error("expected errors");
    const text = result.errors.join("\n");
    for (const name of [
      "MeetingInsights_CLIENT_ID",
      "MeetingInsights_CLIENT_SECRET",
      "MeetingInsights_AUTH_JWKS_URL",
      "MeetingInsights_AUTH_ISSUER",
      "MeetingInsights_AUTH_AUDIENCE",
      "MeetingInsights_GATEWAY_SECRET",
    ]) {
      expect(text).toContain(name);
    }
    expect(result.errors).toHaveLength(6);
  });

  it("treats empty-string gateway vars as unset", () => {
    expect(
      gateway({ ...gatewayEnv, MeetingInsights_HTTP_HOST: "", MeetingInsights_HTTP_PORT: " " }),
    ).toMatchObject({ httpHost: "0.0.0.0", httpPort: 8080 });
    expect(errors({ ...gatewayEnv, MeetingInsights_AUTH_ISSUER: "  " })).toEqual([
      "MeetingInsights_AUTH_ISSUER is not set",
    ]);
    expect(errors({ ...gatewayEnv, MeetingInsights_GATEWAY_SECRET: "" })).toEqual([
      "MeetingInsights_GATEWAY_SECRET is not set",
    ]);
  });

  it("rejects a gateway secret shorter than 32 characters without echoing it", () => {
    const short = "x".repeat(31);
    const errs = errors({ ...gatewayEnv, MeetingInsights_GATEWAY_SECRET: short });
    expect(errs).toEqual(["MeetingInsights_GATEWAY_SECRET must be at least 32 characters"]);
    expect(errs.join("\n")).not.toContain(short);
    expect(gateway({ ...gatewayEnv, MeetingInsights_GATEWAY_SECRET: "y".repeat(32) }).secret).toBe(
      "y".repeat(32),
    );
  });

  it.each(["0", "65536", "-1", "80.5", "8080abc", "abc", "1e3"])(
    "rejects invalid HTTP port %j",
    (value) => {
      expect(errors({ ...gatewayEnv, MeetingInsights_HTTP_PORT: value })).toEqual([
        "MeetingInsights_HTTP_PORT must be an integer from 1 to 65535",
      ]);
    },
  );

  it.each(["1", "65535"])("accepts HTTP port %j", (value) => {
    expect(gateway({ ...gatewayEnv, MeetingInsights_HTTP_PORT: value }).httpPort).toBe(
      Number(value),
    );
  });

  it.each(["https://litellm.example.com/.well-known/jwks.json", "http://litellm:4000/jwks"])(
    "accepts JWKS URL %j",
    (value) => {
      expect(gateway({ ...gatewayEnv, MeetingInsights_AUTH_JWKS_URL: value }).jwksUrl).toBe(value);
    },
  );

  it.each([
    "litellm:4000/jwks",
    "ftp://litellm.example.com/jwks",
    "file:///etc/passwd",
    "https://user:pw@litellm.example.com/jwks",
    "not a url",
  ])("rejects JWKS URL %j", (value) => {
    expect(errors({ ...gatewayEnv, MeetingInsights_AUTH_JWKS_URL: value })).toEqual([
      "MeetingInsights_AUTH_JWKS_URL must be an http:// or https:// URL without credentials",
    ]);
  });

  it("rejects an unknown mode and marks it as invalid", () => {
    const result = loadConfig({ ...gatewayEnv, MeetingInsights_MODE: "remote" });
    expect(result).toMatchObject({
      ok: false,
      mode: "invalid",
      errors: ["MeetingInsights_MODE must be one of: local, gateway"],
    });
  });

  it("the failure branch carries the parsed mode", () => {
    expect(loadConfig({})).toMatchObject({ ok: false, mode: "local" });
    expect(loadConfig({ MeetingInsights_MODE: "local" })).toMatchObject({
      ok: false,
      mode: "local",
    });
    expect(loadConfig({ ...gatewayEnv, MeetingInsights_CLIENT_ID: undefined })).toMatchObject({
      ok: false,
      mode: "gateway",
    });
  });

  it("keeps the gateway secret out of JSON.stringify, String() and inspect", () => {
    const result = loadConfig(gatewayEnv);
    if (!result.ok) throw new Error("expected ok");
    expect(JSON.stringify(result)).not.toContain(GATEWAY_SECRET);
    expect(String(result.config)).not.toContain(GATEWAY_SECRET);
    expect(`${result.config.gateway}`).not.toContain(GATEWAY_SECRET);
    expect(inspect(result, { depth: 10 })).not.toContain(GATEWAY_SECRET);
    expect(inspect(result, { depth: 10 })).not.toContain(SECRET);
    if (result.mode !== "gateway") throw new Error("expected gateway mode");
    expect(Object.keys(result.config.gateway)).not.toContain("secret");
    expect(JSON.parse(JSON.stringify(result.config.gateway))).toMatchObject({
      audience: "meeting-insights",
    });
  });

  it("freezes the gateway settings", () => {
    const settings = gateway(gatewayEnv);
    expect(Object.isFrozen(settings)).toBe(true);
  });
});

describe("loadConfig MeetingInsights_GATEWAY_ADMIN_EMAILS", () => {
  const ADMINS = "MeetingInsights_GATEWAY_ADMIN_EMAILS";

  it.each([undefined, "", "  ", " , ,"])("defaults to no admins for %j", (value) => {
    const settings = gateway({ ...gatewayEnv, [ADMINS]: value });
    expect(settings.adminEmails).toEqual([]);
  });

  it("parses a list, trimming, lower-casing, dropping empty entries and duplicates", () => {
    const settings = gateway({
      ...gatewayEnv,
      [ADMINS]: " Admin@Example.com ,, ops.team@sub.example.com,admin@example.com ",
    });
    expect(settings.adminEmails).toEqual(["admin@example.com", "ops.team@sub.example.com"]);
    expect(Object.isFrozen(settings.adminEmails)).toBe(true);
  });

  it.each([
    "admin",
    "@example.com",
    "admin@",
    "admin@@example.com",
    "a@b@example.com",
    "ad min@example.com",
    "admin@exa\tmple.com",
    "admin@example.com;ops@example.com",
  ])("rejects entry %j naming the variable, never the value", (entry) => {
    const errs = errors({ ...gatewayEnv, [ADMINS]: `ok@example.com,${entry}` });
    expect(errs).toEqual([`${ADMINS} must be a comma-separated list of email addresses`]);
    expect(errs.join("\n")).not.toContain("ok@example.com");
    expect(errs.join("\n")).not.toContain(entry);
  });

  // An entry that only looks like another address must never be folded onto it.
  it.each([
    ["Kelvin sign", "mi\u212Ae@example.com"],
    ["zero width no-break space", "mike@example.com\uFEFF,ok@example.com"],
    ["no-break space", "ok@example.com,\u00A0mike@example.com"],
    ["line separator", "mike@example.com\u2028,ok@example.com"],
    ["tab inside the list", "ok@example.com,\tmike@example.com"],
    ["decomposed (NFD) letter", "jo\u0308rg@example.com"],
    ["fullwidth letter", "\uFF4Dike@example.com"],
  ])("rejects an entry with a %s", (_label, value) => {
    const errs = errors({ ...gatewayEnv, [ADMINS]: value });
    expect(errs).toEqual([`${ADMINS} must be a comma-separated list of email addresses`]);
  });

  it("folds only ASCII letters and keeps other letters as written", () => {
    const settings = gateway({ ...gatewayEnv, [ADMINS]: "J\u00D6RG@Example.com" });
    expect(settings.adminEmails).toEqual(["j\u00D6rg@example.com"]);
  });

  // Mistyped lists (quotes kept by `docker --env-file`, display-name or wildcard syntax) would
  // otherwise load as entries that never match anybody.
  it.each([
    '"admin@example.com"',
    "'admin@example.com'",
    "<admin@example.com>",
    "Admin <admin@example.com>",
    "*@example.com",
    "mailto:admin@example.com",
    "admin@example.com:8080",
  ])("rejects the mistyped entry %j naming the variable, never the value", (entry) => {
    const errs = errors({ ...gatewayEnv, [ADMINS]: entry });
    expect(errs).toEqual([`${ADMINS} must be a comma-separated list of email addresses`]);
    expect(errs.join("\n")).not.toContain("admin@example.com");
  });

  it("still accepts an apostrophe inside the local part", () => {
    const settings = gateway({ ...gatewayEnv, [ADMINS]: "Pat.O'Neil@example.com" });
    expect(settings.adminEmails).toEqual(["pat.o'neil@example.com"]);
  });

  it("is ignored in local mode, even when invalid", () => {
    const result = loadConfig({ ...baseEnv, [ADMINS]: "not-an-email" });
    expect(result).toMatchObject({ ok: true, mode: "local" });
    if (!result.ok) throw new Error("expected ok");
    expect(result.config).not.toHaveProperty("gateway");
  });
});

describe("canonicalEmail", () => {
  it.each([
    ["alice@example.com", "alice@example.com"],
    ["Alice.Example@Example.COM", "alice.example@example.com"],
    ["  Admin@Example.COM ", "admin@example.com"],
    ["j\u00F6rg@example.com", "j\u00F6rg@example.com"],
    // Only A-Z is folded: other letters are compared exactly as written.
    ["J\u00D6RG@example.com", "j\u00D6rg@example.com"],
  ])("%j → %j", (raw, expected) => {
    expect(canonicalEmail(raw)).toBe(expected);
    expect(canonicalEmail(expected)).toBe(expected);
  });

  it.each([
    ["empty", ""],
    ["spaces only", "   "],
    ["no @", "alice"],
    ["two @", "a@b@example.com"],
    ["inner space", "al ice@example.com"],
    ["Kelvin sign", "mi\u212Ae@example.com"],
    ["trailing zero width no-break space", "mike@example.com\uFEFF"],
    ["leading no-break space", "\u00A0mike@example.com"],
    ["trailing ideographic space", "mike@example.com\u3000"],
    ["trailing line separator", "mike@example.com\u2028"],
    ["trailing newline", "mike@example.com\n"],
    ["leading tab", "\tmike@example.com"],
    ["zero width space", "mi\u200Bke@example.com"],
    ["NUL", "mike\u0000@example.com"],
    // Invisible but not category C: default-ignorable code points.
    ["variation selector (U+FE0F)", "mike\uFE0F@example.com"],
    ["combining grapheme joiner (U+034F)", "mi\u034Fke@example.com"],
    ["Hangul filler (U+115F)", "mike@exa\u115Fmple.com"],
    ["decomposed (NFD) letter", "jo\u0308rg@example.com"],
    ["fullwidth letter", "\uFF4Dike@example.com"],
    // "T" + combining diaeresis is NFKC-stable, but its ASCII-folded form is not.
    ["letter that composes only after folding", "T\u0308om@example.com"],
    // "I" + combining dot above composes to U+0130, but its folded form "i" + dot is NFKC-stable:
    // only the check before folding refuses it.
    ["letter that composes only before folding", "I\u0307stanbul@example.com"],
  ])("rejects %s", (_label, raw) => {
    expect(canonicalEmail(raw)).toBeUndefined();
  });

  it("rejects an address longer than 320 characters, counted after the space strip", () => {
    const domain = "@example.com";
    const longest = "a".repeat(320 - domain.length) + domain;
    expect(canonicalEmail(longest)).toBe(longest);
    expect(canonicalEmail(`  ${longest}  `)).toBe(longest);
    expect(canonicalEmail(`a${longest}`)).toBeUndefined();
  });

  // The cost is linear in the input: a caller-supplied `upn` is bounded only by the body limit.
  it.each([
    ["an interior run of spaces", "a" + " ".repeat(200_000) + "b@example.com"],
    ["1 MiB of spaces around an interior letter", " ".repeat(524_288) + "a" + " ".repeat(524_288)],
    ["1 MiB of spaces", " ".repeat(1_048_576)],
    ["a 1 MiB local part", "a".repeat(1_048_576) + "@example.com"],
    ["1 MiB of @", "@".repeat(1_048_576)],
    ["1 MiB of capitals", "A".repeat(1_048_576) + "@example.com"],
  ])("rejects %s without super-linear work", (_label, raw) => {
    const started = performance.now();
    expect(canonicalEmail(raw)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("never maps a non-ASCII look-alike onto an ASCII address", () => {
    for (const raw of ["mi\u212Ae@example.com", "m\u0130ke@example.com", "mik\u0435@example.com"]) {
      expect(canonicalEmail(raw)).not.toBe("mike@example.com");
    }
  });
});

describe("stripSpaces", () => {
  it.each([
    ["", ""],
    ["   ", ""],
    ["a", "a"],
    ["  a b  ", "a b"],
    // Only U+0020 is removed: other whitespace stays and is refused later.
    [" \ta\u00A0 ", "\ta\u00A0"],
  ])("%j → %j", (raw, expected) => {
    expect(stripSpaces(raw)).toBe(expected);
  });
});
