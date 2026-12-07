// Chunked, resumable upload engine. No DOM: fetch is injected so node tests can fake it.
import { CHUNK_SIZE, SEALED_CHUNK, chunkCount, plainRange, sealChunk, sealedSize } from "./chunks.js";
import { encryptMeta, newFid } from "./crypto.js";
import { UserError } from "./races.js";
export class UploadCancelled extends Error {
    constructor() {
        super("upload cancelled");
    }
}
export const MAX_INFLIGHT = 3;
export const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 15000];
const SPEED_WINDOW_MS = 5000;
const DONE_ROUNDS = 3;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
function statusMessage(status, name, atCreate) {
    if (status === 413)
        return `${name} is over 10 GB and was not sent`;
    if (status === 507)
        return "the room or the server is full; delete a file first";
    if (status === 429)
        return "too many uploads at once from this network; wait for one to finish";
    if (status === 404)
        return atCreate ? "room is gone" : "the upload was lost on the server; try again";
    return `could not upload ${name} (server said ${status})`;
}
export async function uploadFile(o) {
    const { file, key, rid, name, type } = o;
    const sleep = o.sleep ?? defaultSleep;
    const now = o.now ?? Date.now;
    const base = `/api/rooms/${rid}`;
    const fid = o.fid ?? newFid();
    const count = chunkCount(file.size);
    const total = file.size;
    // stops all requests when the caller aborts or one chunk fails for good
    const inner = new AbortController();
    const onAbort = () => inner.abort();
    if (o.signal?.aborted)
        throw new UploadCancelled();
    o.signal?.addEventListener("abort", onAbort);
    const cancelled = () => o.signal?.aborted === true;
    let sent = 0;
    let retrying = 0;
    let finishing = false;
    const samples = [];
    const report = () => {
        const t = now();
        samples.push({ t, sent });
        while (samples.length > 1 && t - samples[0].t > SPEED_WINDOW_MS)
            samples.shift();
        const first = samples[0];
        const dt = t - first.t;
        const bps = dt > 0 ? ((sent - first.sent) * 1000) / dt : 0;
        const eta = bps > 0 ? Math.ceil((total - sent) / bps) : 0;
        o.onProgress?.({
            sent,
            total,
            bytesPerSec: bps,
            etaSec: eta,
            state: finishing ? "finishing" : retrying > 0 ? "retrying" : "sending",
        });
    };
    // returns the first response that is not a retryable failure
    const call = async (url, init) => {
        for (let attempt = 0;; attempt++) {
            if (inner.signal.aborted)
                throw new UploadCancelled();
            let resp = null;
            try {
                resp = await o.fetch(url, { ...init, signal: inner.signal });
            }
            catch {
                if (inner.signal.aborted)
                    throw new UploadCancelled();
            }
            if (resp && resp.status < 500 && resp.status !== 429)
                return resp;
            if (attempt >= BACKOFF_MS.length) {
                throw new UserError(resp ? statusMessage(resp.status, name, false) : `could not upload ${name}: network error`);
            }
            retrying++;
            report();
            try {
                await sleep(BACKOFF_MS[attempt]);
            }
            finally {
                retrying--;
            }
            if (inner.signal.aborted)
                throw new UploadCancelled();
        }
    };
    let uid = "";
    const cleanup = async () => {
        if (!uid)
            return;
        try {
            await o.fetch(`${base}/uploads/${uid}`, { method: "DELETE" });
        }
        catch {
            // the server sweeps abandoned sessions
        }
    };
    try {
        const meta = await encryptMeta(key, rid, { fid, name, type, size: file.size, v: 2, chunk: CHUNK_SIZE });
        let created;
        try {
            created = await o.fetch(`${base}/uploads`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ size: sealedSize(file.size), chunk: SEALED_CHUNK, meta }),
                signal: inner.signal,
            });
        }
        catch {
            if (inner.signal.aborted)
                throw new UploadCancelled();
            throw new UserError(`could not upload ${name}: network error`);
        }
        if (created.status !== 201)
            throw new UserError(statusMessage(created.status, name, true));
        uid = (await created.json()).id;
        const putChunk = async (i) => {
            const { start, end } = plainRange(file.size, i);
            const plain = new Uint8Array(await file.slice(start, end).arrayBuffer());
            const sealed = await sealChunk(key, rid, fid, i, count, plain);
            const resp = await call(`${base}/uploads/${uid}/chunks/${i}`, {
                method: "PUT",
                headers: { "Content-Type": "application/octet-stream" },
                body: sealed,
            });
            if (resp.status !== 204)
                throw new UserError(statusMessage(resp.status, name, false));
            sent += end - start;
            report();
        };
        const sendAll = async (indexes) => {
            let next = 0;
            let failure;
            const worker = async () => {
                while (!failure && next < indexes.length) {
                    const i = indexes[next++];
                    try {
                        await putChunk(i);
                    }
                    catch (err) {
                        failure ??= err;
                        inner.abort();
                    }
                }
            };
            await Promise.all(Array.from({ length: Math.min(MAX_INFLIGHT, indexes.length) }, worker));
            if (failure)
                throw failure;
        };
        report();
        await sendAll(Array.from({ length: count }, (_, i) => i));
        finishing = true;
        report();
        for (let round = 0;; round++) {
            const resp = await call(`${base}/uploads/${uid}/done`, { method: "POST" });
            if (resp.status === 201) {
                const out = (await resp.json());
                uid = ""; // the session is consumed
                return out;
            }
            if (resp.status !== 409 || round >= DONE_ROUNDS)
                throw new UserError(statusMessage(resp.status, name, false));
            const have = await call(`${base}/uploads/${uid}`, { method: "GET" });
            if (have.status !== 200)
                throw new UserError(statusMessage(have.status, name, false));
            const got = new Set((await have.json()).have);
            const missing = Array.from({ length: count }, (_, i) => i).filter((i) => !got.has(i));
            // chunks the server lost are resent, so they no longer count as sent
            sent = Array.from(got).reduce((n, i) => n + (i < count ? plainRange(file.size, i).end - plainRange(file.size, i).start : 0), 0);
            finishing = false;
            await sendAll(missing);
            finishing = true;
        }
    }
    catch (err) {
        await cleanup();
        if (cancelled() || err instanceof UploadCancelled)
            throw new UploadCancelled();
        throw err;
    }
    finally {
        o.signal?.removeEventListener("abort", onAbort);
    }
}
