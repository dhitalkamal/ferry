// Receiver side of a transfer over a data channel: pull one file as a stream
// of plaintext chunks.
import { CHUNK_OVERHEAD, MAX_FILE_BYTES, chunkCount, openChunk, plainRange } from "./chunks.js";
import { DownloadCancelled, MSG_CORRUPT, MSG_DECRYPT } from "./downloader.js";
import { FID_RE, MAX_PAYLOAD, WINDOW, decodeFrame, messageData, parseControl } from "./p2pframe.js";
import { UserError } from "./races.js";
import { LocalUnreachable } from "./unreachable.js";
const MSG_GONE = "the sending device went away";
const SPEED_WINDOW_MS = 5000;
export function pull(ch, o) {
    if (!FID_RE.test(o.fid))
        throw new Error("bad fid");
    if (!Number.isSafeInteger(o.size) || o.size < 0 || o.size > MAX_FILE_BYTES)
        throw new Error("bad file size");
    const { fid, size, key, rid } = o;
    const now = o.now ?? Date.now;
    const count = size === 0 ? 0 : chunkCount(size);
    ch.binaryType = "arraybuffer";
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");
    let asked = false; // our get is on the wire
    let started = false;
    let finished = false;
    let ctrl;
    let chunk = 0; // chunk being assembled
    let frame = 0; // next frame index inside it
    let parts = [];
    let partLen = 0;
    let received = 0; // plaintext bytes opened
    const ready = []; // opened, not yet handed to the stream
    let handed = 0; // chunks handed to the stream, and acked
    let wanted = false; // the consumer asked for more
    let ended = false;
    let queue = Promise.resolve(); // chunks open in order
    const samples = [];
    const plainLen = (i) => {
        const r = plainRange(size, i);
        return r.end - r.start;
    };
    const report = (extra) => {
        const t = now();
        const done = received + extra;
        samples.push({ t, n: done });
        while (samples.length > 1 && t - samples[0].t > SPEED_WINDOW_MS)
            samples.shift();
        const dt = t - samples[0].t;
        o.onProgress?.({ done, total: size, bps: dt > 0 ? ((done - samples[0].n) * 1000) / dt : 0 });
    };
    const detach = () => {
        ch.removeEventListener("message", onMessage);
        ch.removeEventListener("close", onClose);
        o.signal?.removeEventListener("abort", onAbort);
    };
    const sendCancel = () => {
        if (ch.readyState === "open")
            ch.send(JSON.stringify({ t: "cancel", fid }));
    };
    // every failure stops the sender too, or its leftover frames would reach a
    // retry on this channel; only a closed channel has nobody left to tell
    const fail = (err, cancel = true) => {
        if (finished)
            return;
        finished = true;
        detach();
        if (cancel && asked)
            sendCancel();
        try {
            ctrl.error(err);
        }
        catch {
            // stream already closed by the consumer
        }
    };
    const finishChunk = (i, sealed) => {
        queue = queue.then(async () => {
            if (finished)
                return;
            let plain = sealed;
            if (o.enc) {
                try {
                    plain = await openChunk(key, rid, fid, i, count, sealed);
                }
                catch {
                    return fail(new UserError(MSG_DECRYPT));
                }
            }
            if (finished)
                return;
            received += plain.length;
            ready.push(plain);
            report(0);
            handOut();
        });
    };
    // one chunk per consumer pull; the ack is what lets the sender go on
    const handOut = () => {
        if (finished)
            return;
        if (wanted && ready.length > 0) {
            wanted = false;
            ctrl.enqueue(ready.shift());
            if (ch.readyState === "open")
                ch.send(JSON.stringify({ t: "ack", fid, chunk: handed }));
            handed++;
        }
        if (ended && ready.length === 0) {
            finished = true;
            detach();
            ctrl.close();
        }
    };
    const onFrame = (data) => {
        const f = decodeFrame(data);
        if (!f)
            return fail(new UserError(MSG_CORRUPT));
        if (f.fid !== fid)
            return; // another pull on this channel
        if (!started)
            return; // left over from an earlier pull of this fid
        if (chunk >= count || f.chunk >= handed + WINDOW || f.chunk !== chunk || f.index !== frame || f.payload.length > MAX_PAYLOAD) {
            return fail(new UserError(MSG_CORRUPT));
        }
        const want = plainLen(chunk) + (o.enc ? CHUNK_OVERHEAD : 0);
        const total = partLen + f.payload.length;
        if (total > want || (f.last && total !== want))
            return fail(new UserError(MSG_CORRUPT));
        parts.push(f.payload);
        partLen = total;
        frame++;
        if (!f.last)
            return report(Math.min(partLen, plainLen(chunk)));
        const sealed = new Uint8Array(partLen);
        let at = 0;
        for (const p of parts) {
            sealed.set(p, at);
            at += p.length;
        }
        parts = [];
        partLen = 0;
        finishChunk(chunk, sealed);
        chunk++;
        frame = 0;
    };
    function onMessage(ev) {
        const data = messageData(ev);
        if (typeof data !== "string") {
            if (data instanceof ArrayBuffer || ArrayBuffer.isView(data))
                onFrame(data);
            return;
        }
        const c = parseControl(data);
        if (!c || c.fid !== fid)
            return;
        if (c.t === "start") {
            if (c.n !== undefined && c.n !== nonce)
                return; // the start of an earlier pull
            if (started || c.enc !== o.enc || c.size !== size)
                return fail(new UserError(MSG_CORRUPT));
            started = true;
        }
        else if (c.t === "end") {
            if (!started)
                return; // the end of an earlier pull of this fid
            if (chunk !== count || partLen !== 0)
                return fail(new UserError(MSG_CORRUPT));
            queue = queue.then(() => {
                if (finished)
                    return;
                if (received !== size)
                    return fail(new UserError(MSG_CORRUPT));
                ended = true;
                handOut();
            });
        }
        else if (c.t === "err") {
            fail(new UserError(c.msg ? `the sending device could not send the file: ${c.msg}` : MSG_CORRUPT));
        }
    }
    function onClose() {
        fail(new LocalUnreachable(MSG_GONE), false);
    }
    function onAbort() {
        fail(new DownloadCancelled());
    }
    return new ReadableStream({
        pull() {
            wanted = true;
            handOut();
        },
        start(c) {
            ctrl = c;
            if (o.signal?.aborted)
                return fail(new DownloadCancelled());
            if (ch.readyState !== "open")
                return fail(new LocalUnreachable(MSG_GONE), false);
            ch.addEventListener("message", onMessage);
            ch.addEventListener("close", onClose);
            o.signal?.addEventListener("abort", onAbort);
            report(0);
            ch.send(JSON.stringify({ t: "get", fid, n: nonce }));
            asked = true;
        },
        cancel() {
            ready.length = 0;
            if (finished)
                return;
            finished = true;
            sendCancel();
            detach();
        },
    }, new CountQueuingStrategy({ highWaterMark: 1 }));
}
