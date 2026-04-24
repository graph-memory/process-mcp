import { z } from "zod";
import { remove } from "../registry.js";
import { text } from "./common.js";

export const removeSchema = {
  name: z.string().min(1).max(64),
  force: z.boolean().default(false)
    .describe(
      "If the process is still running, stop it first (SIGTERM → SIGKILL). " +
      "Without force, only exited entries can be removed.",
    ),
};

export async function removeHandler(args: { name: string; force?: boolean }) {
  let removed;
  try {
    removed = await remove(args.name, args.force ?? false);
  } catch (e) {
    return text(`Error: ${(e as Error).message}. Use force=true to stop and remove, or proc_stop first.`, true);
  }
  if (!removed) return text(`Error: no such process "${args.name}"`, true);

  const status =
    removed.exitCode !== null ? `exit_code=${removed.exitCode}` :
    removed.signal ? `signal=${removed.signal}` : "";
  return text(`Removed: ${args.name}${status ? ` (${status})` : ""}`);
}
