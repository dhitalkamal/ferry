// Sender side of a transfer over a data channel, plus the public entry points.
// The receiver pulls: it sends get, we answer start, frames, end.

import { MAX_FILE_BYTES, chunkCount, plainRange, sealChunk } from "./chunks.js";
import type { FileMeta } from "./crypto.js";
import { MAX_PAYLOAD, WINDOW, encodeFrame, messageData, parseControl } from "./p2pframe.js";
import type { ChannelLike, Control } from "./p2pframe.js";

export { pull } from "./p2ppull.js";
export type { PullOpts, PullProgress } from "./p2ppull.js";

export const HIGH_WATER = 4 * 1024 * 1024;
export const LOW_WATER = 1024 * 1024;

export interface ShareEntry {
  file: Blob;
  meta: FileMeta;
  encrypt: boolean;
}

export interface ServeOpts {
  key: CryptoKey;
  rid: string;
  onGet?: (fid: string) => void; // a peer asked for this file
  frameSize?: number; // test seam; never above MAX_PAYLOAD
}

interface Transfer {
  cancelled: boolean;
  acked: number; // highest chunk the receiver has taken, -1 for none
  wake: (() => void) | null;
  done: Promise<void>;
}

// Answers get and cancel for many fids on one channel. The returned function
// stops everything and detaches.
export function serve(ch: ChannelLike, lookup: (fid: string) => ShareEntry | undefined, o: ServeOpts): () => void {
  const frameSize = Math.min(o.frameSize ?? MAX_PAYLOAD, MAX_PAYLOAD);
  const active = new Map<string, Transfer>();
  let closed = false;
  ch.bufferedAmountLowThreshold = LOW_WATER;

  const open = () => !closed && ch.readyState === "open";
  const sendCtl = (c: Control) => {
    if (open()) ch.send(JSON.stringify(c));
  };
  const cancelTransfer = (t: Transfer) => {
    t.cancelled = true;
    t.wake?.();
  };

  // wait until the channel has drained below the high mark
  const drain = async (t: Transfer) => {
    while (!t.cancelled && open() && ch.bufferedAmount > HIGH_WATER) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          ch.removeEventListener("bufferedamountlow", finish);
          t.wake = null;
          resolve();
        };
        ch.addEventListener("bufferedamountlow", finish);
        t.wake = finish;
      });
    }
  };

  // keep at most WINDOW chunks un-acked so a slow receiver cannot be flooded
  const waitAck = async (t: Transfer, i: number) => {
    while (!t.cancelled && open() && i - WINDOW > t.acked) {
      await new Promise<void>((resolve) => {
        t.wake = () => {
          t.wake = null;
          resolve();
        };
      });
    }
  };

  const run = async (fid: string, entry: ShareEntry, t: Transfer, n?: string) => {
    const size = entry.file.size;
    if (size > MAX_FILE_BYTES) return sendCtl({ t: "err", fid, msg: "file is larger than 10 GiB" });
    const count = size === 0 ? 0 : chunkCount(size);
    sendCtl({ t: "start", fid, size, enc: entry.encrypt, n });
    for (let i = 0; i < count; i++) {
      await waitAck(t, i);
      if (t.cancelled || !open()) return;
      const { start, end } = plainRange(size, i);
      let data = new Uint8Array(await entry.file.slice(start, end).arrayBuffer());
      if (entry.encrypt) data = await sealChunk(o.key, o.rid, fid, i, chunkCount(size), data);
      for (let at = 0, idx = 0; at < data.length; idx++) {
        const next = Math.min(data.length, at + frameSize);
        await drain(t);
        if (t.cancelled || !open()) return;
        ch.send(encodeFrame({ fid, chunk: i, index: idx, last: next === data.length, payload: data.subarray(at, next) }));
        at = next;
      }
      if (t.cancelled) return;
    }
    if (!t.cancelled) sendCtl({ t: "end", fid });
  };

  const start = (fid: string, prev: Transfer | undefined, n?: string) => {
    const t: Transfer = { cancelled: false, acked: -1, wake: null, done: Promise.resolve() };
    active.set(fid, t);
    t.done = (async () => {
      await prev?.done; // a cancelled run may still be winding down
      if (t.cancelled || !open()) return;
      const entry = lookup(fid);
      if (!entry) return sendCtl({ t: "err", fid, msg: "this file is not shared any more" });
      try {
        await run(fid, entry, t, n);
      } catch {
        if (!t.cancelled) sendCtl({ t: "err", fid, msg: "could not read the file" });
      }
    })().finally(() => {
      if (active.get(fid) === t) active.delete(fid);
    });
  };

  const onMessage = (ev: Event) => {
    const c = parseControl(messageData(ev));
    if (!c) return;
    const cur = active.get(c.fid);
    if (c.t === "cancel") {
      if (cur) cancelTransfer(cur);
    } else if (c.t === "ack") {
      if (cur && c.chunk > cur.acked) {
        cur.acked = c.chunk;
        cur.wake?.();
      }
    } else if (c.t === "get") {
      // a get for a running transfer is a retry: the old one stops first
      if (cur) cancelTransfer(cur);
      o.onGet?.(c.fid);
      start(c.fid, cur, c.n);
    }
  };
  const onClose = () => stop();

  const stop = () => {
    closed = true;
    ch.removeEventListener("message", onMessage);
    ch.removeEventListener("close", onClose);
    for (const t of active.values()) cancelTransfer(t);
  };
  ch.addEventListener("message", onMessage);
  ch.addEventListener("close", onClose);
  return stop;
}
