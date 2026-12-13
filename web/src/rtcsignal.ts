// Sealed signal helpers for the same-LAN peer connections.

import { FID_RE } from "./p2pframe.js";
import { b64uDecode, b64uEncode, decryptBytes, encryptBytes } from "./crypto.js";

export type Signal =
  | { k: "offer" | "answer"; sdp: string }
  | { k: "ice"; c: RTCIceCandidateInit }
  | { k: "want" } // the non-offerer asks the offerer to start
  | { k: "upload"; fid: string }; // the receiver asks the sender to upload fid to the server

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

export const signalAad = (rid: string, from: string, to: string): string => `${rid}:rtc:${from}:${to}`;

// the lower id makes the offer, so simultaneous starts do not collide
export function isOfferer(self: string, peer: string): boolean {
  return self < peer;
}

export async function sealSignal(key: CryptoKey, rid: string, from: string, to: string, sig: Signal): Promise<string> {
  const plain = enc.encode(JSON.stringify(sig));
  return b64uEncode(await encryptBytes(key, signalAad(rid, from, to), plain));
}

// returns null for anything that does not open or does not have the right shape
export async function openSignal(key: CryptoKey, rid: string, from: string, to: string, data: string): Promise<Signal | null> {
  try {
    const plain = await decryptBytes(key, signalAad(rid, from, to), b64uDecode(data));
    const m = JSON.parse(dec.decode(plain)) as Record<string, unknown> | null;
    if (m === null || typeof m !== "object") return null;
    if ((m.k === "offer" || m.k === "answer") && typeof m.sdp === "string") {
      return { k: m.k, sdp: m.sdp };
    }
    if (m.k === "want") return { k: "want" };
    if (m.k === "upload" && typeof m.fid === "string" && FID_RE.test(m.fid)) return { k: "upload", fid: m.fid };
    if (m.k === "ice" && m.c !== null && typeof m.c === "object") {
      return { k: "ice", c: m.c as RTCIceCandidateInit };
    }
    return null;
  } catch {
    return null;
  }
}
