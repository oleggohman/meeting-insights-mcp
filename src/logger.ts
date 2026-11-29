// Leveled stderr logger. stdout is reserved for the MCP protocol; every line is redacted.
import { LOG_LEVELS, type LogLevel } from "./config.js";

export interface Logger {
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

export interface LoggerOptions {
  level: LogLevel;
  /** Literal values (e.g. the client secret) to mask wherever they appear. */
  secrets?: readonly string[];
  /** Line sink; defaults to stderr. */
  write?: (line: string) => void;
}

const MASK = "[REDACTED]";
const BEARER_RE = /\bBearer\s+[^\s"',;]+/gi;
const FIELDS = "access_token|refresh_token|id_token|client_secret";
// JSON-style `"field": "value"` (also inside escaped JSON strings) and form/query `field=value`.
const JSON_FIELD_RE = new RegExp(
  `(\\\\?"(?:${FIELDS})\\\\?"\\s*:\\s*\\\\?")(?:[^"\\\\]|\\\\(?!"))*`,
  "g",
);
const FORM_FIELD_RE = new RegExp(`\\b((?:${FIELDS})=)[^&\\s"]*`, "g");

export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    // Also the JSON-escaped form: data and Error messages are serialized before redaction.
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1)])) {
      out = out.split(form).join(MASK);
    }
  }
  return out
    .replace(BEARER_RE, `Bearer ${MASK}`)
    .replace(JSON_FIELD_RE, `$1${MASK}`)
    .replace(FORM_FIELD_RE, `$1${MASK}`);
}

function serialize(data: unknown): string {
  if (data instanceof Error) return JSON.stringify({ name: data.name, message: data.message });
  return JSON.stringify(data, (_key, value: unknown) =>
    value instanceof Error ? { name: value.name, message: value.message } : value,
  );
}

export function createLogger(options: LoggerOptions): Logger {
  const { secrets = [], write = (line) => void process.stderr.write(line) } = options;
  const threshold = LOG_LEVELS.indexOf(options.level);
  const log = (level: LogLevel) => (message: string, data?: unknown) => {
    if (LOG_LEVELS.indexOf(level) < threshold) return;
    const tail = data === undefined ? "" : ` ${serialize(data)}`;
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${message}${tail}`;
    write(`${redact(line, secrets)}\n`);
  };
  return { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
}
