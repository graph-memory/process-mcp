import { z } from "zod";
import { list, formatDuration } from "../registry.js";
import { text, uptime } from "./common.js";
import { config } from "../config.js";

export const listSchema = {
  status: z.enum(["running", "exited", "all"]).default("all"),
};

export async function listHandler(args: { status?: "running" | "exited" | "all" }) {
  const status = args.status ?? "all";
  const entries = list().filter(e => status === "all" || e.status === status);
  if (entries.length === 0) return text("No processes.");

  // fixed-width formatter
  const rows = entries.map(e => {
    const name = e.name;
    const st = e.status;
    const pid = e.status === "running" ? String(e.pid ?? "-") : "-";
    const port = e.port !== undefined ? String(e.port) : "-";
    const up = e.status === "running" ? formatDuration(uptime(e)) : "-";
    const idle = e.status === "running" && e.idleTtlMs
      ? `${formatDuration(Date.now() - e.lastOutputAt)} / ${formatDuration(e.idleTtlMs)}`
      : e.status === "exited" && e.exitedAt
        ? `grave ${formatDuration(config.graveTtlSec * 1000 - (Date.now() - e.exitedAt))}`
        : "-";
    const exit = e.status === "exited"
      ? `${e.exitCode ?? "-"}${e.signal ? ` ${e.signal}` : ""}`
      : "-";
    return { name, st, pid, port, up, idle, exit };
  });

  const widths = {
    name: Math.max(4, ...rows.map(r => r.name.length)),
    st: Math.max(6, ...rows.map(r => r.st.length)),
    pid: Math.max(3, ...rows.map(r => r.pid.length)),
    port: Math.max(4, ...rows.map(r => r.port.length)),
    up: Math.max(6, ...rows.map(r => r.up.length)),
    idle: Math.max(4, ...rows.map(r => r.idle.length)),
    exit: Math.max(4, ...rows.map(r => r.exit.length)),
  };

  const pad = (s: string, w: number) => s.padEnd(w);
  const header =
    `${pad("NAME", widths.name)}  ${pad("STATUS", widths.st)}  ` +
    `${pad("PID", widths.pid)}  ${pad("PORT", widths.port)}  ` +
    `${pad("UPTIME", widths.up)}  ${pad("IDLE", widths.idle)}  ${pad("EXIT", widths.exit)}`;
  const body = rows.map(r =>
    `${pad(r.name, widths.name)}  ${pad(r.st, widths.st)}  ` +
    `${pad(r.pid, widths.pid)}  ${pad(r.port, widths.port)}  ` +
    `${pad(r.up, widths.up)}  ${pad(r.idle, widths.idle)}  ${pad(r.exit, widths.exit)}`
  ).join("\n");

  return text(`${header}\n${body}`);
}
