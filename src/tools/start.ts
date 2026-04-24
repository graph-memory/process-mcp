import { z } from "zod";
import { start, get } from "../registry.js";
import { text, formatEntrySummary } from "./common.js";

export const startSchema = {
  name: z.string().min(1).max(64)
    .describe("Unique identifier for the process. Used by all other proc_* tools."),
  cmd: z.union([
    z.string().min(1).max(8_192),
    z.array(z.string().min(1).max(8_192)).min(1).max(256),
  ]).describe(
    "Command to run. Either a shell-style string (e.g. 'npm run dev') parsed without invoking a shell — " +
    "pipes, redirects, $VAR, &&/||/; are NOT supported. Or an array [binary, ...args] for maximum precision. " +
    "For actual shell features, pass ['/bin/sh', '-c', 'foo | bar'] (POSIX) or ['cmd', '/c', ...] (Windows).",
  ),
  cwd: z.string().max(4_096).optional()
    .describe(
      "Working directory for the spawned process. Absolute path recommended. " +
      "Relative paths are resolved against the supervisor's cwd at spawn time. " +
      "The resolved absolute path is stored in the registry and shown by proc_list. " +
      "Fails upfront with a clear error if the path does not exist or is not a directory. " +
      "Defaults to the supervisor's own cwd (printed in the boot log).",
    ),
  env: z.record(z.string().max(256), z.string().max(8_192)).optional()
    .describe("Environment variables merged on top of the supervisor's env (with PROC_MCP_* filtered out)."),
  prefer_local: z.boolean().default(false)
    .describe(
      "If true, prepend '<cwd>/node_modules/.bin' to PATH so binaries from the project's " +
      "node_modules resolve without 'npx' (e.g. 'vite', 'tsc', 'eslint'). Maps to execa's preferLocal.",
    ),
  port: z.number().int().min(1).max(65_535).optional()
    .describe("Informational port metadata (not enforced). Shown in proc_list and used by proc_port_who."),
  idle_ttl_ms: z.number().int().positive().max(30 * 24 * 3_600_000).optional()
    .describe(
      "If set, the process is killed when it produces no log output for this many ms. " +
      "Useful for scratch processes that should self-clean if forgotten. Off by default.",
    ),
  if_running: z.enum(["error", "reuse", "restart"]).default("error")
    .describe(
      "Behavior when a process with this name is already running. " +
      "'error' (default) fails. 'reuse' returns the existing entry. 'restart' kills and respawns.",
    ),
  stdin: z.enum(["ignore", "pipe"]).default("ignore")
    .describe(
      "stdin disposition. 'ignore' (default): stdin is closed at spawn. " +
      "'pipe': stdin is left open so you can feed data later with proc_stdin. " +
      "Use for REPLs, interactive prompts, or tools that read from stdin.",
    ),
};

export async function startHandler(args: {
  name: string;
  cmd: string | string[];
  cwd?: string;
  env?: Record<string, string>;
  port?: number;
  idle_ttl_ms?: number;
  if_running?: "error" | "reuse" | "restart";
  prefer_local?: boolean;
  stdin?: "ignore" | "pipe";
}) {
  const before = get(args.name);
  const entry = await start({
    name: args.name,
    cmd: args.cmd,
    cwd: args.cwd,
    env: args.env,
    port: args.port,
    idleTtlMs: args.idle_ttl_ms,
    ifRunning: args.if_running,
    preferLocal: args.prefer_local,
    stdin: args.stdin,
  });

  const header = entry.status === "exited"
    ? "Started but exited early"
    : (before && before.status === "running" && args.if_running === "reuse")
      ? "Reusing existing"
      : "Started";

  let body = formatEntrySummary(entry, header);

  if (entry.status === "exited") {
    const tail = entry.ring.readTail({ limit: 20 });
    if (tail.length > 0) {
      body += "\n\n── last output ──\n";
      body += tail.map(l => `[${l.stream}] ${l.text}`).join("\n");
    }
    return text(body, true);
  }

  return text(body);
}
