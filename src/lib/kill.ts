import { execa } from "execa";
import { logError } from "../log.js";

/**
 * Send a signal to the entire process tree rooted at `pid`.
 *
 * POSIX: requires the child to have been spawned with `detached: true`, which
 * makes its PID equal to its process group ID. We then signal `-pgid`.
 *
 * Windows: uses `taskkill /T` to walk the child tree. SIGKILL maps to `/F`.
 */
export function killTree(pid: number, signal: NodeJS.Signals, label = "killTree"): void {
  try {
    if (process.platform === "win32") {
      const force = signal === "SIGKILL" ? ["/F"] : [];
      execa("taskkill", ["/pid", String(pid), "/T", ...force], { reject: false });
    } else {
      process.kill(-pid, signal);
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") logError(label, e);
  }
}

/**
 * Should children be spawned in their own process group?
 * Yes on POSIX (for `kill -pgid`), no on Windows (we use `taskkill /T` instead).
 */
export const DETACHED_ON_SPAWN = process.platform !== "win32";
