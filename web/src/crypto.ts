// Pure WebCrypto helpers. Nothing here touches the DOM or the network.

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

export function encrypt(key: CryptoKey, rid: string, text: string): Promise<string> {
  return seal(key, rid, enc.encode(text));
}

export async function decrypt(key: CryptoKey, rid: string, data: string): Promise<string> {
  return dec.decode(await open(key, rid, data));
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
  name: string;
  type: string;
  size: number;
}

export const fileAad = (rid: string): string => `${rid}:file`;
export const metaAad = (rid: string): string => `${rid}:meta`;

export function encryptMeta(key: CryptoKey, rid: string, meta: FileMeta): Promise<string> {
  return seal(key, metaAad(rid), enc.encode(JSON.stringify(meta)));
}

export async function decryptMeta(key: CryptoKey, rid: string, data: string): Promise<FileMeta> {
  const m = JSON.parse(dec.decode(await open(key, metaAad(rid), data))) as Partial<FileMeta>;
  if (typeof m.name !== "string" || typeof m.type !== "string" || typeof m.size !== "number") {
    throw new Error("bad file metadata");
  }
  return { name: m.name, type: m.type, size: m.size };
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
    { name: "HKDF", hash: "SHA-256", salt: enc.encode(rid), info: enc.encode("wifi-clip key grant") },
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

export interface Grant {
  data: string; // JSON {"pub","box"} to send as key-grant data
  code: string;
}

// `mine` is the approver's one-time pair, made when the request arrived so the
// approver can show the confirm code before approving.
export async function makeGrant(
  roomKey: CryptoKey,
  rid: string,
  requesterPub: string,
  mine: Request,
): Promise<Grant> {
  const wrap = await wrapKey(mine.priv, requesterPub, rid);
  const raw = new Uint8Array(await subtle.exportKey("raw", roomKey));
  const box = await seal(wrap, rid, raw);
  return {
    data: JSON.stringify({ pub: mine.pub, box }),
    code: await confirmCode(mine.pub, requesterPub),
  };
}

export interface Opened {
  key: CryptoKey;
  code: string;
}

export async function openGrant(req: Request, rid: string, data: string): Promise<Opened> {
  const g = JSON.parse(data) as { pub?: unknown; box?: unknown };
  if (typeof g.pub !== "string" || typeof g.box !== "string") throw new Error("bad grant");
  const wrap = await wrapKey(req.priv, g.pub, rid);
  const raw = await open(wrap, rid, g.box);
  if (raw.length !== 32) throw new Error("bad room key");
  const key = await subtle.importKey("raw", raw, { name: "AES-GCM" }, true, ["encrypt", "decrypt"]);
  return { key, code: await confirmCode(g.pub, req.pub) };
}
