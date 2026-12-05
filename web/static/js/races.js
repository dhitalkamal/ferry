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
export function keyCandidates(stored, fromLink) {
    const out = [];
    for (const k of [stored, fromLink])
        if (k && !out.includes(k))
            out.push(k);
    return out;
}
// An error whose message is meant for the user.
export class UserError extends Error {
}
