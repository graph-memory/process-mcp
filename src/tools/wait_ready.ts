import { z } from "zod";
import { get } from "../registry.js";
import { text } from "./common.js";
import type { LogLine } from "../logs.js";

export const waitReadySchema = {
  name: z.string().min(1).max(64),
  url: z.string().url().max(2_048).optional()
    .describe("If set, poll this URL and succeed when it returns a status in expect_status."),
  expect_status: z.union([
    z.number().int().min(100).max(599),
    z.array(z.number().int().min(100).max(599)).max(20),
  ]).optional()
    .describe("Accepted HTTP status code(s) for the url check. Default: any 2xx or 3xx."),
  pattern: z.string().max(512).optional()
    .describe("Regex (JS flavor). Succeeds when a log line (existing or future) matches. Max length 512 — keep it simple to avoid ReDoS."),
  timeout_ms: z.number().int().positive().max(600_000).default(30_000),
  interval_ms: z.number().int().min(50).max(60_000).default(200)
    .describe("URL polling interval. Pattern check is push-based and does not use this."),
};

export async function waitReadyHandler(args: {
  name: string;
  url?: string;
  expect_status?: number | number[];
  pattern?: string;
  timeout_ms?: number;
  interval_ms?: number;
}) {
  const entry = get(args.name);
  if (!entry) return text(`Error: no such process "${args.name}"`, true);

  if (!args.url && !args.pattern) {
    return text(`Error: at least one of url or pattern must be set`, true);
  }
  if (entry.status === "exited") {
    const tail = entry.ring.readTail({ limit: 20 });
    const tailText = tail.length ? `\n── last output ──\n${tail.map(l => `[${l.stream}] ${l.text}`).join("\n")}` : "";
    return text(
      `Error: process "${args.name}" is not running (exit_code=${entry.exitCode ?? "-"}${entry.signal ? `, signal=${entry.signal}` : ""})${tailText}`,
      true,
    );
  }

  const timeoutMs = args.timeout_ms ?? 30_000;
  const intervalMs = args.interval_ms ?? 200;
  const startedAt = Date.now();

  let patternRe: RegExp | undefined;
  if (args.pattern) {
    try { patternRe = new RegExp(args.pattern); }
    catch (e) { return text(`Error: invalid pattern: ${(e as Error).message}`, true); }
  }

  const acceptStatus = (code: number): boolean => {
    if (args.expect_status === undefined) return code >= 200 && code < 400;
    const list = Array.isArray(args.expect_status) ? args.expect_status : [args.expect_status];
    return list.includes(code);
  };

  return new Promise<ReturnType<typeof text>>((resolve) => {
    let resolved = false;
    const teardown: Array<() => void> = [];
    const finish = (result: ReturnType<typeof text>) => {
      if (resolved) return;
      resolved = true;
      for (const fn of teardown) { try { fn(); } catch { /* noop */ } }
      resolve(result);
    };

    // timeout
    const timer = setTimeout(() => {
      finish(text(
        `Error: "${args.name}" not ready after ${timeoutMs}ms` +
        `${args.url ? ` (url ${args.url} never returned an accepted status)` : ""}` +
        `${args.pattern ? ` (pattern /${args.pattern}/ never matched)` : ""}`,
        true,
      ));
    }, timeoutMs);
    teardown.push(() => clearTimeout(timer));

    // watch for unexpected death
    const deathCheck = setInterval(() => {
      const cur = get(args.name);
      if (cur && cur.status === "exited") {
        const tail = cur.ring.readTail({ limit: 20 });
        const tailText = tail.length ? `\n── last output ──\n${tail.map(l => `[${l.stream}] ${l.text}`).join("\n")}` : "";
        finish(text(
          `Error: "${args.name}" died while waiting (exit_code=${cur.exitCode ?? "-"}${cur.signal ? `, signal=${cur.signal}` : ""})${tailText}`,
          true,
        ));
      }
    }, 100);
    teardown.push(() => clearInterval(deathCheck));

    // pattern: scan current buffer, then subscribe
    if (patternRe) {
      const re = patternRe;
      const existing = entry.ring.readTail({ limit: entry.ring.currentSize() });
      for (const l of existing) {
        if (re.test(l.text)) {
          finish(text(`Ready: ${args.name} in ${Date.now() - startedAt}ms (log matched ${re})`));
          return;
        }
      }
      const unsub = entry.ring.subscribe((line: LogLine) => {
        if (re.test(line.text)) {
          finish(text(`Ready: ${args.name} in ${Date.now() - startedAt}ms (log matched ${re})`));
        }
      });
      teardown.push(unsub);
    }

    // url: poll in the background
    if (args.url) {
      const url = args.url;
      let aborted = false;
      teardown.push(() => { aborted = true; });
      (async () => {
        while (!aborted && !resolved) {
          try {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), Math.min(intervalMs * 2, 5000));
            const res = await fetch(url, { signal: ctrl.signal }).catch(() => undefined);
            clearTimeout(t);
            if (res && acceptStatus(res.status)) {
              finish(text(`Ready: ${args.name} in ${Date.now() - startedAt}ms (url ${url} → ${res.status})`));
              return;
            }
          } catch { /* ignore */ }
          await new Promise(r => setTimeout(r, intervalMs));
        }
      })();
    }
  });
}
