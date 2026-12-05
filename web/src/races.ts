// Small pure helpers for the timing-sensitive parts of the page.

export type TextVerdict = "apply" | "stale" | "keep-local";

// An incoming text is applied only if it is newer than the newest one taken
// and newer than any local edit that has not been sent yet.
export function decideIncoming(lastTs: number, msgTs: number, pendingTs: number | null): TextVerdict {
  if (!(msgTs > lastTs)) return "stale";
  if (pendingTs !== null && msgTs <= pendingTs) return "keep-local";
  return "apply";
}

// A local edit that could not be sent yet.
export interface PendingText {
  text: string;
  ts: number;
}

// The timestamp for a new local edit: after the clock and after anything seen.
export function nextTs(now: number, lastTs: number): number {
  return Math.max(now, lastTs + 1);
}

// Remembers ids whose "file-gone" arrived before their "file", for a while.
export class GoneSet {
  private seen = new Map<string, number>();

  constructor(private ttlMs = 60_000) {}

  add(id: string, now: number): void {
    this.prune(now);
    this.seen.set(id, now + this.ttlMs);
  }

  has(id: string, now: number): boolean {
    const until = this.seen.get(id);
    if (until === undefined) return false;
    if (until <= now) {
      this.seen.delete(id);
      return false;
    }
    return true;
  }

  clear(): void {
    this.seen.clear();
  }

  get size(): number {
    return this.seen.size;
  }

  private prune(now: number): void {
    for (const [id, until] of this.seen) if (until <= now) this.seen.delete(id);
  }
}

// Only the newest token is valid; cancel() invalidates all of them.
export class Latest {
  private n = 0;

  next(): number {
    return ++this.n;
  }

  cancel(): void {
    this.n++;
  }

  valid(token: number): boolean {
    return token === this.n;
  }
}

// Keys to try in order: the stored one, then the one from the link.
export function keyCandidates(stored: string | null, fromLink: string | null): string[] {
  const out: string[] = [];
  for (const k of [stored, fromLink]) if (k && !out.includes(k)) out.push(k);
  return out;
}

// An error whose message is meant for the user.
export class UserError extends Error {}
