// Saving a download to disk, best way first: a file picker (Chrome and Edge
// on desktop), a service worker stream, then an in-memory Blob for small files.

import { DownloadCancelled, chunkStream, contentDisposition, safeFileName, type DownloadProgress } from "./downloader.js";
import type { FileMeta } from "./crypto.js";
import { UserError } from "./races.js";
import { raceStart } from "./resume.js";

export const BLOB_LIMIT = 1024 ** 3;
export const WORKER_START_MS = 10_000;
const PING_MS = 10_000;

export const TOO_LARGE = "This file is too large for this browser. Open Ferry on a computer to download it.";

export interface SaveOpts {
  key: CryptoKey;
  rid: string;
  entryId: string;
  meta: FileMeta;
  signal: AbortSignal;
  onProgress: (p: DownloadProgress) => void;
  // replaces the server download; used for local transfers
  source?: (signal: AbortSignal) => ReadableStream<Uint8Array<ArrayBuffer>>;
}

export type SaveResult = "saved" | "cancelled";

interface SaveHandle {
  createWritable(): Promise<WritableStream<Uint8Array>>;
}
type Picker = (o: { suggestedName: string }) => Promise<SaveHandle>;

function picker(): Picker | null {
  const f = (window as unknown as { showSaveFilePicker?: Picker }).showSaveFilePicker;
  return typeof f === "function" ? f.bind(window) : null;
}

const streamOpts = (o: SaveOpts, signal: AbortSignal) => ({
  key: o.key,
  rid: o.rid,
  entryId: o.entryId,
  meta: o.meta,
  fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
  signal,
  onProgress: o.onProgress,
});

const makeStream = (o: SaveOpts, signal: AbortSignal) => (o.source ? o.source(signal) : chunkStream(streamOpts(o, signal)));

// The caller must invoke this straight from the click handler: the picker
// needs the user gesture, so nothing may be awaited before it.
export function saveDownload(o: SaveOpts): Promise<SaveResult> {
  const pick = picker();
  if (pick) return withCancel(saveWithPicker(o, pick));
  const sw = "serviceWorker" in navigator ? navigator.serviceWorker.controller : null;
  if (sw) return withCancel(viaWorkerOrBlob(o, sw));
  return withCancel(saveAsBlob(o));
}

async function withCancel(p: Promise<SaveResult>): Promise<SaveResult> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof DownloadCancelled) return "cancelled";
    throw err;
  }
}

async function saveWithPicker(o: SaveOpts, pick: Picker): Promise<SaveResult> {
  let handle: SaveHandle;
  try {
    handle = await pick({ suggestedName: safeFileName(o.meta.name) });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") return "cancelled";
    throw err;
  }
  const writable = await handle.createWritable();
  await makeStream(o, o.signal).pipeTo(writable, { signal: o.signal });
  return "saved";
}

async function viaWorkerOrBlob(o: SaveOpts, sw: ServiceWorker): Promise<SaveResult> {
  const r = await saveViaWorker(o, sw);
  if (r !== "unavailable") return r;
  return saveAsBlob(o);
}

function token(): string {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function saveViaWorker(o: SaveOpts, sw: ServiceWorker): Promise<SaveResult | "unavailable"> {
  const id = token();
  const ch = new MessageChannel();
  const port = ch.port1;
  const inner = new AbortController();
  const relay = () => inner.abort();
  o.signal.addEventListener("abort", relay);
  const reader = makeStream(o, inner.signal).getReader();

  let iframe: HTMLIFrameElement | null = null;
  let ping: number | undefined;
  let startedOk!: () => void;
  const started = new Promise<void>((r) => (startedOk = r));
  let settle!: (r: SaveResult) => void;
  let fail!: (e: unknown) => void;
  const done = new Promise<SaveResult>((res, rej) => {
    settle = res;
    fail = rej;
  });

  const cleanup = () => {
    window.clearInterval(ping);
    o.signal.removeEventListener("abort", relay);
    port.onmessage = null;
    port.close();
    const f = iframe;
    // keep the frame a moment so the browser finishes taking the response
    if (f) window.setTimeout(() => f.remove(), 2000);
  };
  const post = (msg: unknown, transfer: Transferable[] = []) => {
    try {
      port.postMessage(msg, transfer);
    } catch {
      // port already closed
    }
  };

  inner.signal.addEventListener("abort", () => {
    post({ type: "error", message: "download cancelled" });
    void reader.cancel().catch(() => undefined);
    settle("cancelled");
  });

  let expired = false;
  port.onmessage = async (ev: MessageEvent) => {
    const msg = ev.data as { type?: string };
    if (msg.type === "ready") {
      iframe = document.createElement("iframe");
      iframe.hidden = true;
      iframe.setAttribute("aria-hidden", "true");
      iframe.src = `/dl/${id}`;
      document.body.append(iframe);
    } else if (msg.type === "started") {
      ping = window.setInterval(() => post({ type: "ping" }), PING_MS);
      startedOk();
    } else if (msg.type === "expired") {
      expired = true;
      startedOk();
    } else if (msg.type === "cancel") {
      inner.abort();
    } else if (msg.type === "pull") {
      try {
        const r = await reader.read();
        if (r.done) {
          post({ type: "end" });
          settle("saved");
          return;
        }
        const v = r.value;
        const buf = v.byteOffset === 0 && v.byteLength === v.buffer.byteLength ? v.buffer : v.slice().buffer;
        post({ type: "chunk", data: buf }, [buf]);
      } catch (err) {
        post({ type: "error", message: err instanceof Error ? err.message : "download failed" });
        fail(err);
      }
    }
  };

  sw.postMessage(
    { type: "download", id, name: o.meta.name, size: o.meta.size, disposition: contentDisposition(o.meta.name), port: ch.port2 },
    [ch.port2],
  );

  const first = await raceStart(started, done, WORKER_START_MS);
  if (first === "done") {
    // cancelled or failed before the worker answered
    try {
      return await done;
    } finally {
      cleanup();
    }
  }
  if (first === "timeout" || expired) {
    // nothing was read yet, so another way can start from scratch
    post({ type: "error", message: "worker did not start" });
    o.signal.removeEventListener("abort", relay);
    void reader.cancel().catch(() => undefined);
    cleanup();
    return "unavailable";
  }
  try {
    return await done;
  } finally {
    cleanup();
  }
}

async function saveAsBlob(o: SaveOpts): Promise<SaveResult> {
  if (o.meta.size > BLOB_LIMIT) throw new UserError(TOO_LARGE);
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const reader = makeStream(o, o.signal).getReader();
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    parts.push(r.value);
  }
  const url = URL.createObjectURL(new Blob(parts, { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = safeFileName(o.meta.name);
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return "saved";
}
