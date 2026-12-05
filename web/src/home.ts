// Home room and grant payload. Pure helpers: no DOM, no network.

export const HOME_KEY = "ferry:home";
export const KEY_PREFIX = "ferry:key:";
export const HISTORY_KEY = "ferry:history"; // old global key, only removed
export const HISTORY_PREFIX = "ferry:history:";
export const historyKey = (rid: string): string => `${HISTORY_PREFIX}${rid}`;
export const RID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface Home {
  rid: string;
  key: string; // raw room key, base64url
}

// the part of Storage these helpers use, so tests can pass a fake
export interface Store {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
  readonly length: number;
  key(i: number): string | null;
}

export function parseHome(raw: string | null): Home | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as { rid?: unknown; key?: unknown };
    if (typeof o.rid !== "string" || typeof o.key !== "string") return null;
    if (!RID_PATTERN.test(o.rid) || !KEY_PATTERN.test(o.key)) return null;
    return { rid: o.rid, key: o.key };
  } catch {
    return null;
  }
}

export function loadHome(s: Store): Home | null {
  try {
    return parseHome(s.getItem(HOME_KEY));
  } catch {
    return null;
  }
}

// false when storage refused; the caller then keeps the home for this visit only
export function saveHome(s: Store, h: Home): boolean {
  try {
    s.setItem(HOME_KEY, JSON.stringify({ rid: h.rid, key: h.key }));
    return true;
  } catch {
    return false;
  }
}

// removes the home, every stored room key and the clip history
export function forgetAll(s: Store): void {
  try {
    const doomed: string[] = [HOME_KEY, HISTORY_KEY];
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (k && (k.startsWith(KEY_PREFIX) || k.startsWith(HISTORY_PREFIX))) doomed.push(k);
    }
    for (const k of doomed) s.removeItem(k);
  } catch {
    // storage blocked: nothing was saved
  }
}

// ---- grant payload ----
// Old grants hold the 32 raw key bytes. New ones hold JSON {"k": key, "r": home rid}.

export interface GrantPayload {
  raw: Uint8Array; // 32 bytes
  home?: string; // rid the key belongs to, when it differs from the room of the grant
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

export function buildGrantPayload(raw: Uint8Array, b64Key: string, home?: string): Uint8Array {
  if (home === undefined) return raw;
  return enc.encode(JSON.stringify({ k: b64Key, r: home }));
}

export function parseGrantPayload(bytes: Uint8Array, decodeKey: (s: string) => Uint8Array): GrantPayload {
  if (bytes.length === 32) return { raw: bytes };
  const o = JSON.parse(dec.decode(bytes)) as { k?: unknown; r?: unknown };
  if (typeof o.k !== "string" || typeof o.r !== "string" || !RID_PATTERN.test(o.r)) throw new Error("bad grant");
  const raw = decodeKey(o.k);
  if (raw.length !== 32) throw new Error("bad room key");
  return { raw, home: o.r };
}

// What a grant may do. A grant that names another room may move the device
// only when the request was made from the network room (not linked, no home).
export type GrantVerdict = "accept" | "move" | "reject";

export function acceptGrant(i: { fromNetwork: boolean; rid: string; grantHome?: string }): GrantVerdict {
  if (i.grantHome === undefined || i.grantHome === i.rid) return "accept";
  return i.fromNetwork ? "move" : "reject";
}

// ---- what to open on page load ----

export interface LoadInput {
  home: Home | null;
  hash: { rid: string; k: string } | null; // #room=<rid>&k=<key>
  code: string | null; // a pairing code from the address
}

export type LoadPlan =
  | { kind: "link"; rid: string; k: string; confirm: boolean } // confirm: it replaces the home
  | { kind: "code"; code: string }
  | { kind: "home"; rid: string; key: string }
  | { kind: "none" };

// An explicit link beats a code, and a code beats the home.
export function openOnLoad(i: LoadInput): LoadPlan {
  if (i.hash) {
    const sameAsHome = i.home !== null && i.home.rid === i.hash.rid;
    return { kind: "link", rid: i.hash.rid, k: i.hash.k, confirm: i.home !== null && !sameAsHome };
  }
  if (i.code) return { kind: "code", code: i.code };
  if (i.home) return { kind: "home", rid: i.home.rid, key: i.home.key };
  return { kind: "none" };
}
