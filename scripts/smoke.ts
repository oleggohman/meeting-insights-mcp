// Live smoke test: calls the real Meeting Insights API through the MCP tool layer.
// Gated by MI_LIVE=1; without it, no network call is made. Prints only step status and
// response shape (top-level keys and array lengths), never tokens, ids, names or content.
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MeetingInsightsError } from "../src/api/errors.js";
import { createHttp } from "../src/api/http.js";
import { createLogsApi } from "../src/api/logs.js";
import { createRecordingsApi } from "../src/api/recordings.js";
import { TokenManager } from "../src/auth/token-manager.js";
import { loadConfig } from "../src/config.js";
import type { Logger } from "../src/logger.js";
import { createServer } from "../src/server.js";

const DAY_MS = 86_400_000;

export interface SmokeOptions {
  env: Record<string, string | undefined>;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch;
  /** Output line sink (stdout in the CLI). */
  log: (line: string) => void;
  now?: () => number;
}

interface ToolOutcome {
  ok: boolean;
  /** Error code, e.g. `INSUFFICIENT_PERMISSIONS (HTTP 403)`. */
  code?: string;
  text: string;
}

/** Error code of an isError tool result; the description is never printed (it may echo data). */
function errorCode(text: string): string {
  if (text.startsWith("Configuration error")) return "CONFIG";
  const match = /^([A-Z][A-Z0-9_]*)( \(HTTP \d+\))?:/.exec(text);
  return match ? `${match[1]}${match[2] ?? ""}` : "TOOL_ERROR";
}

function codeOf(error: unknown): string {
  if (error instanceof MeetingInsightsError) {
    return error.status > 0 ? `${error.code} (HTTP ${error.status})` : error.code;
  }
  return error instanceof Error ? error.name : "UNKNOWN";
}

/** Top-level keys and array lengths of a JSON value; plain text gives size only. */
export function describeShape(text: string): string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return `chars=${text.length} lines=${text.split("\n").length}`;
  }
  if (Array.isArray(value)) return `items=${value.length}`;
  if (value === null || typeof value !== "object") return `type=${typeof value}`;
  const entries = Object.entries(value as Record<string, unknown>);
  const arrays = entries
    .filter(([, v]) => Array.isArray(v))
    .map(([k, v]) => `${k}=${(v as unknown[]).length}`);
  return [`keys=[${entries.map(([k]) => k).join(",")}]`, ...arrays].join(" ");
}

function hasReadyTranscript(recording: unknown): boolean {
  const info = (recording as { content?: { transcriptionInfo?: unknown } } | null)?.content
    ?.transcriptionInfo;
  return (
    Array.isArray(info) &&
    info.some(
      (entry) =>
        (entry as { vttFiles?: { status?: unknown } } | null)?.vttFiles?.status === "Ready",
    )
  );
}

/** A logger that drops every line (paths carry recording ids) and only counts warnings. */
function countingLogger(): Logger & { warnings: () => number } {
  let warnings = 0;
  const drop = () => {};
  return {
    debug: drop,
    info: drop,
    warn: () => void (warnings += 1),
    error: () => void (warnings += 1),
    warnings: () => warnings,
  };
}

/** Runs the smoke test; returns the process exit code. */
export async function runSmoke(options: SmokeOptions): Promise<number> {
  const { env, log } = options;
  if (env.MI_LIVE !== "1") {
    log("Live smoke test skipped: set MI_LIVE=1 to call the real Meeting Insights API.");
    return 0;
  }

  const config = loadConfig(env);
  if (!config.ok) {
    // Config errors name variables only, never their values.
    log(`STEP config: ERROR CONFIG (${config.errors.join("; ")})`);
    return 1;
  }
  // The steps drive the full local tool set; a gateway config never builds that server.
  if (config.mode === "gateway") {
    log("STEP config: ERROR smoke runs in local mode; unset MeetingInsights_MODE");
    return 1;
  }

  const now = options.now ?? Date.now;
  const fetch = options.fetch ?? globalThis.fetch;
  const logger = countingLogger();
  const tokens = new TokenManager({ config: config.config, logger, fetch, now });
  const http = createHttp({ config: config.config, tokens, logger, fetch, now });
  const api = { ...createRecordingsApi(http), ...createLogsApi(http) };

  let failed = 0;
  const step = (name: string, status: string) => {
    if (status.startsWith("ERROR")) failed += 1;
    log(`STEP ${name}: ${status}`);
  };

  try {
    await tokens.getToken();
    step("token", "OK");
  } catch (error) {
    step("token", `ERROR ${codeOf(error)}`);
    log("RESULT: FAIL (token)");
    return 1;
  }

  const server = createServer({ config, api, tokens, logger, now });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "meeting-insights-smoke", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const call = async (name: string, args: Record<string, unknown>): Promise<ToolOutcome> => {
    try {
      const result = await client.callTool({ name, arguments: args });
      const content = result.content as Array<{ type: string; text?: string }>;
      const text = content.map((c) => c.text ?? "").join("");
      return result.isError ? { ok: false, code: errorCode(text), text } : { ok: true, text };
    } catch (error) {
      return { ok: false, code: codeOf(error), text: "" };
    }
  };

  /** Calls a tool and prints its status and shape; returns the outcome for follow-up steps. */
  const toolStep = async (label: string, name: string, args: Record<string, unknown>) => {
    const outcome = await call(name, args);
    step(label, outcome.ok ? "OK" : `ERROR ${outcome.code}`);
    if (outcome.ok) log(`SHAPE ${label}: ${describeShape(outcome.text)}`);
    return outcome;
  };

  try {
    const connection = await call("check_connection", {});
    if (connection.ok) {
      const report = JSON.parse(connection.text) as {
        token?: { status?: string };
        scopes?: Record<string, { status?: string }>;
      };
      step("check_connection", report.token?.status === "OK" ? "OK" : "ERROR TOKEN");
      log(`SHAPE check_connection: ${describeShape(connection.text)}`);
      const scopes = Object.entries(report.scopes ?? {}).map(([s, v]) => `${s}=${v.status}`);
      log(`SCOPES ${scopes.join(" ")}`);
    } else {
      step("check_connection", `ERROR ${connection.code}`);
    }

    const list = await toolStep("list_recordings", "list_recordings", {
      limit: 1,
      withContent: true,
    });
    const first = list.ok
      ? (JSON.parse(list.text) as { recordings?: unknown[] }).recordings?.[0]
      : undefined;
    const id = (first as { id?: unknown } | undefined)?.id;
    if (typeof id === "string" && id) {
      await toolStep("get_recording", "get_recording", { id });
      await toolStep("get_recording_insights", "get_recording_insights", { id });
      if (hasReadyTranscript(first)) {
        await toolStep("get_transcript", "get_transcript", { id, format: "text" });
      } else {
        step("get_transcript", "SKIPPED (vtt not Ready)");
      }
    } else {
      const reason = list.ok ? "no recording" : "list failed";
      for (const name of ["get_recording", "get_recording_insights", "get_transcript"]) {
        step(name, `SKIPPED (${reason})`);
      }
    }

    const from = new Date(now() - DAY_MS).toISOString();
    await toolStep("get_audit_logs", "get_audit_logs", { from, pageSize: 1 });
    await toolStep("get_system_activity_logs", "get_system_activity_logs", { from, pageSize: 1 });
    await toolStep("get_api_activity_logs", "get_api_activity_logs", { from, pageSize: 1 });
    // Without from: the tool's now - 7 days default must avoid the API's 400.
    await toolStep("get_api_activity_logs_default_from", "get_api_activity_logs", { pageSize: 1 });

    try {
      const resources = await client.listResources();
      const templates = await client.listResourceTemplates();
      step("resources_list", "OK");
      log(
        `SHAPE resources_list: resources=${resources.resources.length} ` +
          `templates=${templates.resourceTemplates.length}`,
      );
    } catch (error) {
      step("resources_list", `ERROR ${codeOf(error)}`);
    }
    try {
      const prompts = await client.listPrompts();
      step("prompts_list", "OK");
      log(`SHAPE prompts_list: prompts=${prompts.prompts.length}`);
    } catch (error) {
      step("prompts_list", `ERROR ${codeOf(error)}`);
    }
  } finally {
    await client.close();
    await server.close();
  }

  log(`LOGS warnings=${logger.warnings()}`);
  log(failed === 0 ? "RESULT: OK" : `RESULT: FAIL (${failed} step(s))`);
  return failed === 0 ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  runSmoke({ env: process.env, log: (line) => void process.stdout.write(`${line}\n`) }).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`smoke test crashed: ${codeOf(error)}\n`);
      process.exit(1);
    },
  );
}
