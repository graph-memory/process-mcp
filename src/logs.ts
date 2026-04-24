import { EventEmitter } from "node:events";
import { config } from "./config.js";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export type LogLine = {
  ts: number;
  stream: "out" | "err";
  text: string;
  truncated?: true;
  json?: Record<string, unknown>;
  level?: LogLevel;
  msg?: string;
};

// Strips common ANSI escape sequences from log text so `grep` works as users expect:
//   CSI: \x1b[30m, \x1b[2;4H
//   OSC: \x1b]0;title\x07 or \x1b]0;title\x1b\\
//   SS2/SS3/single-char: \x1bN, \x1bO<char>
//   Explicit reset / charset: \x1b(B, \x1b)0, \x1b=, \x1b>
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_]|[()#%][0-9A-Za-z])/g;

const LEVEL_RANK: Record<LogLevel, number> = {
  trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60,
};

export function levelRank(l: LogLevel): number { return LEVEL_RANK[l]; }

function extractLevel(obj: Record<string, unknown>): LogLevel | undefined {
  const raw = obj.level ?? obj.severity ?? obj.levelname ?? obj.lvl;

  if (typeof raw === "string") {
    const s = raw.toLowerCase();
    if (s === "warning") return "warn";
    if (s === "critical") return "fatal";
    if (["trace", "debug", "info", "warn", "error", "fatal"].includes(s)) {
      return s as LogLevel;
    }
    return undefined;
  }

  if (typeof raw === "number") {
    if (raw >= 60) return "fatal";
    if (raw >= 50) return "error";
    if (raw >= 40) return "warn";
    if (raw >= 30) return "info";
    if (raw >= 20) return "debug";
    return "trace";
  }

  return undefined;
}

function extractMsg(obj: Record<string, unknown>): string | undefined {
  const raw = obj.msg ?? obj.message ?? obj.event;
  return typeof raw === "string" ? raw : undefined;
}

function parseJsonLine(text: string): Record<string, unknown> | undefined {
  const t = text.trimStart();
  if (t[0] !== "{") return undefined;
  try {
    const obj = JSON.parse(t);
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : undefined;
  } catch {
    return undefined;
  }
}

export class LogRing {
  private buf: (LogLine | undefined)[];
  private head = 0;
  private size = 0;
  private total = 0;
  private bytes = 0;
  private emitter = new EventEmitter();

  constructor(public capacity: number) {
    this.buf = new Array(capacity);
    // Unlimited listeners: a single proc can have many concurrent proc_wait_ready
    // calls. We add/remove them cleanly, and the listener is a small closure.
    this.emitter.setMaxListeners(0);
  }

  push(line: LogLine): void {
    const evicted = this.buf[this.head];
    if (evicted) this.bytes -= evicted.text.length;
    this.buf[this.head] = line;
    this.bytes += line.text.length;
    this.head = (this.head + 1) % this.capacity;
    this.size = Math.min(this.size + 1, this.capacity);
    this.total++;
    this.emitter.emit("line", line);
  }

  byteSize(): number { return this.bytes; }
  totalWritten(): number { return this.total; }
  currentSize(): number { return this.size; }
  dropped(): number { return Math.max(0, this.total - this.size); }

  /** Read newest-first up to limit, apply filters, return chronological order. */
  readTail(opts: {
    limit: number;
    sinceTs?: number;
    stream?: "out" | "err" | "both";
    grep?: RegExp;
    level?: Set<LogLevel>;
    where?: (line: LogLine) => boolean;
  }): LogLine[] {
    const { limit, sinceTs, stream, grep, level, where } = opts;
    const out: LogLine[] = [];
    let idx = (this.head - 1 + this.capacity) % this.capacity;

    for (let i = 0; i < this.size && out.length < limit; i++) {
      const line = this.buf[idx]!;
      idx = (idx - 1 + this.capacity) % this.capacity;
      if (sinceTs && line.ts < sinceTs) break;
      if (stream && stream !== "both" && line.stream !== stream) continue;
      if (level && (!line.level || !level.has(line.level))) continue;
      if (where && !where(line)) continue;
      if (grep && !grep.test(line.text)) continue;
      out.push(line);
    }
    out.reverse();
    return out;
  }

  subscribe(fn: (line: LogLine) => void): () => void {
    this.emitter.on("line", fn);
    return () => { this.emitter.off("line", fn); };
  }

  /** Shrink capacity in-place, dropping oldest lines. Used by the global-memory sweeper. */
  shrink(newCapacity: number): void {
    if (newCapacity >= this.capacity) return;
    const keep = this.readTail({ limit: newCapacity });
    this.buf = new Array(newCapacity);
    this.head = 0;
    this.size = 0;
    this.bytes = 0;
    this.capacity = newCapacity;
    for (const line of keep) {
      this.buf[this.head] = line;
      this.bytes += line.text.length;
      this.head = (this.head + 1) % this.capacity;
      this.size++;
    }
    // `total` is intentionally not reset, so `dropped()` still reflects reality.
  }
}

/** Split incoming byte chunks into LogLine records, stripping ANSI and truncating oversize. */
export function makeLineSplitter(
  stream: "out" | "err",
  onLine: (line: LogLine) => void,
) {
  let buf = "";
  const maxLen = config.logLineMax;

  function emit(raw: string) {
    let text = raw.replace(ANSI_RE, "");
    let truncated: true | undefined;
    if (text.length > maxLen) {
      text = text.slice(0, maxLen);
      truncated = true;
    }
    const line: LogLine = { ts: Date.now(), stream, text };
    if (truncated) line.truncated = true;
    const json = parseJsonLine(text);
    if (json) {
      line.json = json;
      const lvl = extractLevel(json);
      if (lvl) line.level = lvl;
      const msg = extractMsg(json);
      if (msg) line.msg = msg;
    }
    onLine(line);
  }

  return {
    feed(chunk: Buffer | string): void {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        emit(buf.slice(0, nl).replace(/\r$/, ""));
        buf = buf.slice(nl + 1);
      }
    },
    flush(): void {
      if (buf.length > 0) { emit(buf); buf = ""; }
    },
  };
}

/** Access a nested field by dotted path. Returns undefined if any segment is missing. */
export function getPath(obj: unknown, path: string): unknown {
  const parts = path.split(".");
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

type WherePredicate = { path: string; op: "exists" | "eq" | "regex"; value?: string; re?: RegExp };

const PATH_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;

/** Compile a `where` DSL string into a predicate function over LogLine. */
export function compileWhere(expr: string): (line: LogLine) => boolean {
  const clauses = expr.split(",").map(s => s.trim()).filter(Boolean);
  if (clauses.length === 0) {
    throw new Error("where expression is empty after trimming");
  }
  const preds: WherePredicate[] = clauses.map((c, i) => {
    const tildeIdx = c.indexOf("~=");
    if (tildeIdx > 0) {
      const path = c.slice(0, tildeIdx).trim();
      const rhs = c.slice(tildeIdx + 2);
      if (!PATH_RE.test(path)) throw new Error(`clause ${i + 1}: invalid field path "${path}"`);
      try { return { path, op: "regex", re: new RegExp(rhs) }; }
      catch (e) { throw new Error(`clause ${i + 1}: invalid regex "${rhs}": ${(e as Error).message}`); }
    }
    const eqIdx = c.indexOf("=");
    if (eqIdx > 0) {
      const path = c.slice(0, eqIdx).trim();
      const value = c.slice(eqIdx + 1);
      if (!PATH_RE.test(path)) throw new Error(`clause ${i + 1}: invalid field path "${path}"`);
      return { path, op: "eq", value };
    }
    if (!PATH_RE.test(c)) throw new Error(`clause ${i + 1}: invalid field path "${c}" (expected 'a.b=v', 'a.b~=re', or 'a.b')`);
    return { path: c, op: "exists" };
  });

  return (line: LogLine) => {
    if (!line.json) return false;
    for (const p of preds) {
      const v = getPath(line.json, p.path);
      if (p.op === "exists") {
        if (v === undefined) return false;
      } else if (p.op === "eq") {
        if (String(v) !== p.value) return false;
      } else if (p.op === "regex") {
        if (!p.re!.test(String(v ?? ""))) return false;
      }
    }
    return true;
  };
}

/** Parse since="5m" / "30s" / "1h" / ISO timestamp → ms epoch. */
export function parseSince(raw: string): number {
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    const t = Date.parse(raw);
    if (Number.isNaN(t)) throw new Error(`invalid since: ${raw}`);
    return t;
  }
  const m = raw.match(/^(\d+)(ms|s|m|h|d)$/);
  if (!m) throw new Error(`invalid since: ${raw} (expected ISO timestamp or e.g. 5m, 30s, 1h)`);
  const n = Number(m[1]);
  const unit: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return Date.now() - n * unit[m[2]];
}

/** Levels at or above the given threshold. */
export function levelsAtOrAbove(min: LogLevel): LogLevel[] {
  const cutoff = levelRank(min);
  return (Object.keys(LEVEL_RANK) as LogLevel[]).filter(l => levelRank(l) >= cutoff);
}
