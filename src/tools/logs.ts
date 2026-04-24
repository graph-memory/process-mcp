import { z } from "zod";
import { get } from "../registry.js";
import { text } from "./common.js";
import {
  compileWhere, levelsAtOrAbove, parseSince,
  type LogLevel, type LogLine,
} from "../logs.js";

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;

export const logsSchema = {
  name: z.string().min(1).max(64),
  tail: z.number().int().positive().max(10_000).default(200)
    .describe("Number of most-recent matching lines to return."),
  since: z.string().max(64).optional()
    .describe("Only return lines from this point on. Accepts an ISO timestamp or a relative duration (e.g. '30s', '5m', '1h', '2d')."),
  grep: z.string().max(512).optional()
    .describe("Regex (JS flavor) applied to the raw line text. Non-matching lines are skipped. Max length 512 — keep it simple to avoid ReDoS."),
  stream: z.enum(["out", "err", "both"]).default("both")
    .describe("Which streams to include."),
  level: z.union([z.enum(LEVELS), z.array(z.enum(LEVELS))]).optional()
    .describe("Filter by normalized JSON log level(s). Only applies to lines detected as JSON. Non-JSON lines are skipped when this is set."),
  min_level: z.enum(LEVELS).optional()
    .describe("Shortcut: include this level and all more severe. E.g. min_level='warn' → warn+error+fatal."),
  where: z.string().max(1_024).optional()
    .describe(
      "Structured predicate on JSON fields. Comma-separated clauses combined with AND. " +
      "Forms per clause: 'a.b=value' (exact string equality), 'a.b~=regex', or 'a.b' (field exists). " +
      "Example: 'req.method=POST,req.url~=^/api'. Non-JSON lines are skipped. Max length 1024.",
    ),
  format: z.enum(["auto", "pretty", "raw", "json"]).default("auto")
    .describe(
      "Output style. auto: pretty-print JSON lines, pass non-JSON through. pretty: same but forces pretty " +
      "even for non-JSON (no effect in practice). raw: original line text. json: one compact JSON envelope per line.",
    ),
};

export async function logsHandler(args: {
  name: string;
  tail?: number;
  since?: string;
  grep?: string;
  stream?: "out" | "err" | "both";
  level?: LogLevel | LogLevel[];
  min_level?: LogLevel;
  where?: string;
  format?: "auto" | "pretty" | "raw" | "json";
}) {
  const entry = get(args.name);
  if (!entry) return text(`Error: no such process "${args.name}"`, true);

  let sinceTs: number | undefined;
  if (args.since) {
    try { sinceTs = parseSince(args.since); }
    catch (e) { return text(`Error: ${(e as Error).message}`, true); }
  }

  let levelSet: Set<LogLevel> | undefined;
  if (args.level) {
    levelSet = new Set(Array.isArray(args.level) ? args.level : [args.level]);
  } else if (args.min_level) {
    levelSet = new Set(levelsAtOrAbove(args.min_level));
  }

  let grepRe: RegExp | undefined;
  if (args.grep) {
    try { grepRe = new RegExp(args.grep); }
    catch (e) { return text(`Error: invalid grep regex: ${(e as Error).message}`, true); }
  }

  let wherePred: ((line: LogLine) => boolean) | undefined;
  if (args.where) {
    try { wherePred = compileWhere(args.where); }
    catch (e) { return text(`Error: invalid where expression: ${(e as Error).message}`, true); }
  }

  const lines = entry.ring.readTail({
    limit: args.tail ?? 200,
    sinceTs,
    stream: args.stream ?? "both",
    grep: grepRe,
    level: levelSet,
    where: wherePred,
  });

  const format = args.format ?? "auto";
  const rendered = lines.map(l => renderLine(l, format, args.name)).join("\n");

  const totalWritten = entry.ring.totalWritten();
  const dropped = entry.ring.dropped();
  const filterSummary = summarizeFilters(args);
  const header =
    `── ${entry.name}, ${lines.length} line${lines.length === 1 ? "" : "s"} shown` +
    (filterSummary ? ` (${filterSummary})` : "") +
    ` out of ${entry.ring.currentSize()} buffered` +
    (dropped > 0 ? `; ${dropped} older dropped, ${totalWritten} total written` : "") +
    ` ──`;

  return text(lines.length === 0 ? `${header}\n(no lines match)` : `${header}\n${rendered}`);
}

function summarizeFilters(args: {
  since?: string; stream?: string; level?: LogLevel | LogLevel[];
  min_level?: LogLevel; where?: string; grep?: string;
}): string {
  const parts: string[] = [];
  if (args.since) parts.push(`since=${args.since}`);
  if (args.stream && args.stream !== "both") parts.push(`stream=${args.stream}`);
  if (args.level) parts.push(`level=${Array.isArray(args.level) ? args.level.join("+") : args.level}`);
  if (args.min_level) parts.push(`min_level=${args.min_level}`);
  if (args.where) parts.push(`where=${args.where}`);
  if (args.grep) parts.push(`grep=${args.grep}`);
  return parts.join(" ");
}

function fmtTs(ms: number): string {
  return new Date(ms).toISOString().slice(11, 23);
}

function renderLine(l: LogLine, format: "auto" | "pretty" | "raw" | "json", procName: string): string {
  if (format === "raw") {
    return `[${fmtTs(l.ts)} ${l.stream}] ${l.text}${l.truncated ? " …[truncated]" : ""}`;
  }
  if (format === "json") {
    const env = {
      ts: l.ts, stream: l.stream, text: l.text,
      level: l.level, msg: l.msg, json: l.json, truncated: l.truncated,
    };
    return JSON.stringify(env);
  }
  // auto / pretty
  if (l.json && (l.level || l.msg)) {
    const first = `${fmtTs(l.ts)}  ${(l.level ?? "-").padEnd(5)}  [${procName}/${l.stream}]  ${l.msg ?? ""}`.trimEnd();
    const kv = renderExtras(l.json);
    return kv ? `${first}\n              ${kv}` : first;
  }
  return `${fmtTs(l.ts)}  [${procName}/${l.stream}]  ${l.text}${l.truncated ? " …[truncated]" : ""}`;
}

const HIDDEN_JSON_KEYS = new Set([
  "level", "severity", "levelname", "lvl",
  "msg", "message", "event",
  "time", "timestamp", "ts",
  "pid", "hostname", "host", "name",
  "v",
]);

function renderExtras(obj: Record<string, unknown>): string {
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (HIDDEN_JSON_KEYS.has(k)) continue;
    pairs.push(...flattenPair(k, v));
  }
  return pairs.join("  ");
}

function flattenPair(key: string, val: unknown): string[] {
  if (val === null || val === undefined) return [`${key}=${val}`];
  if (typeof val === "object" && !Array.isArray(val)) {
    const out: string[] = [];
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out.push(...flattenPair(`${key}.${k}`, v));
    }
    return out;
  }
  // scalar or array
  const s = typeof val === "string" ? val : JSON.stringify(val);
  return [`${key}=${s}`];
}
