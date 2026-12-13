// Pure decisions for local (same Wi-Fi) transfers: settings, the sending
// route, sealed announcements, the fallback rule and the download source.

import { MAX_FILE_BYTES } from "./chunks.js";
import { b64uDecode, b64uEncode, decryptBytes, encryptBytes } from "./crypto.js";
import { DownloadCancelled } from "./downloader.js";
import { FID_RE } from "./p2pframe.js";
import type { ChannelLike } from "./p2pframe.js";
import { UserError } from "./races.js";
import { LocalUnreachable } from "./unreachable.js";

export { LocalUnreachable };

export const LOCAL_KEY = "ferry:local";
export const ENC_KEY = "ferry:local-enc";
export const MAX_HELD = 50;
export const MAX_REMOTE = 200;
export const MAX_ANNOUNCE = 4096; // the hub refuses more in a local-file

// both settings default to on; only a stored "0" turns one off
function readFlag(store: Pick<Storage, "getItem">, key: string): boolean {
  try {
    return store.getItem(key) !== "0";
  } catch {
    return true;
  }
}

function writeFlag(store: Pick<Storage, "setItem">, key: string, on: boolean): void {
  try {
    store.setItem(key, on ? "1" : "0");
  } catch {
    // private mode or full storage: the switch still works for this page
  }
}

export const readLocal = (store: Pick<Storage, "getItem">): boolean => readFlag(store, LOCAL_KEY);
export const writeLocal = (store: Pick<Storage, "setItem">, on: boolean): void => writeFlag(store, LOCAL_KEY, on);
export const readEnc = (store: Pick<Storage, "getItem">): boolean => readFlag(store, ENC_KEY);
export const writeEnc = (store: Pick<Storage, "setItem">, on: boolean): void => writeFlag(store, ENC_KEY, on);

/** "local" only when the setting is on, the key is ready and another device is
 * in the room. Otherwise the server keeps the file for devices that are away. */
export function route(s: { local: boolean; peers: number; keyReady: boolean }): "local" | "server" {
  return s.local && s.keyReady && s.peers > 1 ? "local" : "server";
}

/** A failed local download falls back to the server only when the device could
 * not be reached or was lost. A disk or quota error, a cancel, a decrypt or
 * corrupt error, or a sender that refused must not. */
export function shouldFallback(err: unknown): boolean {
  return err instanceof LocalUnreachable;
}

export interface Announce {
  fid: string;
  name: string;
  type: string;
  size: number;
  enc: boolean;
  ts: number;
}

const te = new TextEncoder();
const td = new TextDecoder("utf-8", { fatal: true });

// the sender id is in the AAD, so a sealed message replayed under another
// sender (or by a hub that rewrites from) does not open
export const announceAad = (rid: string, from: string): string => `${rid}:local-file:${from}`;
export const goneAad = (rid: string, from: string): string => `${rid}:local-gone:${from}`;

export async function sealAnnounce(key: CryptoKey, rid: string, from: string, a: Announce): Promise<string> {
  const plain = te.encode(JSON.stringify(a));
  if (plain.length > MAX_ANNOUNCE) throw new Error("announcement too large");
  const data = b64uEncode(await encryptBytes(key, announceAad(rid, from), plain));
  if (data.length > MAX_ANNOUNCE) throw new Error("announcement too large");
  return data;
}

/** null for anything that does not open, has the wrong shape, or is too big. */
export async function openAnnounce(key: CryptoKey, rid: string, from: string, data: string): Promise<Announce | null> {
  try {
    if (typeof data !== "string" || data.length > MAX_ANNOUNCE) return null;
    const plain = await decryptBytes(key, announceAad(rid, from), b64uDecode(data));
    const m = JSON.parse(td.decode(plain)) as Record<string, unknown> | null;
    if (m === null || typeof m !== "object") return null;
    if (typeof m.fid !== "string" || !FID_RE.test(m.fid)) return null;
    if (typeof m.name !== "string" || m.name === "" || typeof m.type !== "string") return null;
    if (typeof m.size !== "number" || !Number.isSafeInteger(m.size) || m.size < 0 || m.size > MAX_FILE_BYTES) return null;
    if (typeof m.enc !== "boolean") return null;
    if (typeof m.ts !== "number" || !Number.isFinite(m.ts)) return null;
    return { fid: m.fid, name: m.name, type: m.type, size: m.size, enc: m.enc, ts: m.ts };
  } catch {
    return null;
  }
}

export async function sealGone(key: CryptoKey, rid: string, from: string, fid: string): Promise<string> {
  return b64uEncode(await encryptBytes(key, goneAad(rid, from), te.encode(fid)));
}

export async function openGone(key: CryptoKey, rid: string, from: string, data: string): Promise<string | null> {
  try {
    if (typeof data !== "string" || data.length > 512) return null;
    const fid = td.decode(await decryptBytes(key, goneAad(rid, from), b64uDecode(data)));
    return FID_RE.test(fid) ? fid : null;
  } catch {
    return null;
  }
}

/** Adds to a map with a cap; an existing fid is replaced. False when full. */
export function addCapped<V>(map: Map<string, V>, fid: string, v: V, max: number): boolean {
  if (!map.has(fid) && map.size >= max) return false;
  map.set(fid, v);
  return true;
}

/** Applies an announcement to the remote list. An entry that exists is changed
 * in place: a running download holds the same object and must keep it. */
export function mergeRemote<V extends { from: string; a: Announce }>(
  map: Map<string, V>,
  from: string,
  a: Announce,
  held: boolean,
  max: number,
  make: () => V,
): "added" | "updated" | "ignored" {
  const prev = map.get(a.fid);
  // a fid belongs to the device that announced it first
  if ((prev && prev.from !== from) || held) return "ignored";
  if (prev) {
    prev.a = a;
    return "updated";
  }
  return addCapped(map, a.fid, make(), max) ? "added" : "ignored";
}

/** Removes every entry whose sender is `from`; returns the removed fids. */
export function dropSender<V extends { from: string }>(map: Map<string, V>, from: string): string[] {
  const out: string[] = [];
  for (const [fid, v] of [...map]) {
    if (v.from !== from) continue;
    map.delete(fid);
    out.push(fid);
  }
  return out;
}

/** The stream saveDownload reads for a local file. start() waits for the
 * channel; pull() reads one chunk at a time, so nothing is read ahead. */
export function localSource(
  open: () => Promise<ChannelLike>,
  make: (ch: ChannelLike) => ReadableStream<Uint8Array<ArrayBuffer>>,
  signal: AbortSignal,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  let reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | null = null;
  return new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      async start() {
        let onAbort = () => {};
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => reject(new DownloadCancelled());
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
          const ch = await Promise.race([open(), aborted]);
          reader = make(ch).getReader();
        } catch (err) {
          throw signal.aborted ? new DownloadCancelled() : err;
        } finally {
          signal.removeEventListener("abort", onAbort);
          aborted.catch(() => undefined);
        }
      },
      async pull(c) {
        const r = await reader!.read();
        if (r.done) c.close();
        else c.enqueue(r.value);
      },
      async cancel(reason) {
        await reader?.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

export const ANNOUNCE_PER_SEC = 10;
export const UPLOAD_WINDOW_MS = 2 * 60 * 1000;

export interface Clock {
  now(): number;
  later(fn: () => void, ms: number): unknown;
  cancel(h: unknown): void;
}

/** Runs queued jobs at most `perSec` a second. A job pushed again under the
 * same key replaces the waiting one and keeps its place in line. */
export class Paced {
  private q = new Map<string, () => void>();
  private last = -Infinity;
  private h: unknown = null;

  constructor(
    private clock: Clock,
    private perSec = ANNOUNCE_PER_SEC,
  ) {}

  push(key: string, job: () => void): void {
    this.q.set(key, job);
    if (this.h === null) this.step();
  }

  clear(): void {
    this.q.clear();
    if (this.h !== null) this.clock.cancel(this.h);
    this.h = null;
  }

  private step(): void {
    this.h = null;
    if (this.q.size === 0) return;
    const gap = 1000 / this.perSec;
    const wait = this.last + gap - this.clock.now();
    if (wait > 0) {
      this.h = this.clock.later(() => this.step(), wait);
      return;
    }
    const [key, job] = this.q.entries().next().value as [string, () => void];
    this.q.delete(key);
    this.last = this.clock.now();
    job();
    if (this.q.size > 0) this.h = this.clock.later(() => this.step(), gap);
  }
}

/** When to honor "upload" from a peer: only after that peer really tried.
 * It tried when it asked for the file over a data channel, or when its
 * connection attempt to us failed, within the window. */
export class UploadGate {
  private gets = new Map<string, number>(); // `${peer} ${fid}` -> time
  private fails = new Map<string, number>(); // peer -> time

  constructor(private ttl = UPLOAD_WINDOW_MS) {}

  noteGet(peer: string, fid: string, now: number): void {
    this.gets.set(`${peer} ${fid}`, now);
    this.sweep(now);
  }

  noteFailed(peer: string, now: number): void {
    this.fails.set(peer, now);
    this.sweep(now);
  }

  allow(peer: string, fid: string, now: number): boolean {
    const g = this.gets.get(`${peer} ${fid}`);
    const f = this.fails.get(peer);
    return (g !== undefined && now - g <= this.ttl) || (f !== undefined && now - f <= this.ttl);
  }

  clear(): void {
    this.gets.clear();
    this.fails.clear();
  }

  private sweep(now: number): void {
    for (const m of [this.gets, this.fails]) {
      for (const [k, t] of m) if (now - t > this.ttl) m.delete(k);
    }
  }
}
