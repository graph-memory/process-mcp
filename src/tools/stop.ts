import { z } from "zod";
import { stop, get, formatDuration } from "../registry.js";
import { text, uptime } from "./common.js";

export const stopSchema = {
  name: z.string().min(1).max(64),
  signal: z.enum(["SIGTERM", "SIGINT", "SIGKILL", "SIGHUP"]).default("SIGTERM")
    .describe("Initial signal sent to the process group."),
  timeout_ms: z.number().int().positive().max(300_000).default(5000)
    .describe("If still alive after this timeout, SIGKILL is sent to the whole process group."),
};

export async function stopHandler(args: {
  name: string;
  signal?: "SIGTERM" | "SIGINT" | "SIGKILL" | "SIGHUP";
  timeout_ms?: number;
}) {
  const existing = get(args.name);
  if (!existing) return text(`Error: no such process "${args.name}"`, true);

  if (existing.status === "exited") {
    return text(
      `Already exited: ${args.name}\n  exit_code: ${existing.exitCode ?? "-"}${existing.signal ? ` (signal ${existing.signal})` : ""}`,
    );
  }

  const entry = await stop({
    name: args.name,
    signal: args.signal,
    timeoutMs: args.timeout_ms,
  });

  return text(
    `Stopped: ${entry.name}\n` +
    `  exit_code: ${entry.exitCode ?? "-"}\n` +
    `  signal:    ${entry.signal ?? args.signal ?? "SIGTERM"}\n` +
    `  uptime:    ${formatDuration(uptime(entry))}`,
  );
}
