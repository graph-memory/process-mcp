import { logError, logInfo } from "../log.js";
import { killTree } from "./kill.js";
import { isProcessAlive, readState, removeState, type StateChild } from "./state.js";

export type ReapResult = {
  foundState: boolean;
  prevSupervisorAlive: boolean;
  reaped: Array<{ pid: number; name: string }>;
  skipped: Array<{ pid: number; name: string; reason: string }>;
};

/**
 * Called before we start accepting connections. Looks for a state file left by
 * a previous supervisor. If the previous supervisor is gone but children still
 * run, kill them. If the previous supervisor is still alive (port collision,
 * two supervisors fighting), refuse to reap — that's not our job to arbitrate.
 */
export async function reapPreviousRun(statePath: string): Promise<ReapResult> {
  const result: ReapResult = {
    foundState: false,
    prevSupervisorAlive: false,
    reaped: [],
    skipped: [],
  };

  const state = readState(statePath);
  if (!state) return result;
  result.foundState = true;

  const prevAlive = isProcessAlive(state.supervisor_pid);
  result.prevSupervisorAlive = prevAlive;

  if (prevAlive) {
    // Another supervisor is running. Don't kill anything — the other owner will.
    // The listen() call we're about to do will fail with EADDRINUSE, which is
    // the correct surface for this error.
    logInfo(`reaper: previous supervisor (pid ${state.supervisor_pid}) is still alive; skipping reap`);
    for (const c of state.children) {
      result.skipped.push({ pid: c.pid, name: c.name, reason: "previous supervisor alive" });
    }
    return result;
  }

  // Previous supervisor is gone. Reap any children still alive.
  for (const c of state.children) {
    if (!isProcessAlive(c.pid)) {
      result.skipped.push({ pid: c.pid, name: c.name, reason: "already dead" });
      continue;
    }
    // We have no cheap way to verify PID re-use across a crash. Best-effort:
    // record time is in state, we assume PIDs aren't reused within minutes.
    // On Linux we could read /proc/<pid>/stat starttime; skipped for portability.
    try {
      killTree(c.pid, "SIGTERM", `reaper ${c.name}`);
      // short grace then SIGKILL
      await new Promise((r) => setTimeout(r, 500));
      if (isProcessAlive(c.pid)) killTree(c.pid, "SIGKILL", `reaper ${c.name}`);
      result.reaped.push({ pid: c.pid, name: c.name });
    } catch (e) {
      logError(`reaper ${c.name}`, e);
      result.skipped.push({ pid: c.pid, name: c.name, reason: `error: ${(e as Error).message}` });
    }
  }

  removeState(statePath);
  return result;
}

export function summarizeReap(r: ReapResult): string | undefined {
  if (!r.foundState) return undefined;
  if (r.prevSupervisorAlive) {
    return `previous supervisor still alive; ${r.skipped.length} children left alone`;
  }
  const reaped = r.reaped.length;
  const alreadyDead = r.skipped.filter((s) => s.reason === "already dead").length;
  if (reaped === 0 && alreadyDead === 0) return undefined;
  const parts: string[] = [];
  if (reaped) parts.push(`reaped ${reaped} orphan${reaped === 1 ? "" : "s"}`);
  if (alreadyDead) parts.push(`${alreadyDead} already gone`);
  return parts.join(", ") + ` from previous run`;
}

/** Format the summary for stderr boot log. */
export type { StateChild };
