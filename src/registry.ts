import { execa, execaCommand, type ResultPromise, type Subprocess } from "execa";
import { resolve as resolvePath } from "node:path";
import { statSync } from "node:fs";
import { config } from "./config.js";
import { LogRing, makeLineSplitter, type LogLine } from "./logs.js";
import { logError, logInfo } from "./log.js";
import { DETACHED_ON_SPAWN, killTree } from "./lib/kill.js";
import { withLock } from "./lib/lock.js";

// Fires whenever a registry entry is added, updated, or removed.
// index.ts subscribes to persist the state file for crash-recovery reaping.
type RegistryChangeListener = () => void;
const listeners = new Set<RegistryChangeListener>();
function notifyChange(): void {
  for (const fn of listeners) {
    try { fn(); } catch (e) { logError("registry listener", e); }
  }
}
export function onRegistryChange(fn: RegistryChangeListener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export type ProcStatus = "running" | "exited";

export type ProcEntry = {
  name: string;
  cmd: string | string[];
  cwd: string;
  env: Record<string, string>;
  port?: number;
  idleTtlMs?: number;
  preferLocal?: boolean;
  stdinMode: "ignore" | "pipe";

  status: ProcStatus;
  pid?: number;
  pgid?: number;
  startedAt: number;
  exitedAt?: number;
  exitCode: number | null;   // null while running, or if killed by signal
  signal?: string;           // termination signal if any
  lastOutputAt: number;      // for idle-ttl

  child?: Subprocess;
  ring: LogRing;
};

const registry = new Map<string, ProcEntry>();

export function get(name: string): ProcEntry | undefined {
  return registry.get(name);
}

export function list(): ProcEntry[] {
  return Array.from(registry.values());
}

export class StartError extends Error {}

export type StartOptions = {
  name: string;
  cmd: string | string[];
  cwd?: string;
  env?: Record<string, string>;
  port?: number;
  idleTtlMs?: number;
  ifRunning?: "error" | "reuse" | "restart";
  preferLocal?: boolean;
  stdin?: "ignore" | "pipe";
};

/**
 * Spawn a process. Resolves once the child has either (a) survived the settle window,
 * or (b) exited within it (so we can report the failure inline).
 *
 * Serialized per name so that concurrent calls with the same name can't race.
 */
export function start(opts: StartOptions): Promise<ProcEntry> {
  return withLock(`proc:${opts.name}`, () => startLocked(opts));
}

async function startLocked(opts: StartOptions): Promise<ProcEntry> {
  const existing = registry.get(opts.name);
  if (existing && existing.status === "running") {
    const mode = opts.ifRunning ?? "error";
    if (mode === "error") {
      throw new StartError(`process "${opts.name}" is already running (pid ${existing.pid})`);
    }
    if (mode === "reuse") return existing;
    if (mode === "restart") {
      await stopLocked(existing, { timeoutMs: 5000 });
    }
  }

  // Registry cap. Counts both running and exited entries — exited are reaped by grave-ttl.
  if (!existing && registry.size >= config.maxProcesses) {
    throw new StartError(
      `registry is full (${registry.size}/${config.maxProcesses}); call proc_remove on exited entries first, or raise PROC_MCP_MAX_PROCESSES`,
    );
  }

  // Resolve cwd to an absolute path at start time. Rationale:
  //   (a) proc_list / formatEntrySummary show a canonical, copy-pastable path.
  //   (b) proc_restart is immune to the supervisor's own cwd changing.
  //   (c) we can validate the path exists upfront with a friendly error,
  //       instead of a cryptic ENOENT from execa.
  const cwd = resolvePath(opts.cwd ?? process.cwd());
  try {
    const s = statSync(cwd);
    if (!s.isDirectory()) {
      throw new StartError(`cwd is not a directory: ${cwd}`);
    }
  } catch (e) {
    if (e instanceof StartError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new StartError(`cwd does not exist: ${cwd}`);
    }
    if (code === "EACCES") {
      throw new StartError(`cwd is not accessible: ${cwd}`);
    }
    throw new StartError(`cwd check failed: ${(e as Error).message}`);
  }

  // Do not leak supervisor-internal env (API key, host, caps) into spawned children.
  // User can still set anything explicitly via opts.env.
  const parentEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("PROC_MCP_")),
  ) as Record<string, string>;
  const env: Record<string, string> = {
    ...parentEnv,
    ...(opts.env ?? {}),
  };

  const ring = new LogRing(config.logLines);
  const stdinMode: "ignore" | "pipe" = opts.stdin ?? "ignore";
  const entry: ProcEntry = {
    name: opts.name,
    cmd: opts.cmd,
    cwd,
    env: opts.env ?? {},
    port: opts.port,
    idleTtlMs: opts.idleTtlMs,
    preferLocal: opts.preferLocal,
    stdinMode,
    status: "running",
    startedAt: Date.now(),
    lastOutputAt: Date.now(),
    exitCode: null,
    ring,
  };

  const spawnOpts = {
    cwd, env,
    // extendEnv: false — DO NOT merge process.env back in. We already did
    // the merge ourselves (parent env minus PROC_MCP_*), and execa's default
    // would undo the filtering and leak supervisor secrets.
    extendEnv: false,
    // POSIX: own process group so `kill -pgid` reaches the whole tree.
    // Windows: plain spawn; tree-kill is handled by `taskkill /T`.
    detached: DETACHED_ON_SPAWN,
    buffer: false,
    stdin: stdinMode,
    stdout: "pipe",
    stderr: "pipe",
    reject: false,
    forceKillAfterDelay: false,
    preferLocal: opts.preferLocal ?? false,
    localDir: cwd,
  } as const;

  let child: Subprocess;
  try {
    child = Array.isArray(opts.cmd)
      ? execa(opts.cmd[0], opts.cmd.slice(1), spawnOpts)
      : execaCommand(opts.cmd, spawnOpts);
  } catch (e) {
    throw new StartError(`failed to spawn: ${(e as Error).message}`);
  }

  entry.child = child;
  entry.pid = child.pid;
  entry.pgid = child.pid;   // when detached, PGID == PID

  const outSplitter = makeLineSplitter("out", (line) => {
    entry.lastOutputAt = line.ts;
    ring.push(line);
  });
  const errSplitter = makeLineSplitter("err", (line) => {
    entry.lastOutputAt = line.ts;
    ring.push(line);
  });

  child.stdout?.on("data", (c: Buffer) => outSplitter.feed(c));
  child.stderr?.on("data", (c: Buffer) => errSplitter.feed(c));

  const exitPromise: Promise<void> = (child as ResultPromise).then((res) => {
    outSplitter.flush();
    errSplitter.flush();
    entry.status = "exited";
    entry.exitedAt = Date.now();
    entry.exitCode = res.exitCode ?? null;
    entry.signal = res.signal ?? undefined;
    logInfo(`process "${entry.name}" exited`, { code: entry.exitCode, signal: entry.signal });
    notifyChange();
  }, (err) => {
    outSplitter.flush();
    errSplitter.flush();
    entry.status = "exited";
    entry.exitedAt = Date.now();
    const e = err as { exitCode?: number; signal?: string; message?: string };
    entry.exitCode = e?.exitCode ?? null;
    entry.signal = e?.signal ?? undefined;
    if (e?.message) {
      ring.push({ ts: Date.now(), stream: "err", text: `[spawn] ${e.message}` });
    }
    logError(`process "${entry.name}" errored`, err);
    notifyChange();
  });
  // keep reference so node doesn't GC it
  void exitPromise;

  registry.set(opts.name, entry);
  notifyChange();
  logInfo(`process "${entry.name}" started`, { pid: entry.pid, cmd: opts.cmd });

  // Settle window: wait up to N ms; if the child dies quickly, caller sees the error state.
  await Promise.race([
    new Promise((r) => setTimeout(r, config.spawnSettleMs)),
    exitPromise,
  ]);

  return entry;
}

export type StopOptions = {
  name: string;
  signal?: NodeJS.Signals;
  timeoutMs?: number;
};

/** Send signal to the process group, escalate to SIGKILL after timeout. Idempotent. */
export function stop(opts: StopOptions): Promise<ProcEntry> {
  return withLock(`proc:${opts.name}`, async () => {
    const entry = registry.get(opts.name);
    if (!entry) throw new Error(`no such process: ${opts.name}`);
    return stopLocked(entry, opts);
  });
}

async function stopLocked(entry: ProcEntry, opts: Omit<StopOptions, "name">): Promise<ProcEntry> {
  if (entry.status === "exited") return entry;
  if (!entry.pid) return entry;

  const signal = opts.signal ?? "SIGTERM";
  const timeoutMs = opts.timeoutMs ?? 5000;

  killTree(entry.pid, signal, `killTree ${entry.name}`);
  const exited = await waitExit(entry, timeoutMs);
  if (!exited) {
    killTree(entry.pid, "SIGKILL", `killTree ${entry.name}`);
    await waitExit(entry, 2000);
  }
  return entry;
}

function waitExit(entry: ProcEntry, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (entry.status === "exited") return resolve(true);
    let done = false;
    const cleanup = () => { done = true; clearTimeout(t); clearInterval(interval); };
    const t = setTimeout(() => { if (!done) { cleanup(); resolve(false); } }, timeoutMs);
    const interval = setInterval(() => {
      if (entry.status === "exited" && !done) { cleanup(); resolve(true); }
    }, 50);
  });
}

export function restart(name: string, timeoutMs = 5000): Promise<ProcEntry> {
  return withLock(`proc:${name}`, async () => {
    const existing = registry.get(name);
    if (!existing) throw new Error(`no such process: ${name}`);
    await stopLocked(existing, { timeoutMs });
    // Re-entrant note: we hold the lock, so nested start() would deadlock.
    // Call startLocked directly.
    return startLocked({
      name,
      cmd: existing.cmd,
      cwd: existing.cwd,
      env: existing.env,
      port: existing.port,
      idleTtlMs: existing.idleTtlMs,
      preferLocal: existing.preferLocal,
      stdin: existing.stdinMode,
      ifRunning: "restart",
    });
  });
}

/** Remove entry from registry; optionally stop it first. Serialized. */
export function remove(name: string, force = false): Promise<ProcEntry | undefined> {
  return withLock(`proc:${name}`, async () => {
    const entry = registry.get(name);
    if (!entry) return undefined;
    if (entry.status === "running") {
      if (!force) throw new Error(`"${name}" is still running; pass force=true or stop first`);
      await stopLocked(entry, { timeoutMs: 5000 });
    }
    registry.delete(name);
    notifyChange();
    return entry;
  });
}

/** Kill all running processes on supervisor shutdown. Not serialized — terminal path. */
export async function shutdownAll(): Promise<void> {
  const running = list().filter(e => e.status === "running");
  await Promise.all(running.map(e =>
    stopLocked(e, { timeoutMs: 3000 }).catch(err =>
      logError(`shutdown stop ${e.name}`, err))
  ));
}

// --- TTL sweeper ---

let sweeperTimer: NodeJS.Timeout | undefined;

export function startSweeper(): void {
  if (sweeperTimer) return;
  sweeperTimer = setInterval(sweep, config.sweepIntervalSec * 1000);
  sweeperTimer.unref?.();
}

export function stopSweeper(): void {
  if (sweeperTimer) { clearInterval(sweeperTimer); sweeperTimer = undefined; }
}

function sweep(): void {
  const now = Date.now();
  const graveMs = config.graveTtlSec * 1000;
  let changed = false;

  for (const [name, e] of registry) {
    if (e.status === "exited") {
      if (e.exitedAt && now - e.exitedAt > graveMs) {
        registry.delete(name);
        changed = true;
        logInfo(`grave-reap "${name}"`);
      }
      continue;
    }
    if (e.idleTtlMs && now - e.lastOutputAt > e.idleTtlMs) {
      logInfo(`idle-ttl expired for "${name}", stopping`);
      stop({ name, timeoutMs: 3000 }).catch(err => logError(`idle-stop ${name}`, err));
    }
  }

  // Global memory cap: if total bytes exceed cap, shrink the biggest ring by half.
  const capBytes = config.logTotalMb * 1024 * 1024;
  for (let pass = 0; pass < 3; pass++) {
    let total = 0;
    let biggest: ProcEntry | undefined;
    for (const e of registry.values()) {
      total += e.ring.byteSize();
      if (!biggest || e.ring.byteSize() > biggest.ring.byteSize()) biggest = e;
    }
    if (total <= capBytes || !biggest) break;
    const newCap = Math.max(500, Math.floor(biggest.ring.capacity / 2));
    logInfo(`log-mem cap hit, shrinking "${biggest.name}" ring ${biggest.ring.capacity} → ${newCap}`);
    biggest.ring.shrink(newCap);
  }

  if (changed) notifyChange();
}

// --- helpers ---

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 ? ` ${s % 60}s` : ""}`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60 ? ` ${m % 60}m` : ""}`;
}

export type { LogLine };
