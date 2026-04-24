import { z } from "zod";
import { restart, get } from "../registry.js";
import { text, formatEntrySummary } from "./common.js";

export const restartSchema = {
  name: z.string().min(1).max(64),
  timeout_ms: z.number().int().positive().max(300_000).default(5000)
    .describe("Stop timeout before SIGKILL. Same semantics as proc_stop."),
};

export async function restartHandler(args: { name: string; timeout_ms?: number }) {
  const existing = get(args.name);
  if (!existing) return text(`Error: no such process "${args.name}"`, true);

  const entry = await restart(args.name, args.timeout_ms);

  if (entry.status === "exited") {
    const tail = entry.ring.readTail({ limit: 20 });
    let body = formatEntrySummary(entry, "Restarted but exited early");
    if (tail.length > 0) {
      body += "\n\n── last output ──\n";
      body += tail.map(l => `[${l.stream}] ${l.text}`).join("\n");
    }
    return text(body, true);
  }

  return text(formatEntrySummary(entry, "Restarted"));
}
