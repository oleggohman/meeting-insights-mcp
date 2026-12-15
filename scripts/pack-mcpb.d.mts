// Types for scripts/pack-mcpb.mjs, so the TypeScript tests can import it.
/** Default output path: meeting-insights-<version>.mcpb at the repo root. */
export function defaultOutfile(): string;
/** Writes the .mcpb to `outfile` (absolute, or relative to the repo root) and returns its path. */
export function packMcpb(outfile?: string): string;
