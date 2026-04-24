import { z } from "zod";
import { execa } from "execa";
import { list } from "../registry.js";
import { text } from "./common.js";

export const portWhoSchema = {
  port: z.number().int().positive().max(65_535),
};

type Listener = { command: string; pid: number };

export async function portWhoHandler(args: { port: number }) {
  const port = args.port;

  let listeners: Listener[];
  try {
    listeners = process.platform === "win32"
      ? await findListenersWindows(port)
      : await findListenersUnix(port);
  } catch (e) {
    return text(`Error: could not discover port owner (${(e as Error).message})`, true);
  }

  if (listeners.length === 0) return text(`Port ${port}: free`);

  const ours = list();
  const out: string[] = [`Port ${port}:`];
  for (const row of listeners) {
    const match = ours.find(e => e.status === "running" && e.pid === row.pid);
    if (match) {
      out.push(`  in use by pid=${row.pid} → proc_mcp name: ${match.name} (${row.command})`);
    } else {
      out.push(`  in use by pid=${row.pid} → external; command: ${row.command}`);
    }
  }
  return text(out.join("\n"));
}

async function findListenersUnix(port: number): Promise<Listener[]> {
  const result = await execa("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], {
    reject: false,
    buffer: true,
    stdout: "pipe",
    stderr: "pipe",
  });
  // lsof returns 1 when no results — treat as empty list, not error.
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    throw new Error(`lsof exit ${result.exitCode}: ${result.stderr ?? ""}`);
  }
  const stdout = (result.stdout as string | undefined) ?? "";
  const lines = stdout.split("\n").filter(l => l && !l.startsWith("COMMAND"));
  const rows: Listener[] = [];
  for (const line of lines) {
    const cols = line.split(/\s+/);
    if (cols.length < 2) continue;
    const pid = Number(cols[1]);
    if (!Number.isFinite(pid)) continue;
    rows.push({ command: cols[0], pid });
  }
  return dedupeByPid(rows);
}

async function findListenersWindows(port: number): Promise<Listener[]> {
  const netstat = await execa("netstat", ["-ano", "-p", "TCP"], {
    reject: false,
    buffer: true,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (netstat.exitCode !== 0) {
    throw new Error(`netstat exit ${netstat.exitCode}: ${netstat.stderr ?? ""}`);
  }
  const stdout = (netstat.stdout as string | undefined) ?? "";
  const pids = new Set<number>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("TCP")) continue;
    const cols = line.split(/\s+/);
    // Proto  LocalAddress  ForeignAddress  State  PID
    if (cols.length < 5) continue;
    const state = cols[3];
    if (state !== "LISTENING") continue;
    const localAddr = cols[1];
    const m = localAddr.match(/:(\d+)$/);
    if (!m || Number(m[1]) !== port) continue;
    const pid = Number(cols[4]);
    if (Number.isFinite(pid)) pids.add(pid);
  }
  if (pids.size === 0) return [];

  // Resolve names via tasklist in one shot.
  const pidList = Array.from(pids);
  const tasklist = await execa("tasklist", ["/NH", "/FO", "CSV"], {
    reject: false,
    buffer: true,
    stdout: "pipe",
    stderr: "pipe",
  });
  const nameByPid = new Map<number, string>();
  if (tasklist.exitCode === 0) {
    const out = (tasklist.stdout as string | undefined) ?? "";
    for (const line of out.split(/\r?\n/)) {
      // CSV: "name.exe","PID","Console","Session","Mem"
      const m = line.match(/^"([^"]+)","(\d+)"/);
      if (!m) continue;
      nameByPid.set(Number(m[2]), m[1]);
    }
  }
  return pidList.map(pid => ({ pid, command: nameByPid.get(pid) ?? "(unknown)" }));
}

function dedupeByPid(rows: Listener[]): Listener[] {
  const seen = new Set<number>();
  const out: Listener[] = [];
  for (const r of rows) {
    if (seen.has(r.pid)) continue;
    seen.add(r.pid);
    out.push(r);
  }
  return out;
}
