import type { ProcEntry } from "../registry.js";
import { formatDuration } from "../registry.js";

export type ToolResult = {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
};

export function text(s: string, isError = false): ToolResult {
  return { isError: isError || undefined, content: [{ type: "text", text: s }] };
}

export function formatEntrySummary(e: ProcEntry, header?: string): string {
  const lines: string[] = [];
  if (header) lines.push(`${header}: ${e.name}`);
  const displayCmd = Array.isArray(e.cmd) ? e.cmd.join(" ") : e.cmd;
  lines.push(`  pid:        ${e.pid ?? "-"}`);
  if (e.port !== undefined) lines.push(`  port:       ${e.port}`);
  lines.push(`  cwd:        ${e.cwd}`);
  lines.push(`  cmd:        ${displayCmd}`);
  lines.push(`  started_at: ${new Date(e.startedAt).toISOString()}`);
  if (e.idleTtlMs) lines.push(`  idle_ttl:   ${formatDuration(e.idleTtlMs)}`);
  if (e.status === "exited") {
    lines.push(`  exit_code:  ${e.exitCode ?? "-"}${e.signal ? ` (signal ${e.signal})` : ""}`);
    if (e.exitedAt) lines.push(`  exited_at:  ${new Date(e.exitedAt).toISOString()}`);
  }
  return lines.join("\n");
}

export function uptime(e: ProcEntry): number {
  const end = e.status === "exited" ? (e.exitedAt ?? Date.now()) : Date.now();
  return end - e.startedAt;
}
