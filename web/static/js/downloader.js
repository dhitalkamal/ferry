// Chunked download engine. No DOM: fetch is injected so node tests can fake it.
// Each sealed chunk is fetched with a Range request, opened, and enqueued.
import { chunkCount, openChunk, sealedRange } from "./chunks.js";
import { UserError } from "./races.js";
import { BACKOFF_MS } from "./uploader.js";
export class DownloadCancelled extends Error {
    constructor() {
        super("download cancelled");
    }
}
export const PREFETCH = 2;
const SPEED_WINDOW_MS = 5000;
const MSG_GONE = "the file has expired or was deleted";
export const MSG_CORRUPT = "file is corrupt or incomplete";
export const MSG_DECRYPT = "could not decrypt: the file was changed or the key is wrong";
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function chunkStream(o) {
    const { key, rid, meta } = o;
    const sleep = o.sleep ?? defaultSleep;
    const now = o.now ?? Date.now;
    const open = o.open ?? openChunk;
    const count = chunkCount(meta.size);
    const url = `/api/rooms/${rid}/files/${o.entryId}`;
    const inner = new AbortController();
    const onAbort = () => inner.abort();
    o.signal?.addEventListener("abort", onAbort);
    let nextStart = 0; // next chunk index to start fetching
    let nextOut = 0; // next chunk index to enqueue
    let received = 0;
    const pending = [];
    const samples = [];
    const fetchOne = async (i) => {
        const { start, end } = sealedRange(meta.size, i);
        for (let attempt = 0;; attempt++) {
            if (inner.signal.aborted)
                throw new DownloadCancelled();
            let resp = null;
            let body = null;
            try {
                resp = await o.fetch(url, {
                    headers: { Range: `bytes=${start}-${end - 1}` },
                    cache: "no-store",
                    signal: inner.signal,
                });
                if (resp.status === 206 || (resp.status === 200 && count === 1)) {
                    body = new Uint8Array(await resp.arrayBuffer());
                }
            }
            catch {
                if (inner.signal.aborted)
                    throw new DownloadCancelled();
                resp = null;
                body = null;
            }
            if (resp && body) {
                if (body.length !== end - start)
                    throw new UserError(MSG_CORRUPT);
                try {
                    return await open(key, rid, meta.fid, i, count, body);
                }
                catch {
                    throw new UserError(MSG_DECRYPT);
                }
            }
            if (resp) {
                if (resp.status === 404)
                    throw new UserError(MSG_GONE);
                if (resp.status === 416)
                    throw new UserError(MSG_CORRUPT);
                if (resp.status < 500 && resp.status !== 429) {
                    throw new UserError(`could not download (server said ${resp.status})`);
                }
            }
            if (attempt >= BACKOFF_MS.length) {
                throw new UserError(resp ? `could not download (server said ${resp.status})` : "could not download: network error");
            }
            await sleep(BACKOFF_MS[attempt]);
        }
    };
    const topUp = () => {
        while (nextStart < count && pending.length < PREFETCH) {
            const p = fetchOne(nextStart++);
            p.catch(() => undefined); // surfaced when pull awaits it
            pending.push(p);
        }
    };
    const report = () => {
        const t = now();
        samples.push({ t, n: received });
        while (samples.length > 1 && t - samples[0].t > SPEED_WINDOW_MS)
            samples.shift();
        const first = samples[0];
        const dt = t - first.t;
        const bps = dt > 0 ? ((received - first.n) * 1000) / dt : 0;
        o.onProgress?.({
            received,
            total: meta.size,
            bytesPerSec: bps,
            etaSec: bps > 0 ? Math.ceil((meta.size - received) / bps) : 0,
        });
    };
    let finished = false;
    const stop = () => {
        finished = true; // our own abort must not replace the real error
        inner.abort();
        o.signal?.removeEventListener("abort", onAbort);
    };
    return new ReadableStream({
        start(ctrl) {
            inner.signal.addEventListener("abort", () => {
                if (finished)
                    return;
                try {
                    ctrl.error(new DownloadCancelled());
                }
                catch {
                    // already closed
                }
            });
            if (o.signal?.aborted)
                inner.abort();
            report();
        },
        async pull(ctrl) {
            try {
                topUp();
                const head = pending.shift();
                if (!head) {
                    if (received !== meta.size)
                        throw new UserError(MSG_CORRUPT);
                    stop();
                    ctrl.close();
                    return;
                }
                const plain = await head;
                topUp();
                received += plain.length;
                nextOut++;
                ctrl.enqueue(plain);
                report();
                if (nextOut === count) {
                    if (received !== meta.size)
                        throw new UserError(MSG_CORRUPT);
                    stop();
                    ctrl.close();
                }
            }
            catch (err) {
                stop();
                throw err;
            }
        },
        cancel() {
            stop();
        },
    }, { highWaterMark: 0 });
}
// header value for a download the worker serves: an ASCII fallback plus the
// RFC 5987 UTF-8 name. Control characters and path separators never get through.
export function safeFileName(name) {
    // eslint-disable-next-line no-control-regex
    const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[\\/]/g, "_").trim();
    return cleaned === "" || cleaned === "." || cleaned === ".." ? "download" : cleaned;
}
export function contentDisposition(name) {
    const n = safeFileName(name);
    const ascii = n.replace(/[^\x20-\x7e]|["%;\\]/g, "_");
    const utf8 = encodeURIComponent(n).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}
