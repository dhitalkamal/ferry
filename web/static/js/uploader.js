// Chunked, resumable upload engine. No DOM: fetch is injected so node tests can fake it.
import { CHUNK_SIZE, SEALED_CHUNK, chunkCount, plainRange, sealChunk, sealedSize } from "./chunks.js";
import { encryptMeta, newFid } from "./crypto.js";
import { UserError } from "./races.js";
export class UploadCancelled extends Error {
    constructor() {
        super("upload cancelled");
    }
}
// the session is gone on the server after an outage
class SessionGone extends UserError {
}
export const MAX_INFLIGHT = 3;
export const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 15000];
// after the fast retries: one try every 15 s, for up to 10 minutes
export const OFFLINE_RETRY_MS = 15_000;
export const OFFLINE_TRIES = 40;
const SPEED_WINDOW_MS = 5000;
const DONE_ROUNDS = 3;
export const DONE_UNSURE = "the upload may not have finished; check the file list before sending it again";
export const EXPIRED_OFFLINE = "the upload expired while offline; send it again";
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
function statusMessage(status, name, atCreate) {
    if (status === 413)
        return `${name} is over 10 GB and was not sent`;
    if (status === 507)
        return "the room or the server is full; delete a file first";
    if (status === 503)
        return "the server is busy; try again later";
    if (status === 429)
        return "too many uploads at once from this network; wait for one to finish";
    if (status === 404)
        return atCreate ? "room is gone" : "the upload was lost on the server; try again";
    return `could not upload ${name} (server said ${status})`;
}
const ABORTED = Symbol("aborted");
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
    const abortedP = new Promise((res) => {
        if (inner.signal.aborted)
            res(ABORTED);
        else
            inner.signal.addEventListener("abort", () => res(ABORTED), { once: true });
    });
    // a wait that ends the moment the upload is cancelled
    const nap = async (ms) => {
        if ((await Promise.race([sleep(ms), abortedP])) === ABORTED)
            throw new UploadCancelled();
    };
    // chunks the server holds, and the plaintext bytes they stand for
    const stored = new Set();
    let sent = 0;
    const markStored = (i) => {
        if (stored.has(i))
            return;
        stored.add(i);
        const r = plainRange(file.size, i);
        sent += r.end - r.start;
    };
    const resetStored = (have) => {
        stored.clear();
        sent = 0;
        for (const i of have)
            if (Number.isInteger(i) && i >= 0 && i < count)
                markStored(i);
    };
    let retrying = 0;
    let offline = false;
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
            state: offline ? "offline" : finishing ? "finishing" : retrying > 0 ? "retrying" : "sending",
        });
    };
    let uid = "";
    // After the fast retries fail with no answer at all, the network is down:
    // try the session every 15 s. The first answer ends the wait and gives the
    // server's list of stored chunks, so only missing ones are sent again.
    let outage = null;
    const waitOnline = () => {
        outage ??= (async () => {
            offline = true;
            report();
            try {
                for (let tries = 0;; tries++) {
                    if (tries >= OFFLINE_TRIES) {
                        throw new UserError(`could not reach the server to upload ${name}; check the connection and send it again`);
                    }
                    await nap(OFFLINE_RETRY_MS);
                    let probe;
                    try {
                        probe = await o.fetch(`${base}/uploads/${uid}`, { method: "GET", signal: inner.signal });
                    }
                    catch {
                        if (inner.signal.aborted)
                            throw new UploadCancelled();
                        continue;
                    }
                    if (probe.status === 404)
                        throw new SessionGone(EXPIRED_OFFLINE);
                    if (probe.status !== 200)
                        continue;
                    try {
                        resetStored((await probe.json()).have);
                    }
                    catch {
                        continue;
                    }
                    return;
                }
            }
            finally {
                offline = false;
                outage = null;
                report();
            }
        })();
        return outage;
    };
    let retried = false; // the last call needed more than one attempt
    // returns the first response that is not a retryable failure. skip says a
    // request is no longer needed once the network is back.
    const call = async (url, init, skip) => {
        retried = false;
        for (;;) {
            let silent = false; // the last failure had no answer at all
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
                retried = true;
                silent = resp === null;
                if (attempt >= BACKOFF_MS.length) {
                    if (!silent)
                        throw new UserError(statusMessage(resp.status, name, false));
                    break;
                }
                retrying++;
                report();
                try {
                    await nap(BACKOFF_MS[attempt]);
                }
                finally {
                    retrying--;
                }
            }
            await waitOnline();
            if (skip?.())
                return new Response(null, { status: 204 });
        }
    };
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
        // The create request carries no abort signal: if the server answers after
        // a cancel, the session id is still read and the session deleted.
        const createP = (async () => {
            const r = await o.fetch(`${base}/uploads`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ size: sealedSize(file.size), chunk: SEALED_CHUNK, meta }),
            });
            const id = r.status === 201 ? (await r.json()).id : "";
            return { status: r.status, id };
        })();
        createP.catch(() => undefined);
        let created;
        try {
            const first = await Promise.race([createP, abortedP]);
            if (first === ABORTED) {
                void createP
                    .then(async (c) => {
                    if (c.id)
                        await o.fetch(`${base}/uploads/${c.id}`, { method: "DELETE" });
                })
                    .catch(() => undefined);
                throw new UploadCancelled();
            }
            created = first;
        }
        catch (err) {
            if (err instanceof UploadCancelled)
                throw err;
            throw new UserError(`could not upload ${name}: network error`);
        }
        uid = created.id;
        if (inner.signal.aborted)
            throw new UploadCancelled();
        if (created.status !== 201)
            throw new UserError(statusMessage(created.status, name, true));
        const putChunk = async (i) => {
            const { start, end } = plainRange(file.size, i);
            const plain = new Uint8Array(await file.slice(start, end).arrayBuffer());
            const sealed = await sealChunk(key, rid, fid, i, count, plain);
            const resp = await call(`${base}/uploads/${uid}/chunks/${i}`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: sealed }, () => stored.has(i));
            if (resp.status !== 204)
                throw new UserError(statusMessage(resp.status, name, false));
            markStored(i);
            report();
        };
        const sendAll = async (indexes) => {
            let next = 0;
            let failure;
            const worker = async () => {
                while (!failure && next < indexes.length) {
                    const i = indexes[next++];
                    if (stored.has(i))
                        continue;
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
        // a done that may have been applied already: look for the file itself
        const settleUnsure = async () => {
            const found = o.findFile ? await o.findFile(fid) : null;
            if (!found)
                throw new UserError(DONE_UNSURE);
            uid = ""; // the session is consumed
            return found;
        };
        report();
        await sendAll(Array.from({ length: count }, (_, i) => i));
        finishing = true;
        report();
        for (let round = 0;; round++) {
            let resp;
            try {
                resp = await call(`${base}/uploads/${uid}/done`, { method: "POST" });
            }
            catch (err) {
                // the probe after an outage found no session: done may have run before it
                if (err instanceof SessionGone)
                    return await settleUnsure();
                throw err;
            }
            if (resp.status === 201) {
                const out = (await resp.json());
                uid = ""; // the session is consumed
                return out;
            }
            if (resp.status === 404) {
                // a retry that finds no session may mean the first try went through
                if (retried)
                    return await settleUnsure();
                throw new UserError("the room is gone or the upload expired; try again");
            }
            if (resp.status !== 409 || round >= DONE_ROUNDS)
                throw new UserError(statusMessage(resp.status, name, false));
            const have = await call(`${base}/uploads/${uid}`, { method: "GET" });
            if (have.status !== 200)
                throw new UserError(statusMessage(have.status, name, false));
            // chunks the server lost are resent, so they no longer count as sent
            resetStored((await have.json()).have);
            const missing = Array.from({ length: count }, (_, i) => i).filter((i) => !stored.has(i));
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
