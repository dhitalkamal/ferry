// Pure WebCrypto helpers. Nothing here touches the DOM or the network.

import { buildGrantPayload, parseGrantPayload } from "./home.js";
import { CHUNK_SIZE } from "./chunks.js";
import { sanitizeName } from "./names.js";

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });
const subtle = globalThis.crypto.subtle;

export function b64uEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64uDecode(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("bad base64url");
  const pad = "=".repeat((4 - (text.length % 4)) % 4);
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export async function generateRoomKey(): Promise<CryptoKey> {
  return subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
}

export async function exportRoomKey(key: CryptoKey): Promise<string> {
  return b64uEncode(new Uint8Array(await subtle.exportKey("raw", key)));
}

export async function importRoomKey(raw: string): Promise<CryptoKey> {
  const bytes = b64uDecode(raw);
  if (bytes.length !== 32) throw new Error("room key must be 32 bytes");
  return subtle.importKey("raw", bytes, { name: "AES-GCM" }, true, ["encrypt", "decrypt"]);
}

// data = base64url(iv(12) || ciphertext); the rid is bound as additional data
async function seal(key: CryptoKey, aad: string, plain: Uint8Array<ArrayBuffer>): Promise<string> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, plain),
  );
  return b64uEncode(concat(iv, ct));
}

async function open(key: CryptoKey, aad: string, data: string): Promise<Uint8Array<ArrayBuffer>> {
  const all = b64uDecode(data);
  if (all.length < 12 + 16) throw new Error("ciphertext too short");
  const iv = all.slice(0, 12);
  const ct = all.slice(12);
  return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, ct));
}

export interface TextMsg {
  t: string;
  ts: number; // unix ms at the sender
}

export function encrypt(key: CryptoKey, rid: string, text: string, ts: number = Date.now()): Promise<string> {
  return seal(key, rid, enc.encode(JSON.stringify({ t: text, ts })));
}

export async function decrypt(key: CryptoKey, rid: string, data: string): Promise<TextMsg> {
  const m = JSON.parse(dec.decode(await open(key, rid, data))) as Partial<TextMsg>;
  if (typeof m.t !== "string" || typeof m.ts !== "number" || !Number.isFinite(m.ts)) {
    throw new Error("bad text message");
  }
  return { t: m.t, ts: m.ts };
}

export const presenceAad = (rid: string): string => `${rid}:presence`;

export function encryptPresence(key: CryptoKey, rid: string, name: string): Promise<string> {
  return seal(key, presenceAad(rid), enc.encode(JSON.stringify({ n: sanitizeName(name) })));
}

export async function decryptPresence(key: CryptoKey, rid: string, data: string): Promise<string> {
  const m = JSON.parse(dec.decode(await open(key, presenceAad(rid), data))) as { n?: unknown };
  if (typeof m.n !== "string") throw new Error("bad presence");
  return sanitizeName(m.n);
}

// Raw bytes: iv(12) || ciphertext, for file bodies. aad binds the purpose.
export async function encryptBytes(
  key: CryptoKey,
  aad: string,
  plain: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, plain),
  );
  return concat(iv, ct);
}

export async function decryptBytes(
  key: CryptoKey,
  aad: string,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  if (data.length < 12 + 16) throw new Error("ciphertext too short");
  const iv = data.slice(0, 12);
  const ct = data.slice(12);
  return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, ct));
}

export interface FileMeta {
  fid: string; // random per upload; binds the body to this metadata
  name: string;
  type: string;
  size: number;
  v?: number; // 2 = chunked format
  chunk?: number; // plaintext chunk size
}

export function isChunked(meta: FileMeta): boolean {
  return meta.v === 2 && meta.chunk === CHUNK_SIZE;
}

export const fileAad = (rid: string, fid: string): string => `${rid}:file:${fid}`;

export function newFid(): string {
  return b64uEncode(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}
export const metaAad = (rid: string): string => `${rid}:meta`;

export function encryptMeta(key: CryptoKey, rid: string, meta: FileMeta): Promise<string> {
  return seal(key, metaAad(rid), enc.encode(JSON.stringify(meta)));
}

export async function decryptMeta(key: CryptoKey, rid: string, data: string): Promise<FileMeta> {
  const m = JSON.parse(dec.decode(await open(key, metaAad(rid), data))) as Partial<FileMeta>;
  if (typeof m.fid !== "string" || typeof m.name !== "string" || typeof m.type !== "string" || typeof m.size !== "number") {
    throw new Error("bad file metadata");
  }
  const out: FileMeta = { fid: m.fid, name: m.name, type: m.type, size: m.size };
  if (typeof m.v === "number") out.v = m.v;
  if (typeof m.chunk === "number") out.chunk = m.chunk;
  return out;
}

export interface Request {
  priv: CryptoKey;
  pub: string; // raw P-256 public key, base64url
}

export async function makeRequest(): Promise<Request> {
  const pair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const pub = b64uEncode(new Uint8Array(await subtle.exportKey("raw", pair.publicKey)));
  return { priv: pair.privateKey, pub };
}

async function wrapKey(priv: CryptoKey, peerPub: string, rid: string): Promise<CryptoKey> {
  const peer = await subtle.importKey("raw", b64uDecode(peerPub), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await subtle.deriveBits({ name: "ECDH", public: peer }, priv, 256);
  const base = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode(rid), info: enc.encode("ferry key grant") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

// 4 digits from the first 2 bytes of SHA-256(sorted(pubA, pubB) concatenated)
export async function confirmCode(pubA: string, pubB: string): Promise<string> {
  const [x, y] = [b64uDecode(pubA), b64uDecode(pubB)].sort(compareBytes);
  const hash = new Uint8Array(await subtle.digest("SHA-256", concat(x, y)));
  const n = (hash[0] << 8) | hash[1];
  return String(n % 10000).padStart(4, "0");
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

// The requester commits to its key before it sees any offer.
export async function commitment(pub: string): Promise<string> {
  return b64uEncode(new Uint8Array(await subtle.digest("SHA-256", b64uDecode(pub))));
}

export async function checkCommitment(pub: string, commit: string): Promise<boolean> {
  try {
    const a = b64uDecode(await commitment(pub));
    const b = b64uDecode(commit);
    return a.length === b.length && a.every((v, i) => v === b[i]);
  } catch {
    return false;
  }
}

export interface Grant {
  data: string; // the wrapped room key, sent as key-grant data
  code: string;
}

// `mine` is the approver's one-time pair, sent as the key-offer.
export async function makeGrant(
  roomKey: CryptoKey,
  rid: string,
  requesterPub: string,
  mine: Request,
  home?: string, // set on a discovery connection: the room the key belongs to
): Promise<Grant> {
  const wrap = await wrapKey(mine.priv, requesterPub, rid);
  const raw = new Uint8Array(await subtle.exportKey("raw", roomKey));
  const payload = buildGrantPayload(raw, b64uEncode(raw), home);
  return {
    data: await seal(wrap, rid, new Uint8Array(payload)),
    code: await confirmCode(mine.pub, requesterPub),
  };
}

export interface Opened {
  key: CryptoKey;
  code: string;
  home?: string; // the room the key belongs to, when the grant named one
}

export async function openGrant(req: Request, rid: string, offerPub: string, data: string): Promise<Opened> {
  const wrap = await wrapKey(req.priv, offerPub, rid);
  const bytes = await open(wrap, rid, data);
  const p = parseGrantPayload(bytes, b64uDecode);
  const key = await subtle.importKey("raw", new Uint8Array(p.raw), { name: "AES-GCM" }, true, ["encrypt", "decrypt"]);
  return { key, code: await confirmCode(offerPub, req.pub), home: p.home };
}
