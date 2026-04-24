#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { config, hostIsLoopback } from "./config.js";
import { logInfo, logError } from "./log.js";
import {
  shutdownAll, startSweeper, stopSweeper,
  list as listProcs, onRegistryChange,
} from "./registry.js";
import { safeStringEq } from "./lib/auth.js";
import { removeState, stateFilePath, writeState, type StateChild } from "./lib/state.js";
import { reapPreviousRun, summarizeReap } from "./lib/reaper.js";
import { startSchema, startHandler } from "./tools/start.js";
import { stopSchema, stopHandler } from "./tools/stop.js";
import { restartSchema, restartHandler } from "./tools/restart.js";
import { listSchema, listHandler } from "./tools/list.js";
import { removeSchema, removeHandler } from "./tools/remove.js";
import { logsSchema, logsHandler } from "./tools/logs.js";
import { waitReadySchema, waitReadyHandler } from "./tools/wait_ready.js";
import { portWhoSchema, portWhoHandler } from "./tools/port_who.js";
import { execSchema, execHandler } from "./tools/exec.js";
import { signalSchema, signalHandler } from "./tools/signal.js";
import { stdinSchema, stdinHandler } from "./tools/stdin.js";
import type { ToolResult } from "./tools/common.js";

// ─────────────────────────────────────────────────────────────────────────────
// Refuse to start in the insecure default:
//   host bound to any non-loopback interface AND no API key configured.
// Anyone on the network could call /mcp and spawn arbitrary commands.
// ─────────────────────────────────────────────────────────────────────────────
if (!hostIsLoopback(config.host) && !config.apiKey && !config.allowInsecure) {
  console.error(
    "\n[process-mcp] REFUSING TO START\n" +
    `  host is bound to '${config.host}' (not loopback) and no API key is set.\n` +
    `  /mcp executes arbitrary commands — exposing it without auth is an RCE vuln.\n` +
    "  Fix one of:\n" +
    "    1. set PROC_MCP_API_KEY to a random string (recommended)\n" +
    "    2. bind to 127.0.0.1 (PROC_MCP_HOST=127.0.0.1)\n" +
    "    3. pass --allow-insecure to accept the risk explicitly\n",
  );
  process.exit(2);
}

type Session = {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastUsed: number;
};

const sessions = new Map<string, Session>();
const MAX_BODY_BYTES = 1_048_576;
const startedAt = Date.now();

async function cleanupSession(sid: string, skipTransportClose = false): Promise<void> {
  const session = sessions.get(sid);
  if (!session) return;
  sessions.delete(sid);
  if (!skipTransportClose) await session.transport.close().catch(() => {});
  await session.server.close().catch(() => {});
}

// Session idle reaper.
const sessionReaper = setInterval(() => {
  const now = Date.now();
  const ttlMs = config.sessionTtlSec * 1000;
  for (const [sid, s] of sessions) {
    if (now - s.lastUsed > ttlMs) {
      logInfo(`session ${sid} idle-reaped`);
      cleanupSession(sid).catch(() => {});
    }
  }
}, 60_000);
sessionReaper.unref?.();

function withLog<A extends Record<string, unknown>>(
  name: string,
  fn: (args: A) => Promise<ToolResult>,
) {
  return async (args: A): Promise<ToolResult> => {
    logInfo(`→ ${name}`, args);
    const t0 = Date.now();
    try {
      const out = await fn(args);
      logInfo(`${out.isError ? "✗" : "✓"} ${name} (${Date.now() - t0}ms)`);
      return out;
    } catch (e) {
      logError(`${name} (${Date.now() - t0}ms)`, e);
      const msg = e instanceof Error ? e.message : String(e);
      return { isError: true, content: [{ type: "text", text: `Error in ${name}: ${msg}` }] };
    }
  };
}

function buildServer(): McpServer {
  const server = new McpServer({ name: "process-mcp", version: "0.1.0" });

  server.registerTool("proc_start", {
    description:
      "Start a long-running process and add it to the registry. Logs are captured into an in-memory " +
      "ring buffer. Waits a short settle window after spawn and reports inline if the process dies " +
      "immediately (with a tail of its output). For one-shot commands, use proc_exec instead.",
    inputSchema: startSchema,
  }, withLog("proc_start", startHandler));

  server.registerTool("proc_stop", {
    description:
      "Stop a running process by name. Sends the given signal to the whole process tree, then " +
      "escalates to SIGKILL after the timeout. Idempotent — re-stopping an exited process is a no-op.",
    inputSchema: stopSchema,
  }, withLog("proc_stop", stopHandler));

  server.registerTool("proc_restart", {
    description:
      "Stop and re-spawn a process with the same cmd/cwd/env/port/idle_ttl. " +
      "If the new spawn dies early, the tail of its output is returned.",
    inputSchema: restartSchema,
  }, withLog("proc_restart", restartHandler));

  server.registerTool("proc_list", {
    description:
      "List all processes in the registry with their status, pid, port (if known), uptime, " +
      "idle-ttl countdown (for running) or grave-ttl countdown (for exited), and exit code.",
    inputSchema: listSchema,
  }, withLog("proc_list", listHandler));

  server.registerTool("proc_remove", {
    description:
      "Remove a process entry from the registry, freeing its name and releasing its log buffer. " +
      "By default only works on exited entries. Pass force=true to also stop and remove a running one.",
    inputSchema: removeSchema,
  }, withLog("proc_remove", removeHandler));

  server.registerTool("proc_logs", {
    description:
      "Read recent log lines from a process's in-memory ring buffer. Works for both running and exited " +
      "processes (until they're evicted by grave-ttl). Supports time window (since), text regex (grep), " +
      "stream filter (stdout/stderr), and JSON-aware filters: level/min_level and a 'where' DSL over " +
      "parsed JSON fields (e.g. where='req.method=POST,req.url~=^/api'). Output format: auto (pretty " +
      "JSON, pass-through plain), raw (original lines), or json (one envelope per line for downstream analysis).",
    inputSchema: logsSchema,
  }, withLog("proc_logs", logsHandler));

  server.registerTool("proc_wait_ready", {
    description:
      "Block until a process reports readiness. Two probes, used together or individually — first to " +
      "succeed wins: (1) HTTP url check (polls until it returns an accepted status; default any 2xx/3xx) " +
      "and (2) log-line regex pattern (scans existing buffer, then subscribes to future lines). Fails fast " +
      "if the process dies while waiting, with a tail of its output. Times out after timeout_ms.",
    inputSchema: waitReadySchema,
  }, withLog("proc_wait_ready", waitReadyHandler));

  server.registerTool("proc_port_who", {
    description:
      "Report which TCP listener (if any) owns a given port. Uses `lsof` (macOS/Linux) or `netstat` + " +
      "`tasklist` (Windows). If the owner pid matches a process in our registry, the entry's name is shown.",
    inputSchema: portWhoSchema,
  }, withLog("proc_port_who", portWhoHandler));

  server.registerTool("proc_exec", {
    description:
      "Run a one-shot command to completion and return its output. Not added to the registry. " +
      "Supports stdin via 'input', timeout (kills the whole process tree), and bounded per-stream " +
      "output (last N bytes kept when exceeded). Use this for short-lived jobs (tests, migrations, " +
      "one-off CLIs). For long-running services, use proc_start.",
    inputSchema: execSchema,
  }, withLog("proc_exec", execHandler));

  server.registerTool("proc_signal", {
    description:
      "Send an arbitrary signal to a running process without treating it as a stop. " +
      "Useful for SIGHUP (reload config), SIGUSR1/SIGUSR2 (app-specific hooks, e.g. nginx log " +
      "rotation), SIGWINCH (terminal resize). Does NOT update the registry status — the process " +
      "is expected to survive. To stop a process, use proc_stop.",
    inputSchema: signalSchema,
  }, withLog("proc_signal", signalHandler));

  server.registerTool("proc_stdin", {
    description:
      "Write data to a running process's stdin. The process must have been started with " +
      "stdin='pipe'. Useful for feeding commands to a REPL, answering an interactive prompt " +
      "('y\\n'), or piping data into a tool that reads stdin (ffmpeg, jq). Pass end=true to " +
      "close stdin (EOF) — after that you cannot write again without restarting the process.",
    inputSchema: stdinSchema,
  }, withLog("proc_stdin", stdinHandler));

  return server;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (c: Buffer) => {
      bytes += c.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function isInitializeRequest(body: unknown): boolean {
  const check = (m: unknown) =>
    typeof m === "object" && m !== null && (m as { method?: unknown }).method === "initialize";
  return Array.isArray(body) ? body.some(check) : check(body);
}

// ─────────────────────────────────────────────────────────────────────────────
// CSRF defense.
// A cross-origin browser request must (a) match the declared Origin allowlist
// and (b) carry Content-Type: application/json. The JSON content-type is NOT
// CORS-simple, which forces a preflight we don't answer — so browser POSTs are
// blocked before they reach us. Native MCP clients (curl, Claude Code) send no
// Origin header at all; we allow those through.
// ─────────────────────────────────────────────────────────────────────────────
function checkOrigin(req: IncomingMessage): { ok: true } | { ok: false; reason: string } {
  const origin = (req.headers["origin"] as string | undefined) ?? "";
  if (!origin) return { ok: true };                                   // native clients
  if (config.corsOrigin === "*") return { ok: true };
  const allowed = config.corsOrigin.split(",").map(s => s.trim()).filter(Boolean);
  if (allowed.includes(origin)) return { ok: true };
  return { ok: false, reason: `origin '${origin}' not allowed` };
}

function checkContentType(req: IncomingMessage): { ok: true } | { ok: false; reason: string } {
  if (req.method !== "POST") return { ok: true };
  const ct = String(req.headers["content-type"] ?? "").toLowerCase();
  // application/json is not CORS-simple → its presence blocks simple-form attacks.
  if (!ct.startsWith("application/json")) {
    return { ok: false, reason: `content-type must be application/json, got '${ct || "<missing>"}'` };
  }
  return { ok: true };
}

async function handleMcp(req: IncomingMessage, res: ServerResponse) {
  const sid = (req.headers["mcp-session-id"] as string | undefined) ?? undefined;
  const body = req.method === "POST" ? await readJsonBody(req) : undefined;

  let session: Session | undefined = sid ? sessions.get(sid) : undefined;

  if (!session) {
    if (req.method !== "POST" || !isInitializeRequest(body)) {
      writeJsonError(res, 400, "No valid session. Send initialize first.");
      return;
    }

    if (sessions.size >= config.maxSessions) {
      writeJsonError(res, 503, `session cap reached (${config.maxSessions})`);
      return;
    }

    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { server, transport, lastUsed: Date.now() });
        logInfo(`New session ${id}`);
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) {
        cleanupSession(transport.sessionId, true).catch(() => {});
      }
    };
    await server.connect(transport);
    session = { server, transport, lastUsed: Date.now() };
  }

  session.lastUsed = Date.now();
  await session.transport.handleRequest(req, res, body);
}

function checkAuth(req: IncomingMessage, res: ServerResponse): boolean {
  if (!config.apiKey) return true;
  const auth = String(req.headers["authorization"] ?? "");
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (token && safeStringEq(token, config.apiKey)) return true;
  logInfo(`auth failed from ${req.socket.remoteAddress ?? "?"}`);
  writeJsonError(res, 401, "Unauthorized — invalid or missing API key");
  return false;
}

function writeJsonError(res: ServerResponse, status: number, message: string) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({
    jsonrpc: "2.0",
    error: { code: status === 401 ? -32000 : status === 503 ? -32001 : -32000, message },
    id: null,
  }));
}

function handleHealth(_req: IncomingMessage, res: ServerResponse): void {
  const procs = listProcs();
  const body = {
    status: "ok",
    uptime_ms: Date.now() - startedAt,
    sessions: sessions.size,
    processes: {
      total: procs.length,
      running: procs.filter(p => p.status === "running").length,
      exited: procs.filter(p => p.status === "exited").length,
    },
    config: {
      host: config.host,
      port: config.port,
      auth: config.apiKey ? "on" : "off",
    },
  };
  res.statusCode = 200;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

const httpServer = createServer((req, res) => {
  // Health: no auth, no CSRF check — intentionally reachable.
  if (req.url === "/health" && (req.method === "GET" || req.method === "HEAD")) {
    handleHealth(req, res);
    return;
  }

  if (!req.url?.startsWith("/mcp")) {
    res.statusCode = 404;
    res.setHeader("content-type", "text/plain");
    res.end("Not found\n");
    return;
  }

  const origin = checkOrigin(req);
  if (!origin.ok) { writeJsonError(res, 403, origin.reason); return; }

  const ct = checkContentType(req);
  if (!ct.ok) { writeJsonError(res, 415, ct.reason); return; }

  if (!checkAuth(req, res)) return;

  handleMcp(req, res).catch((err) => {
    logError("MCP handler", err);
    if (!res.headersSent) {
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      writeJsonError(res, status, String((err as Error)?.message ?? err));
    }
  });
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  logInfo("shutting down");
  // Stop accepting new connections. Existing ones may still be draining.
  httpServer.close();
  stopSweeper();
  clearInterval(sessionReaper);
  if (stateWriteTimer) { clearTimeout(stateWriteTimer); stateWriteTimer = undefined; }
  // Give in-flight handlers up to 2s to finish so their spawned children
  // make it into the registry before we call shutdownAll.
  await Promise.race([
    new Promise<void>((r) => setTimeout(r, 2000)),
    new Promise<void>((r) => httpServer.on("close", () => r())),
  ]);
  const sids = Array.from(sessions.keys());
  for (const sid of sids) await cleanupSession(sid);
  await shutdownAll();
  // Graceful shutdown → state file is no longer needed.
  removeState(STATE_PATH);
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// ─────────────────────────────────────────────────────────────────────────────
// Crash-recovery: reap any children left alive by a previous supervisor, and
// keep a state file on disk so the NEXT supervisor can do the same for us.
// ─────────────────────────────────────────────────────────────────────────────
const STATE_PATH = stateFilePath(config.port);

(async () => {
  try {
    const r = await reapPreviousRun(STATE_PATH);
    const msg = summarizeReap(r);
    if (msg) logInfo(`reaper: ${msg}`);
  } catch (e) {
    logError("reaper", e);
  }
})();

function persistState(): void {
  const children: StateChild[] = listProcs()
    .filter((e) => e.status === "running" && e.pid !== undefined)
    .map((e) => ({
      pid: e.pid!,
      name: e.name,
      started: e.startedAt,
      cmd: Array.isArray(e.cmd) ? e.cmd.join(" ") : e.cmd,
    }));
  try {
    writeState(STATE_PATH, {
      version: 1,
      supervisor_pid: process.pid,
      supervisor_started: startedAt,
      port: config.port,
      children,
    });
  } catch (e) {
    logError("state write", e);
  }
}

// Debounce registry changes — writes are cheap, but no need to thrash on bursts.
let stateWriteTimer: NodeJS.Timeout | undefined;
onRegistryChange(() => {
  if (stateWriteTimer) clearTimeout(stateWriteTimer);
  stateWriteTimer = setTimeout(() => { stateWriteTimer = undefined; persistState(); }, 200);
  stateWriteTimer.unref?.();
});

startSweeper();

httpServer.listen(config.port, config.host, () => {
  console.error(`process-mcp listening on http://${config.host}:${config.port}/mcp`);
  console.error(`  health      → http://${config.host}:${config.port}/health`);
  console.error(`  auth        → ${config.apiKey ? "Bearer token required" : "DISABLED (loopback only)"}`);
  console.error(`  cors_origin → ${config.corsOrigin}`);
  console.error(`  max         → ${config.maxSessions} sessions, ${config.maxProcesses} processes`);
  console.error(`  default cwd → ${process.cwd()} (used when proc_start omits cwd)`);
  console.error(`  state file  → ${STATE_PATH}`);
});
