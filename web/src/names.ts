// Device names. Pure helpers: no DOM, no network.

export const MAX_NAME = 32;
export const NAME_KEY = "ferry:name";

// control characters, plus the bidi and zero-width marks that can disguise text
const STRIP = /[\p{Cc}\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;

// Returns "" when nothing usable is left.
export function sanitizeName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const clean = raw.replace(STRIP, "").trim();
  return Array.from(clean).slice(0, MAX_NAME).join("").trim();
}

export function defaultName(ua: string, touchPoints = 0): string {
  if (/iPhone|iPod/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "Android phone" : "Android tablet";
  if (/Windows/.test(ua)) return "Windows PC";
  if (/Macintosh|Mac OS X/.test(ua)) return touchPoints > 1 ? "iPad" : "Mac";
  if (/Linux|X11/.test(ua) && !/CrOS/.test(ua)) return "Linux PC";
  return "This device";
}

// The key-request data: the commitment plus a label the server can read.
export function buildKeyRequest(commit: string, label: string): string {
  return JSON.stringify({ c: commit, n: sanitizeName(label) });
}

export interface ParsedRequest {
  commit: string;
  label: string; // "" when missing or unusable
}

export function parseKeyRequest(data: string): ParsedRequest | null {
  let o: unknown;
  try {
    o = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof o !== "object" || o === null) return null;
  const r = o as { c?: unknown; n?: unknown };
  if (typeof r.c !== "string") return null;
  return { commit: r.c, label: sanitizeName(r.n) };
}

// toHome: the request came in on the discovery connection, so approving hands out the home key
export function approveTitle(label: string, toHome = false): string {
  const l = sanitizeName(label);
  const tail = toHome ? "wants to join your devices" : "wants to join";
  return l ? `${l} ${tail}` : `A device ${tail}`;
}
