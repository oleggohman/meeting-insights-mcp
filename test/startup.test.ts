import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { planStartup, redactionSecrets } from "../src/startup.js";

const SECRET = "s3cr3t-placeholder-value";
const GATEWAY_SECRET = "gateway-secret-placeholder-0123456789abcdef";

const localEnv = {
  MeetingInsights_CLIENT_ID: "client-id-placeholder",
  MeetingInsights_CLIENT_SECRET: SECRET,
  MeetingInsights_HOST: "api.example.com",
};

const gatewayEnv = {
  ...localEnv,
  MeetingInsights_MODE: "gateway",
  MeetingInsights_AUTH_JWKS_URL: "http://127.0.0.1:9/.well-known/jwks.json",
  MeetingInsights_AUTH_ISSUER: "https://issuer.example.com",
  MeetingInsights_AUTH_AUDIENCE: "meeting-insights",
  MeetingInsights_GATEWAY_SECRET: GATEWAY_SECRET,
};

describe("planStartup", () => {
  it("serves stdio for a valid local config", () => {
    expect(planStartup(loadConfig(localEnv))).toEqual({ kind: "stdio" });
    expect(planStartup(loadConfig({ ...localEnv, MeetingInsights_MODE: "local" }))).toEqual({
      kind: "stdio",
    });
  });

  it("serves stdio with the config error for an invalid local config", () => {
    expect(planStartup(loadConfig({}))).toEqual({ kind: "stdio" });
    expect(planStartup(loadConfig({ MeetingInsights_MODE: "local" }))).toEqual({ kind: "stdio" });
  });

  it("starts the gateway for a valid gateway config", () => {
    expect(planStartup(loadConfig(gatewayEnv))).toEqual({ kind: "gateway" });
  });

  it("exits naming the problems when gateway settings are missing", () => {
    const plan = planStartup(loadConfig({ ...gatewayEnv, MeetingInsights_AUTH_ISSUER: undefined }));
    expect(plan).toEqual({ kind: "exit", errors: ["MeetingInsights_AUTH_ISSUER is not set"] });
  });

  it("exits when the API credentials are missing in gateway mode", () => {
    const plan = planStartup(loadConfig({ ...gatewayEnv, MeetingInsights_CLIENT_ID: undefined }));
    expect(plan).toEqual({ kind: "exit", errors: ["MeetingInsights_CLIENT_ID is not set"] });
  });

  it("exits for an unknown mode, even with otherwise valid settings", () => {
    const plan = planStartup(loadConfig({ ...localEnv, MeetingInsights_MODE: "http" }));
    expect(plan).toEqual({
      kind: "exit",
      errors: ["MeetingInsights_MODE must be one of: local, gateway"],
    });
  });

  it("never puts a secret value in the exit errors", () => {
    const plan = planStartup(
      loadConfig({ ...gatewayEnv, MeetingInsights_GATEWAY_SECRET: "short-secret-value" }),
    );
    expect(plan.kind).toBe("exit");
    expect(JSON.stringify(plan)).not.toContain("short-secret-value");
    expect(JSON.stringify(plan)).not.toContain(SECRET);
  });
});

describe("redactionSecrets", () => {
  it("contains the client secret in local mode", () => {
    expect(redactionSecrets(localEnv, loadConfig(localEnv))).toEqual([SECRET]);
  });

  it("contains the client secret and the gateway secret in gateway mode", () => {
    const secrets = redactionSecrets(gatewayEnv, loadConfig(gatewayEnv));
    expect(secrets).toEqual(expect.arrayContaining([SECRET, GATEWAY_SECRET]));
    expect(new Set(secrets).size).toBe(secrets.length);
  });

  it("keeps the raw env secrets when the config is invalid", () => {
    const env = { ...gatewayEnv, MeetingInsights_GATEWAY_SECRET: "short-gateway-secret" };
    const secrets = redactionSecrets(env, loadConfig(env));
    expect(secrets).toEqual(expect.arrayContaining([SECRET, "short-gateway-secret"]));
  });

  it("trims the raw values and drops empty ones", () => {
    const env = {
      MeetingInsights_CLIENT_SECRET: `  ${SECRET} `,
      MeetingInsights_GATEWAY_SECRET: " ",
    };
    expect(redactionSecrets(env, loadConfig(env))).toEqual([SECRET]);
  });
});
