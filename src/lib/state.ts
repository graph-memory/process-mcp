/**
 * Supervisor state file: a best-effort record of children we own, written to disk
 * so the NEXT supervisor run can reap them if we crashed.
 *
 *   Graceful shutdown → file deleted, nothing to do next time.
 *   Crash (SIGKILL, OOM, host reboot) → file survives; next startup reads it,
 *   checks each recorded PID, and tree-kills any still alive.
 *
 * PIDs are reused by the OS, so we sanity-check before killing:
 *   - the PID must still be alive (`kill -0` / tasklist)
 *   - and either (a) the previous supervisor is gone (so we're really
 *     the reaper, not racing a live instance), or (b) we refuse to reap.
 *
 * Not a perfect guarantee — between crash and next start, orphans live.
 * True "die with parent" needs PR_SET_PDEATHSIG (Linux) or JobObject (Windows);
 * we don't ship those for cross-platform simplicity.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";

export type StateChild = {
  pid: number;
  name: string;
  started: number;      // ms epoch
  cmd: string;          // display form
};

export type StateFile = {
  version: 1;
  supervisor_pid: number;
  supervisor_started: number;
  port: number;
  children: StateChild[];
};

/**
 * Where to put the state file. We use tmpdir() by design:
 *   - user-scoped on all supported OSes
 *   - wiped on reboot (POSIX /tmp convention) — and after reboot all zombies
 *     are dead anyway, so any stale state is useless
 *   - no XDG dir permission surprises (some systems have ~/.local/state owned by root)
 *
 * Override with PROC_MCP_STATE_DIR if you want persistence across reboots.
 */
function stateDir(): string {
  const override = process.env.PROC_MCP_STATE_DIR;
  if (override) return override;
  const uid = typeof userInfo === "function" ? safeUid() : "";
  const suffix = uid !== "" ? `-${uid}` : "";
  return join(tmpdir(), `process-mcp${suffix}`);
}

function safeUid(): string {
  try { return String(userInfo().uid); } catch { return ""; }
}

export function stateFilePath(port: number): string {
  return join(stateDir(), `${port}.json`);
}

export function readState(path: string): StateFile | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw) as StateFile;
    if (parsed && parsed.version === 1 && typeof parsed.supervisor_pid === "number") {
      return parsed;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function writeState(path: string, state: StateFile): void {
  const dir = dirname(path);
  try { mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  // Atomic-ish: write to tmp, rename over.
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

export function removeState(path: string): void {
  try { unlinkSync(path); } catch { /* ignore */ }
}

/** POSIX: kill -0 returns 0 if alive, ESRCH if not, EPERM if alive but no permission. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // EPERM means the process exists but we can't signal it — still counts as alive.
    return code === "EPERM";
  }
}
