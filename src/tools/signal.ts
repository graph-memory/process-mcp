import { z } from "zod";
import { get } from "../registry.js";
import { text } from "./common.js";
import { killTree } from "../lib/kill.js";

const SIGNALS = [
  "SIGHUP", "SIGINT", "SIGQUIT", "SIGUSR1", "SIGUSR2",
  "SIGTERM", "SIGWINCH", "SIGTSTP", "SIGCONT",
] as const;

export const signalSchema = {
  name: z.string().min(1).max(64),
  signal: z.enum(SIGNALS)
    .describe(
      "Signal to deliver. Common uses: SIGHUP (config reload), SIGUSR1/2 " +
      "(app-specific, e.g. nginx log rotation), SIGWINCH (terminal resize). " +
      "For stopping a process, use proc_stop instead — this tool does not wait " +
      "for exit and does not update the registry status.",
    ),
  tree: z.boolean().default(true)
    .describe("If true (default), signal the whole process tree. If false, signal only the root PID."),
};

export async function signalHandler(args: {
  name: string;
  signal: (typeof SIGNALS)[number];
  tree?: boolean;
}) {
  const entry = get(args.name);
  if (!entry) return text(`Error: no such process "${args.name}"`, true);
  if (entry.status !== "running" || !entry.pid) {
    return text(`Error: "${args.name}" is not running`, true);
  }
  const tree = args.tree ?? true;
  try {
    if (tree) {
      killTree(entry.pid, args.signal, `proc_signal ${args.name}`);
    } else {
      process.kill(entry.pid, args.signal);
    }
  } catch (e) {
    return text(`Error: failed to signal: ${(e as Error).message}`, true);
  }
  return text(
    `Sent ${args.signal} to ${args.name} (pid ${entry.pid}${tree ? ", tree" : ", root only"})`,
  );
}
