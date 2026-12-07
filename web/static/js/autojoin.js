// Same-network devices join without clicks. The key exchange itself is
// unchanged; these helpers only decide when the two human steps are skipped.
export const ASK_KEY = "ferry:ask-join";
export const AUTO_INTERVAL_MS = 10_000;
// presences seen this soon after the key arrived are the devices already in
export const SETTLE_MS = 5_000;
/** Allows one automatic join per interval, so a flood of requests cannot
 * collect keys in bulk; the caller falls back to asking. */
export class AutoJoinLimiter {
    now;
    intervalMs;
    last = -Infinity;
    constructor(now = Date.now, intervalMs = AUTO_INTERVAL_MS) {
        this.now = now;
        this.intervalMs = intervalMs;
    }
    /** True when an automatic join may happen now; records it when true. */
    take() {
        const t = this.now();
        if (t - this.last < this.intervalMs)
            return false;
        this.last = t;
        return true;
    }
}
/** "auto" approves without a prompt; "ask" shows the approve sheet. net is
 * the server's word that the requester joined by its address (via "net"), not
 * by a room id or a pairing code. */
export function decide(net, ask, limiter) {
    if (ask || !net)
        return "ask";
    return limiter.take() ? "auto" : "ask";
}
/** Newcomer side: accept a grant without the code compare only when the
 * request went out in the network room, never for a code or QR join. */
export function acceptAuto(s) {
    return !s.linked && !s.joiningCode && !s.hasHome;
}
/** Tracks device names for the "joined" notice. Names seen while the room is
 * settling are the devices already in, and reconnects reuse a known name. */
export class JoinWatch {
    now;
    seen = new Set();
    ids = new Set();
    since = Infinity;
    constructor(now = Date.now) {
        this.now = now;
    }
    /** Call when this device gets the room key; starts the settle window. */
    keyed() {
        this.since = this.now();
    }
    /** Call when the key goes or the room changes. */
    reset() {
        this.seen.clear();
        this.ids.clear();
        this.since = Infinity;
    }
    /** True once for a device that shows up after the room settled. A known
     * client id with a new name is a rename; a known name with a new id is a
     * reconnect. Two devices with one name are announced once. */
    isNew(id, name) {
        if (!name)
            return false;
        const known = this.ids.has(id) || this.seen.has(name);
        this.ids.add(id);
        this.seen.add(name);
        return !known && this.now() - this.since >= SETTLE_MS;
    }
}
export function readAsk(store) {
    try {
        return store.getItem(ASK_KEY) === "1";
    }
    catch {
        return false;
    }
}
export function writeAsk(store, on) {
    try {
        if (on)
            store.setItem(ASK_KEY, "1");
        else
            store.removeItem(ASK_KEY);
    }
    catch {
        // private mode or full storage: the switch still works for this page
    }
}
