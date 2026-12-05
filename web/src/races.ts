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
  rid: string; // the room it was typed in; it is never sent to another one
  text: string;
  ts: number;
}

// The pending text if it belongs to room rid, else null.
export function pendingFor(p: PendingText | null, rid: string): PendingText | null {
  return p && p.rid === rid ? p : null;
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
// The in-memory home key comes last, so a storage failure cannot fork the room.
export function keyCandidates(stored: string | null, fromLink: string | null, homeKey: string | null = null): string[] {
  const out: string[] = [];
  for (const k of [stored, fromLink, homeKey]) if (k && !out.includes(k)) out.push(k);
  return out;
}

// An error whose message is meant for the user.
export class UserError extends Error {}

// Key holder side: at most one offer is outstanding. It lasts until its
// reveal arrives (then until the user answers) or ttlMs pass without a
// reveal. After a deny or an expiry, no new offer for cooldownMs. This keeps
// a hostile server from collecting many offers and picking a lucky match.
export class OfferGate {
  private owner: string | null = null;
  private since = 0;
  private revealed = false;
  private blockedUntil = 0;

  constructor(
    private now: () => number,
    private ttlMs = 30_000,
    private cooldownMs = 3_000,
  ) {}

  private expire(): void {
    if (this.owner !== null && !this.revealed && this.now() >= this.since + this.ttlMs) {
      this.owner = null;
      this.blockedUntil = this.since + this.ttlMs + this.cooldownMs;
    }
  }

  // true when the request may be answered; the gate is then held by from
  tryStart(from: string): boolean {
    this.expire();
    if (this.owner !== null || this.now() < this.blockedUntil) return false;
    this.owner = from;
    this.since = this.now();
    this.revealed = false;
    return true;
  }

  // true while from holds the gate (an expired offer no longer does)
  isOwner(from: string): boolean {
    this.expire();
    return this.owner === from;
  }

  // a reveal counts only from the device the offer went to, once
  reveal(from: string): boolean {
    this.expire();
    if (this.owner !== from || this.revealed) return false;
    this.revealed = true;
    return true;
  }

  // the user approved: the exchange is over
  approve(): void {
    this.owner = null;
  }

  // denied, timed out or failed: wait before the next offer
  deny(): void {
    this.owner = null;
    this.blockedUntil = this.now() + this.cooldownMs;
  }

  // a new room or a left room starts clean
  reset(): void {
    this.owner = null;
    this.revealed = false;
    this.blockedUntil = 0;
  }
}

// Requester side: offers that arrive while another one is being tried.
export class OfferQueue {
  private seen = new Set<string>();
  private items: { from: string; pub: string }[] = [];

  constructor(private max = 5) {}

  // false when the sender was already seen or the queue is full
  push(from: string, pub: string): boolean {
    if (this.seen.has(from) || this.items.length >= this.max) return false;
    this.seen.add(from);
    this.items.push({ from, pub });
    return true;
  }

  next(): { from: string; pub: string } | undefined {
    return this.items.shift();
  }

  get size(): number {
    return this.items.length;
  }
}

// One holder's view of a gate that other holders share. The device has at most
// one outstanding offer in total; a holder that never started one cannot
// release another holder's offer by resetting.
export class GateLease {
  private id = "";

  constructor(
    private gate: OfferGate,
    private tag: string,
  ) {}

  private mine(): boolean {
    return this.id !== "" && this.gate.isOwner(this.id);
  }

  tryStart(from: string): boolean {
    const id = `${this.tag}:${from}`;
    if (!this.gate.tryStart(id)) return false;
    this.id = id;
    return true;
  }

  reveal(from: string): boolean {
    return this.gate.reveal(`${this.tag}:${from}`);
  }

  approve(): void {
    if (this.mine()) this.gate.approve();
    this.id = "";
  }

  deny(): void {
    if (this.mine()) this.gate.deny();
    this.id = "";
  }

  reset(): void {
    if (this.mine()) this.gate.reset();
    this.id = "";
  }
}

// Runs at most n async jobs at a time, the rest wait in order.
export class Limiter {
  private active = 0;
  private waiting: (() => void)[] = [];

  constructor(private n: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.n) await new Promise<void>((go) => this.waiting.push(go));
    else this.active++;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next(); // the slot passes to the next job
      else this.active--;
    }
  }
}

// A thumbnail download is skipped when the server header or the received
// bytes say it is over the cap. header: Content-Length text or null.
export function withinCap(header: string | null, received: number | null, cap: number): boolean {
  if (header !== null && header !== "") {
    const n = Number(header);
    if (!Number.isFinite(n) || n > cap) return false;
  }
  return received === null || received <= cap;
}
