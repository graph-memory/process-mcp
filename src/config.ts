import { Command } from "commander";

const pkg = { name: "process-mcp", version: "0.2.0" };

const program = new Command()
  .name(pkg.name)
  .version(pkg.version)
  .description("MCP server that supervises long-running dev processes.")
  .option("-p, --port <number>", "HTTP port")
  .option("-H, --host <address>", "Bind address")
  .option("--api-key <key>", "API key for Bearer authentication. If unset, auth is disabled.")
  .option("--allow-insecure", "Allow binding to a non-loopback host without an API key. Off by default — the server refuses to start in that configuration, because the /mcp endpoint executes arbitrary commands on behalf of anyone who can reach it.")
  .option("--cors-origin <value>", "Allowed CORS Origin. Either a comma-separated list of exact origins, or '*' to disable origin checking. Defaults to 'null' which means only requests without an Origin header (curl, native MCP clients) are allowed.")
  .option("--max-sessions <number>", "Hard cap on concurrent MCP sessions")
  .option("--session-ttl <seconds>", "Idle session timeout; inactive sessions are reaped")
  .option("--max-processes <number>", "Hard cap on simultaneous registry entries (running + exited)")
  .option("--log-lines <number>", "Per-process log ring buffer size (lines)")
  .option("--log-line-max <bytes>", "Maximum bytes per log line before truncation")
  .option("--log-total-mb <mb>", "Global soft cap on total in-memory log bytes")
  .option("--grave-ttl <seconds>", "Keep exited process entries (and their logs) for this long")
  .option("--sweep-interval <seconds>", "How often the TTL sweeper runs")
  .option("--spawn-settle-ms <ms>", "Window after spawn during which an early exit is reported inline in proc_start")
  .parse();

const opts = program.opts();

function str(cli: string | undefined, env: string | undefined, fallback: string): string {
  return cli ?? env ?? fallback;
}

function num(cli: string | undefined, env: string | undefined, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const candidates = [cli, env];
  for (const c of candidates) {
    if (c === undefined) continue;
    const n = Number(c);
    if (!Number.isFinite(n) || !Number.isInteger(n)) continue;
    if (n < min || n > max) continue;
    return n;
  }
  return fallback;
}

function bool(cli: boolean | undefined, env: string | undefined, fallback: boolean): boolean {
  if (cli !== undefined) return cli;
  if (env !== undefined) return env !== "0" && env !== "" && env !== "false";
  return fallback;
}

export const config = {
  port: num(opts.port, process.env.PROC_MCP_PORT, 7778, 1, 65_535),
  host: str(opts.host, process.env.PROC_MCP_HOST, "127.0.0.1"),
  apiKey: str(opts.apiKey, process.env.PROC_MCP_API_KEY, ""),
  allowInsecure: bool(opts.allowInsecure, process.env.PROC_MCP_ALLOW_INSECURE, false),
  corsOrigin: str(opts.corsOrigin, process.env.PROC_MCP_CORS_ORIGIN, "null"),

  maxSessions: num(opts.maxSessions, process.env.PROC_MCP_MAX_SESSIONS, 100, 1, 100_000),
  sessionTtlSec: num(opts.sessionTtl, process.env.PROC_MCP_SESSION_TTL_SEC, 1_800, 30, 7 * 24 * 3600),
  maxProcesses: num(opts.maxProcesses, process.env.PROC_MCP_MAX_PROCESSES, 200, 1, 100_000),

  logLines: num(opts.logLines, process.env.PROC_MCP_LOG_LINES, 10_000, 10, 10_000_000),
  logLineMax: num(opts.logLineMax, process.env.PROC_MCP_LOG_LINE_MAX, 10_000, 100, 10_000_000),
  logTotalMb: num(opts.logTotalMb, process.env.PROC_MCP_LOG_TOTAL_MB, 200, 1, 1_000_000),

  graveTtlSec: num(opts.graveTtl, process.env.PROC_MCP_GRAVE_TTL_SEC, 3_600, 0, 30 * 24 * 3600),
  sweepIntervalSec: num(opts.sweepInterval, process.env.PROC_MCP_SWEEP_INTERVAL_SEC, 30, 1, 3600),
  spawnSettleMs: num(opts.spawnSettleMs, process.env.PROC_MCP_SPAWN_SETTLE_MS, 500, 0, 60_000),
} as const;

export function hostIsLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}
