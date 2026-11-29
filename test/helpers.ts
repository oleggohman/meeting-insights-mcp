// Shared test helpers: connect an SDK Client to createServer() over the in-memory transport.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Logger } from "../src/logger.js";
import { createServer, type ServerDeps } from "../src/server.js";

export async function connect(deps: ServerDeps) {
  const server = createServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    server,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Logger that records every line, for asserting what would reach stderr. */
export function memoryLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const log = (level: string) => (message: string, data?: unknown) =>
    void lines.push(`${level} ${message}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`);
  return { lines, debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
}

/** Text of the single content block of a tool result. */
export function resultText(result: object): string {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content;
  if (content.length !== 1 || content[0]!.type !== "text") {
    throw new Error("expected exactly one text content block");
  }
  return content[0]!.text!;
}
