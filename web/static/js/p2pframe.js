// Wire format for transfers over a data channel. No DOM, no crypto.
export const FRAME_VERSION = 1;
export const FID_LEN = 22;
export const HEADER_LEN = 1 + FID_LEN + 4 + 4 + 1;
export const MAX_PAYLOAD = 64 * 1024;
export const FLAG_LAST = 1;
// chunks the sender may have un-acked; the receiver refuses frames past it
export const WINDOW = 2;
export const FID_RE = /^[A-Za-z0-9_-]{22}$/;
export function encodeFrame(f) {
    if (!FID_RE.test(f.fid))
        throw new Error("bad fid");
    if (f.payload.length > MAX_PAYLOAD)
        throw new Error("frame payload is too large");
    const buf = new ArrayBuffer(HEADER_LEN + f.payload.length);
    const view = new DataView(buf);
    const bytes = new Uint8Array(buf);
    view.setUint8(0, FRAME_VERSION);
    for (let i = 0; i < FID_LEN; i++)
        bytes[1 + i] = f.fid.charCodeAt(i);
    view.setUint32(1 + FID_LEN, f.chunk);
    view.setUint32(5 + FID_LEN, f.index);
    view.setUint8(9 + FID_LEN, f.last ? FLAG_LAST : 0);
    bytes.set(f.payload, HEADER_LEN);
    return buf;
}
// null when the bytes are not a frame of this version; the payload is a view
export function decodeFrame(data) {
    const bytes = data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (bytes.length < HEADER_LEN || bytes[0] !== FRAME_VERSION)
        return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let fid = "";
    for (let i = 0; i < FID_LEN; i++)
        fid += String.fromCharCode(bytes[1 + i]);
    return {
        fid,
        chunk: view.getUint32(1 + FID_LEN),
        index: view.getUint32(5 + FID_LEN),
        last: (view.getUint8(9 + FID_LEN) & FLAG_LAST) !== 0,
        payload: bytes.subarray(HEADER_LEN),
    };
}
const NONCE_RE = /^[A-Za-z0-9_-]{1,16}$/;
// a bad nonce becomes one that never matches, so the message is not trusted
const nonce = (v) => (typeof v === "string" && NONCE_RE.test(v) ? v : "!");
export function parseControl(data) {
    if (typeof data !== "string")
        return null;
    let m;
    try {
        m = JSON.parse(data);
    }
    catch {
        return null;
    }
    if (typeof m !== "object" || m === null)
        return null;
    const o = m;
    if (typeof o.fid !== "string" || !FID_RE.test(o.fid))
        return null;
    switch (o.t) {
        case "get":
            return o.n === undefined ? { t: "get", fid: o.fid } : { t: "get", fid: o.fid, n: nonce(o.n) };
        case "cancel":
        case "end":
            return { t: o.t, fid: o.fid };
        case "ack":
            if (typeof o.chunk !== "number" || !Number.isSafeInteger(o.chunk) || o.chunk < 0)
                return null;
            return { t: "ack", fid: o.fid, chunk: o.chunk };
        case "start":
            if (typeof o.size !== "number" || typeof o.enc !== "boolean")
                return null;
            return o.n === undefined ? { t: "start", fid: o.fid, size: o.size, enc: o.enc } : { t: "start", fid: o.fid, size: o.size, enc: o.enc, n: nonce(o.n) };
        case "err":
            return { t: "err", fid: o.fid, msg: typeof o.msg === "string" ? o.msg.slice(0, 200) : "" };
        default:
            return null;
    }
}
export const messageData = (ev) => ev.data;
