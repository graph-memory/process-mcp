import { z } from "zod";
import { execa, execaCommand, type Subprocess } from "execa";
import { resolve as resolvePath } from "node:path";
import { statSync } from "node:fs";
import { text } from "./common.js";
import { DETACHED_ON_SPAWN, killTree } from "../lib/kill.js";

export const execSchema = {
  cmd: z.union([
    z.string().min(1).max(8_192),
    z.array(z.string().min(1).max(8_192)).min(1).max(256),
  ]).describe(
    "Same format as proc_start.cmd. String (no shell) or array [binary, ...args]. " +
    "For actual shell features, pass ['/bin/sh', '-c', 'foo | bar'] (POSIX) or ['cmd', '/c', ...] (Windows).",
  ),
  cwd: z.string().max(4_096).optional()
    .describe("Working directory. Absolute recommended; relative resolves against the supervisor's cwd."),
  env: z.record(z.string().max(256), z.string().max(8_192)).optional()
    .describe("Merged on top of the supervisor's env."),
  timeout_ms: z.number().int().positive().max(600_000).default(30_000)
    .describe("Hard limit. On timeout the whole process tree is SIGKILLed and the tool returns with a timeout marker."),
  input: z.string().max(1_048_576).optional()
    .describe("String written to stdin; stdin is closed after. Max 1 MB. Useful for tools like jq, sort."),
  max_output_bytes: z.number().int().positive().max(16 * 1_048_576).default(1_048_576)
    .describe("Per-stream cap (stdout and stderr each). Excess is truncated, last N bytes kept with a marker."),
  prefer_local: z.boolean().default(false)
    .describe("If true, prepend '<cwd>/node_modules/.bin' to PATH so local binaries resolve without 'npx'."),
};

export async function execHandler(args: {
  cmd: string | string[];
  cwd?: string;
  env?: Record<string, string>;
  timeout_ms?: number;
  input?: string;
  max_output_bytes?: number;
  prefer_local?: boolean;
}) {
  const timeoutMs = args.timeout_ms ?? 30_000;
  const maxBytes = args.max_output_bytes ?? 1_048_576;

  // Don't leak supervisor env (PROC_MCP_*) into the child.
  const parentEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("PROC_MCP_")),
  ) as Record<string, string>;
  const env: Record<string, string> = {
    ...parentEnv,
    ...(args.env ?? {}),
  };

  const cwd = resolvePath(args.cwd ?? process.cwd());
  try {
    const s = statSync(cwd);
    if (!s.isDirectory()) return text(`Error: cwd is not a directory: ${cwd}`, true);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return text(`Error: cwd does not exist: ${cwd}`, true);
    if (code === "EACCES") return text(`Error: cwd is not accessible: ${cwd}`, true);
    return text(`Error: cwd check failed: ${(e as Error).message}`, true);
  }

  const spawnOpts = {
    cwd,
    env,
    extendEnv: false,            // our env is already the complete, filtered set
    detached: DETACHED_ON_SPAWN,
    buffer: false,
    stdout: "pipe" as const,
    stderr: "pipe" as const,
    stdin: args.input !== undefined ? "pipe" as const : "ignore" as const,
    reject: false,
    preferLocal: args.prefer_local ?? false,
    localDir: cwd,
  };

  const t0 = Date.now();
  let child: Subprocess;
  try {
    child = Array.isArray(args.cmd)
      ? execa(args.cmd[0], args.cmd.slice(1), spawnOpts)
      : execaCommand(args.cmd, spawnOpts);
  } catch (e) {
    return text(`Error: failed to spawn: ${(e as Error).message}`, true);
  }

  if (args.input !== undefined && child.stdin) {
    child.stdin.end(args.input);
  }

  const stdoutCap = new BoundedBuffer(maxBytes);
  const stderrCap = new BoundedBuffer(maxBytes);
  child.stdout?.on("data", (c: Buffer) => stdoutCap.push(c));
  child.stderr?.on("data", (c: Buffer) => stderrCap.push(c));

  // Our own timeout that reaches the whole tree (execa's built-in `timeout`
  // only signals the direct child, leaving grandchildren orphaned).
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid) killTree(child.pid, "SIGKILL", "exec-timeout");
  }, timeoutMs);

  const result = await child;
  clearTimeout(timer);

  const duration = Date.now() - t0;
  const exitCode = result.exitCode;
  const signal = (result as { signal?: string }).signal;
  const displayCmd = Array.isArray(args.cmd) ? args.cmd.join(" ") : args.cmd;

  const header = timedOut
    ? `Exit: TIMEOUT   duration: ${duration}ms   cmd: ${displayCmd}`
    : `Exit: ${exitCode ?? "-"}${signal ? ` (${signal})` : ""}   duration: ${duration}ms   cmd: ${displayCmd}`;

  const body =
    `${header}\n\n` +
    renderStream("stdout", stdoutCap) + "\n" +
    renderStream("stderr", stderrCap) +
    (timedOut ? `\n\nNote: process tree killed by SIGKILL after ${timeoutMs}ms timeout.` : "");

  return text(body, timedOut || (exitCode !== null && exitCode !== 0));
}

function renderStream(label: string, cap: BoundedBuffer): string {
  const bytes = cap.totalBytes();
  if (bytes === 0) return `── ${label} (empty) ──`;
  const content = cap.render();
  const truncated = cap.wasTruncated();
  const byteHeader = truncated
    ? `${bytes} bytes total, showing last ${Buffer.byteLength(content, "utf8")} — TRUNCATED`
    : `${bytes} bytes`;
  return `── ${label} (${byteHeader}) ──\n${content}`;
}

class BoundedBuffer {
  private chunks: Buffer[] = [];
  private bytes = 0;
  private total = 0;
  private truncated = false;

  constructor(private readonly cap: number) {}

  push(chunk: Buffer): void {
    this.total += chunk.length;
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    while (this.bytes > this.cap && this.chunks.length > 0) {
      const head = this.chunks[0];
      if (this.bytes - head.length >= this.cap) {
        this.chunks.shift();
        this.bytes -= head.length;
        this.truncated = true;
      } else {
        const drop = this.bytes - this.cap;
        this.chunks[0] = head.subarray(drop);
        this.bytes -= drop;
        this.truncated = true;
        break;
      }
    }
  }

  totalBytes(): number { return this.total; }
  wasTruncated(): boolean { return this.truncated; }
  render(): string { return Buffer.concat(this.chunks).toString("utf8"); }
}
