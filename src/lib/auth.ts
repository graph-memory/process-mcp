import { timingSafeEqual } from "node:crypto";

/** Constant-time string comparison. Leaks only length, not contents. */
export function safeStringEq(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
