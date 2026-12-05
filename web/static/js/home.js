// Home room and grant payload. Pure helpers: no DOM, no network.
export const HOME_KEY = "ferry:home";
export const KEY_PREFIX = "ferry:key:";
export const HISTORY_KEY = "ferry:history"; // old global key, only removed
export const HISTORY_PREFIX = "ferry:history:";
export const historyKey = (rid) => `${HISTORY_PREFIX}${rid}`;
export const RID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export function parseHome(raw) {
    if (!raw)
        return null;
    try {
        const o = JSON.parse(raw);
        if (typeof o.rid !== "string" || typeof o.key !== "string")
            return null;
        if (!RID_PATTERN.test(o.rid) || !KEY_PATTERN.test(o.key))
            return null;
        return { rid: o.rid, key: o.key };
    }
    catch {
        return null;
    }
}
export function loadHome(s) {
    try {
        return parseHome(s.getItem(HOME_KEY));
    }
    catch {
        return null;
    }
}
// false when storage refused; the caller then keeps the home for this visit only
export function saveHome(s, h) {
    try {
        s.setItem(HOME_KEY, JSON.stringify({ rid: h.rid, key: h.key }));
        return true;
    }
    catch {
        return false;
    }
}
// removes the home, every stored room key and the clip history
export function forgetAll(s) {
    try {
        const doomed = [HOME_KEY, HISTORY_KEY];
        for (let i = 0; i < s.length; i++) {
            const k = s.key(i);
            if (k && (k.startsWith(KEY_PREFIX) || k.startsWith(HISTORY_PREFIX)))
                doomed.push(k);
        }
        for (const k of doomed)
            s.removeItem(k);
    }
    catch {
        // storage blocked: nothing was saved
    }
}
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });
export function buildGrantPayload(raw, b64Key, home) {
    if (home === undefined)
        return raw;
    return enc.encode(JSON.stringify({ k: b64Key, r: home }));
}
export function parseGrantPayload(bytes, decodeKey) {
    if (bytes.length === 32)
        return { raw: bytes };
    const o = JSON.parse(dec.decode(bytes));
    if (typeof o.k !== "string" || typeof o.r !== "string" || !RID_PATTERN.test(o.r))
        throw new Error("bad grant");
    const raw = decodeKey(o.k);
    if (raw.length !== 32)
        throw new Error("bad room key");
    return { raw, home: o.r };
}
export function acceptGrant(i) {
    if (i.grantHome === undefined || i.grantHome === i.rid)
        return "accept";
    return i.fromNetwork ? "move" : "reject";
}
// An explicit link beats a code, and a code beats the home.
export function openOnLoad(i) {
    if (i.hash) {
        const sameAsHome = i.home !== null && i.home.rid === i.hash.rid;
        return { kind: "link", rid: i.hash.rid, k: i.hash.k, confirm: i.home !== null && !sameAsHome };
    }
    if (i.code)
        return { kind: "code", code: i.code };
    if (i.home)
        return { kind: "home", rid: i.home.rid, key: i.home.key };
    return { kind: "none" };
}
