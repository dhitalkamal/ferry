// Small pure helpers for the timing-sensitive parts of the page.
// An incoming text is applied only if it is newer than the newest one taken
// and newer than any local edit that has not been sent yet.
export function decideIncoming(lastTs, msgTs, pendingTs) {
    if (!(msgTs > lastTs))
        return "stale";
    if (pendingTs !== null && msgTs <= pendingTs)
        return "keep-local";
    return "apply";
}
// The pending text if it belongs to room rid, else null.
export function pendingFor(p, rid) {
    return p && p.rid === rid ? p : null;
}
// The timestamp for a new local edit: after the clock and after anything seen.
export function nextTs(now, lastTs) {
    return Math.max(now, lastTs + 1);
}
// Remembers ids whose "file-gone" arrived before their "file", for a while.
export class GoneSet {
    ttlMs;
    seen = new Map();
    constructor(ttlMs = 60_000) {
        this.ttlMs = ttlMs;
    }
    add(id, now) {
        this.prune(now);
        this.seen.set(id, now + this.ttlMs);
    }
    has(id, now) {
        const until = this.seen.get(id);
        if (until === undefined)
            return false;
        if (until <= now) {
            this.seen.delete(id);
            return false;
        }
        return true;
    }
    clear() {
        this.seen.clear();
    }
    get size() {
        return this.seen.size;
    }
    prune(now) {
        for (const [id, until] of this.seen)
            if (until <= now)
                this.seen.delete(id);
    }
}
// Only the newest token is valid; cancel() invalidates all of them.
export class Latest {
    n = 0;
    next() {
        return ++this.n;
    }
    cancel() {
        this.n++;
    }
    valid(token) {
        return token === this.n;
    }
}
// Keys to try in order: the stored one, then the one from the link.
// The in-memory home key comes last, so a storage failure cannot fork the room.
export function keyCandidates(stored, fromLink, homeKey = null) {
    const out = [];
    for (const k of [stored, fromLink, homeKey])
        if (k && !out.includes(k))
            out.push(k);
    return out;
}
// An error whose message is meant for the user.
export class UserError extends Error {
}
// Key holder side: at most one offer is outstanding. It lasts until its
// reveal arrives (then until the user answers) or ttlMs pass without a
// reveal. After a deny or an expiry, no new offer for cooldownMs. This keeps
// a hostile server from collecting many offers and picking a lucky match.
export class OfferGate {
    now;
    ttlMs;
    cooldownMs;
    owner = null;
    since = 0;
    revealed = false;
    blockedUntil = 0;
    constructor(now, ttlMs = 30_000, cooldownMs = 3_000) {
        this.now = now;
        this.ttlMs = ttlMs;
        this.cooldownMs = cooldownMs;
    }
    expire() {
        if (this.owner !== null && !this.revealed && this.now() >= this.since + this.ttlMs) {
            this.owner = null;
            this.blockedUntil = this.since + this.ttlMs + this.cooldownMs;
        }
    }
    // true when the request may be answered; the gate is then held by from
    tryStart(from) {
        this.expire();
        if (this.owner !== null || this.now() < this.blockedUntil)
            return false;
        this.owner = from;
        this.since = this.now();
        this.revealed = false;
        return true;
    }
    // true while from holds the gate (an expired offer no longer does)
    isOwner(from) {
        this.expire();
        return this.owner === from;
    }
    // a reveal counts only from the device the offer went to, once
    reveal(from) {
        this.expire();
        if (this.owner !== from || this.revealed)
            return false;
        this.revealed = true;
        return true;
    }
    // the user approved: the exchange is over
    approve() {
        this.owner = null;
    }
    // denied, timed out or failed: wait before the next offer
    deny() {
        this.owner = null;
        this.blockedUntil = this.now() + this.cooldownMs;
    }
    // a new room or a left room starts clean
    reset() {
        this.owner = null;
        this.revealed = false;
        this.blockedUntil = 0;
    }
}
// Requester side: offers that arrive while another one is being tried.
export class OfferQueue {
    max;
    seen = new Set();
    items = [];
    constructor(max = 5) {
        this.max = max;
    }
    // false when the sender was already seen or the queue is full
    push(from, pub) {
        if (this.seen.has(from) || this.items.length >= this.max)
            return false;
        this.seen.add(from);
        this.items.push({ from, pub });
        return true;
    }
    next() {
        return this.items.shift();
    }
    get size() {
        return this.items.length;
    }
}
// One holder's view of a gate that other holders share. The device has at most
// one outstanding offer in total; a holder that never started one cannot
// release another holder's offer by resetting.
export class GateLease {
    gate;
    tag;
    id = "";
    constructor(gate, tag) {
        this.gate = gate;
        this.tag = tag;
    }
    mine() {
        return this.id !== "" && this.gate.isOwner(this.id);
    }
    tryStart(from) {
        const id = `${this.tag}:${from}`;
        if (!this.gate.tryStart(id))
            return false;
        this.id = id;
        return true;
    }
    reveal(from) {
        return this.gate.reveal(`${this.tag}:${from}`);
    }
    approve() {
        if (this.mine())
            this.gate.approve();
        this.id = "";
    }
    deny() {
        if (this.mine())
            this.gate.deny();
        this.id = "";
    }
    reset() {
        if (this.mine())
            this.gate.reset();
        this.id = "";
    }
}
// Runs at most n async jobs at a time, the rest wait in order.
export class Limiter {
    n;
    active = 0;
    waiting = [];
    constructor(n) {
        this.n = n;
    }
    async run(fn) {
        if (this.active >= this.n)
            await new Promise((go) => this.waiting.push(go));
        else
            this.active++;
        try {
            return await fn();
        }
        finally {
            const next = this.waiting.shift();
            if (next)
                next(); // the slot passes to the next job
            else
                this.active--;
        }
    }
}
// A thumbnail download is skipped when the server header or the received
// bytes say it is over the cap. header: Content-Length text or null.
export function withinCap(header, received, cap) {
    if (header !== null && header !== "") {
        const n = Number(header);
        if (!Number.isFinite(n) || n > cap)
            return false;
    }
    return received === null || received <= cap;
}
