// Pure WebCrypto helpers. Nothing here touches the DOM or the network.
import { buildGrantPayload, parseGrantPayload } from "./home.js";
import { CHUNK_SIZE } from "./chunks.js";
import { sanitizeName } from "./names.js";
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });
const subtle = globalThis.crypto.subtle;
export function b64uEncode(bytes) {
    let s = "";
    for (const b of bytes)
        s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function b64uDecode(text) {
    if (!/^[A-Za-z0-9_-]*$/.test(text))
        throw new Error("bad base64url");
    const pad = "=".repeat((4 - (text.length % 4)) % 4);
    const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
function concat(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
}
export async function generateRoomKey() {
    return subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
}
export async function exportRoomKey(key) {
    return b64uEncode(new Uint8Array(await subtle.exportKey("raw", key)));
}
export async function importRoomKey(raw) {
    const bytes = b64uDecode(raw);
    if (bytes.length !== 32)
        throw new Error("room key must be 32 bytes");
    return subtle.importKey("raw", bytes, { name: "AES-GCM" }, true, ["encrypt", "decrypt"]);
}
// data = base64url(iv(12) || ciphertext); the rid is bound as additional data
async function seal(key, aad, plain) {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, plain));
    return b64uEncode(concat(iv, ct));
}
async function open(key, aad, data) {
    const all = b64uDecode(data);
    if (all.length < 12 + 16)
        throw new Error("ciphertext too short");
    const iv = all.slice(0, 12);
    const ct = all.slice(12);
    return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, ct));
}
export function encrypt(key, rid, text, ts = Date.now()) {
    return seal(key, rid, enc.encode(JSON.stringify({ t: text, ts })));
}
export async function decrypt(key, rid, data) {
    const m = JSON.parse(dec.decode(await open(key, rid, data)));
    if (typeof m.t !== "string" || typeof m.ts !== "number" || !Number.isFinite(m.ts)) {
        throw new Error("bad text message");
    }
    return { t: m.t, ts: m.ts };
}
export const presenceAad = (rid) => `${rid}:presence`;
export function encryptPresence(key, rid, name) {
    return seal(key, presenceAad(rid), enc.encode(JSON.stringify({ n: sanitizeName(name) })));
}
export async function decryptPresence(key, rid, data) {
    const m = JSON.parse(dec.decode(await open(key, presenceAad(rid), data)));
    if (typeof m.n !== "string")
        throw new Error("bad presence");
    return sanitizeName(m.n);
}
// Raw bytes: iv(12) || ciphertext, for file bodies. aad binds the purpose.
export async function encryptBytes(key, aad, plain) {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, plain));
    return concat(iv, ct);
}
export async function decryptBytes(key, aad, data) {
    if (data.length < 12 + 16)
        throw new Error("ciphertext too short");
    const iv = data.slice(0, 12);
    const ct = data.slice(12);
    return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, ct));
}
export function isChunked(meta) {
    return meta.v === 2 && meta.chunk === CHUNK_SIZE;
}
export const fileAad = (rid, fid) => `${rid}:file:${fid}`;
export function newFid() {
    return b64uEncode(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}
export const metaAad = (rid) => `${rid}:meta`;
export function encryptMeta(key, rid, meta) {
    return seal(key, metaAad(rid), enc.encode(JSON.stringify(meta)));
}
export async function decryptMeta(key, rid, data) {
    const m = JSON.parse(dec.decode(await open(key, metaAad(rid), data)));
    if (typeof m.fid !== "string" || typeof m.name !== "string" || typeof m.type !== "string" || typeof m.size !== "number") {
        throw new Error("bad file metadata");
    }
    const out = { fid: m.fid, name: m.name, type: m.type, size: m.size };
    if (typeof m.v === "number")
        out.v = m.v;
    if (typeof m.chunk === "number")
        out.chunk = m.chunk;
    return out;
}
export async function makeRequest() {
    const pair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const pub = b64uEncode(new Uint8Array(await subtle.exportKey("raw", pair.publicKey)));
    return { priv: pair.privateKey, pub };
}
async function wrapKey(priv, peerPub, rid) {
    const peer = await subtle.importKey("raw", b64uDecode(peerPub), { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = await subtle.deriveBits({ name: "ECDH", public: peer }, priv, 256);
    const base = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
    return subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode(rid), info: enc.encode("ferry key grant") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
// 4 digits from the first 2 bytes of SHA-256(sorted(pubA, pubB) concatenated)
export async function confirmCode(pubA, pubB) {
    const [x, y] = [b64uDecode(pubA), b64uDecode(pubB)].sort(compareBytes);
    const hash = new Uint8Array(await subtle.digest("SHA-256", concat(x, y)));
    const n = (hash[0] << 8) | hash[1];
    return String(n % 10000).padStart(4, "0");
}
function compareBytes(a, b) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
        if (a[i] !== b[i])
            return a[i] - b[i];
    }
    return a.length - b.length;
}
// The requester commits to its key before it sees any offer.
export async function commitment(pub) {
    return b64uEncode(new Uint8Array(await subtle.digest("SHA-256", b64uDecode(pub))));
}
export async function checkCommitment(pub, commit) {
    try {
        const a = b64uDecode(await commitment(pub));
        const b = b64uDecode(commit);
        return a.length === b.length && a.every((v, i) => v === b[i]);
    }
    catch {
        return false;
    }
}
// `mine` is the approver's one-time pair, sent as the key-offer.
export async function makeGrant(roomKey, rid, requesterPub, mine, home) {
    const wrap = await wrapKey(mine.priv, requesterPub, rid);
    const raw = new Uint8Array(await subtle.exportKey("raw", roomKey));
    const payload = buildGrantPayload(raw, b64uEncode(raw), home);
    return {
        data: await seal(wrap, rid, new Uint8Array(payload)),
        code: await confirmCode(mine.pub, requesterPub),
    };
}
export async function openGrant(req, rid, offerPub, data) {
    const wrap = await wrapKey(req.priv, offerPub, rid);
    const bytes = await open(wrap, rid, data);
    const p = parseGrantPayload(bytes, b64uDecode);
    const key = await subtle.importKey("raw", new Uint8Array(p.raw), { name: "AES-GCM" }, true, ["encrypt", "decrypt"]);
    return { key, code: await confirmCode(offerPub, req.pub), home: p.home };
}
