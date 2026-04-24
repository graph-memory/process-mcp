import { z } from "zod";
import { get } from "../registry.js";
import { text } from "./common.js";

export const stdinSchema = {
  name: z.string().min(1).max(64),
  data: z.string().max(1_048_576)
    .describe("Bytes to write to the process's stdin. Max 1 MB. Use an empty string with end=true to just close stdin."),
  end: z.boolean().default(false)
    .describe(
      "If true, close stdin (send EOF) after writing. Useful for programs that " +
      "wait for EOF before processing input, or to signal 'no more input'. " +
      "After close you cannot write again.",
    ),
  append_newline: z.boolean().default(false)
    .describe("If true, append '\\n' after `data`. Convenience for line-oriented protocols (REPLs, nc)."),
};

export async function stdinHandler(args: {
  name: string;
  data: string;
  end?: boolean;
  append_newline?: boolean;
}) {
  const entry = get(args.name);
  if (!entry) return text(`Error: no such process "${args.name}"`, true);
  if (entry.status !== "running" || !entry.child) {
    return text(`Error: "${args.name}" is not running`, true);
  }
  if (entry.stdinMode !== "pipe") {
    return text(
      `Error: "${args.name}" was started with stdin="ignore"; restart with stdin="pipe" to accept writes`,
      true,
    );
  }

  const stream = entry.child.stdin;
  if (!stream || stream.destroyed || stream.writableEnded) {
    return text(`Error: stdin for "${args.name}" is already closed`, true);
  }

  const payload = args.append_newline ? args.data + "\n" : args.data;
  const byteLen = Buffer.byteLength(payload, "utf8");

  try {
    await new Promise<void>((resolve, reject) => {
      const onErr = (e: Error) => reject(e);
      stream.once("error", onErr);
      const ok = stream.write(payload, "utf8", (err) => {
        stream.off("error", onErr);
        if (err) return reject(err);
        if (ok) return resolve();
        // back-pressure: wait for drain
        stream.once("drain", () => resolve());
      });
    });
  } catch (e) {
    return text(`Error: write failed: ${(e as Error).message}`, true);
  }

  const end = args.end ?? false;
  if (end) {
    try { stream.end(); } catch (e) { return text(`Error: end failed: ${(e as Error).message}`, true); }
  }

  return text(
    `Wrote ${byteLen} byte${byteLen === 1 ? "" : "s"} to stdin of ${args.name}${end ? " and closed stdin (EOF)" : ""}`,
  );
}
