// Device names. Pure helpers: no DOM, no network.
export const MAX_NAME = 32;
export const NAME_KEY = "ferry:name";
// control characters, plus the bidi and zero-width marks that can disguise text
const STRIP = /[\p{Cc}\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;
// Returns "" when nothing usable is left.
export function sanitizeName(raw) {
    if (typeof raw !== "string")
        return "";
    const clean = raw.replace(STRIP, "").trim();
    return Array.from(clean).slice(0, MAX_NAME).join("").trim();
}
export function defaultName(ua, touchPoints = 0) {
    if (/iPhone|iPod/.test(ua))
        return "iPhone";
    if (/iPad/.test(ua))
        return "iPad";
    if (/Android/.test(ua))
        return /Mobile/.test(ua) ? "Android phone" : "Android tablet";
    if (/Windows/.test(ua))
        return "Windows PC";
    if (/Macintosh|Mac OS X/.test(ua))
        return touchPoints > 1 ? "iPad" : "Mac";
    if (/Linux|X11/.test(ua) && !/CrOS/.test(ua))
        return "Linux PC";
    return "This device";
}
// The key-request data: the commitment plus a label the server can read.
export function buildKeyRequest(commit, label) {
    return JSON.stringify({ c: commit, n: sanitizeName(label) });
}
export function parseKeyRequest(data) {
    let o;
    try {
        o = JSON.parse(data);
    }
    catch {
        return null;
    }
    if (typeof o !== "object" || o === null)
        return null;
    const r = o;
    if (typeof r.c !== "string")
        return null;
    return { commit: r.c, label: sanitizeName(r.n) };
}
// toHome: the request came in on the discovery connection, so approving hands out the home key
export function approveTitle(label, toHome = false) {
    const l = sanitizeName(label);
    const tail = toHome ? "wants to join your devices" : "wants to join";
    return l ? `${l} ${tail}` : `A device ${tail}`;
}
