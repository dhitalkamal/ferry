import test from "node:test";
import assert from "node:assert/strict";
import { CHUNK_SIZE } from "../static/js/chunks.js";
import { generateRoomKey } from "../static/js/crypto.js";
import { DownloadCancelled } from "../static/js/downloader.js";
import { LocalUnreachable } from "../static/js/unreachable.js";
import { HIGH_WATER, LOW_WATER, pull, serve } from "../static/js/p2p.js";
import { HEADER_LEN, MAX_PAYLOAD, WINDOW, decodeFrame, encodeFrame, parseControl } from "../static/js/p2pframe.js";

const RID = "AAAAAAAAAAAAAAAAAAAAAA";
const FID = "ffffffffffffffffffffff";
const MSG_GONE = "the sending device went away";
const MSG_CORRUPT = "file is corrupt or incomplete";
const MSG_DECRYPT = "could not decrypt: the file was changed or the key is wrong";

function plainBytes(size) {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + 7) & 255;
  return b;
}

const size = (d) => (typeof d === "string" ? d.length : d.byteLength);

// two ends; send() on one delivers to the other one message per macrotask
function channelPair(hooks = {}) {
  const log = []; // every send, in order: {from, kind}
  const stats = { maxBuffered: 0 };
  const queues = { a: [], b: [] };
  const ends = {};
  let pumping = false;
  let closed = false;

  const make = (name, other) => {
    const ch = new EventTarget();
    ch.readyState = "open";
    ch.bufferedAmount = 0;
    ch.bufferedAmountLowThreshold = 0;
    ch.binaryType = "blob";
    ch.send = (data) => {
      if (closed) throw new Error("channel is closed");
      log.push({ from: name, kind: typeof data === "string" ? JSON.parse(data).t : "frame" });
      ch.bufferedAmount += size(data);
      stats.maxBuffered = Math.max(stats.maxBuffered, ch.bufferedAmount);
      queues[name].push({ data, from: ch, to: ends[other] });
      pump();
    };
    return ch;
  };
  ends.a = make("a", "b");
  ends.b = make("b", "a");

  const pump = () => {
    if (pumping) return;
    pumping = true;
    setImmediate(() => {
      pumping = false;
      if (closed) return;
      for (const q of [queues.a, queues.b]) {
        const m = q.shift();
        if (!m) continue;
        const before = m.from.bufferedAmount;
        m.from.bufferedAmount -= size(m.data);
        let data = m.data;
        if (hooks.deliver) data = hooks.deliver(data, m.from === ends.a ? "a" : "b") ?? data;
        const ev = Object.assign(new Event("message"), { data });
        m.to.dispatchEvent(ev);
        if (before > m.from.bufferedAmountLowThreshold && m.from.bufferedAmount <= m.from.bufferedAmountLowThreshold) {
          m.from.dispatchEvent(new Event("bufferedamountlow"));
        }
        if (closed) return;
      }
      if (queues.a.length || queues.b.length) pump();
    });
  };

  const close = () => {
    if (closed) return;
    closed = true;
    for (const e of [ends.a, ends.b]) {
      e.readyState = "closed";
      e.dispatchEvent(new Event("close"));
    }
  };
  return { a: ends.a, b: ends.b, log, stats, close };
}

async function collect(stream) {
  const parts = [];
  let n = 0;
  const r = stream.getReader();
  for (;;) {
    const { value, done } = await r.read();
    if (done) break;
    parts.push(value);
    n += value.length;
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function setup(bytes, encrypt, extra = {}) {
  const key = await generateRoomKey();
  const pair = channelPair(extra.hooks);
  const meta = { fid: FID, name: "f", type: "", size: bytes.length };
  const stop = serve(pair.b, (fid) => (fid === FID ? { file: new Blob([bytes]), meta, encrypt } : undefined), {
    key,
    rid: RID,
    frameSize: extra.frameSize,
  });
  const opts = { key, rid: RID, fid: FID, size: bytes.length, enc: extra.enc ?? encrypt };
  return { key, pair, stop, opts };
}

for (const enc of [true, false]) {
  for (const n of [0, 1, CHUNK_SIZE, CHUNK_SIZE + 1]) {
    test(`round trip enc=${enc} size=${n}`, async () => {
      const bytes = plainBytes(n);
      const { pair, stop, opts } = await setup(bytes, enc);
      const progress = [];
      const out = await collect(pull(pair.a, { ...opts, onProgress: (p) => progress.push(p) }));
      assert.equal(Buffer.compare(out, bytes), 0);
      assert.equal(progress.at(-1).done, n);
      assert.equal(progress.at(-1).total, n);
      if (n === 0) assert.deepEqual(pair.log.map((l) => l.kind), ["get", "start", "end"]);
      stop();
    });
  }
}

test("small frame size splits a chunk into many frames", async () => {
  const bytes = plainBytes(5000);
  const { pair, stop, opts } = await setup(bytes, true, { frameSize: 100 });
  const out = await collect(pull(pair.a, opts));
  assert.equal(Buffer.compare(out, bytes), 0);
  assert.equal(pair.log.filter((l) => l.kind === "frame").length, Math.ceil((5000 + 28) / 100));
  stop();
});

test("frame codec round trips and rejects other versions", () => {
  const payload = new Uint8Array([1, 2, 3]);
  const buf = encodeFrame({ fid: FID, chunk: 70000, index: 3, last: true, payload });
  assert.equal(buf.byteLength, HEADER_LEN + 3);
  const f = decodeFrame(buf);
  assert.deepEqual([f.fid, f.chunk, f.index, f.last], [FID, 70000, 3, true]);
  assert.deepEqual([...f.payload], [1, 2, 3]);
  new Uint8Array(buf)[0] = 2;
  assert.equal(decodeFrame(buf), null);
  assert.throws(() => encodeFrame({ fid: FID, chunk: 0, index: 0, last: true, payload: new Uint8Array(MAX_PAYLOAD + 1) }));
});

test("a tampered frame fails to decrypt", async () => {
  let n = 0;
  const hooks = {
    deliver(data, from) {
      if (from === "b" && typeof data !== "string" && ++n === 2) {
        const copy = new Uint8Array(data.slice(0));
        copy[HEADER_LEN + 5] ^= 1;
        return copy.buffer;
      }
      return undefined;
    },
  };
  const { pair, stop, opts } = await setup(plainBytes(200000), true, { hooks });
  await assert.rejects(collect(pull(pair.a, opts)), { message: MSG_DECRYPT });
  stop();
});

test("a start that disagrees with the announcement is refused", async () => {
  const { pair, stop, opts } = await setup(plainBytes(100), false, { enc: true });
  await assert.rejects(collect(pull(pair.a, opts)), { message: MSG_CORRUPT });
  stop();
  const b = await setup(plainBytes(100), true, { enc: false });
  await assert.rejects(collect(pull(b.pair.a, b.opts)), { message: MSG_CORRUPT });
  b.stop();
  const c = await setup(plainBytes(100), true);
  await assert.rejects(collect(pull(c.pair.a, { ...c.opts, size: 99 })), { message: MSG_CORRUPT });
  c.stop();
});

test("cancel stops the sender: no frame and no end after the cancel arrives", async () => {
  const ac = new AbortController();
  let delivered = 0;
  const hooks = {
    deliver(data, from) {
      // abort from inside delivery so timing does not decide the outcome
      if (from === "b" && typeof data !== "string" && ++delivered === 10) setImmediate(() => ac.abort());
      return undefined;
    },
  };
  const { pair, stop, opts } = await setup(plainBytes(2 * CHUNK_SIZE), false, { hooks });
  const seen = [];
  const origSend = pair.b.send;
  let cancelled = false;
  pair.b.addEventListener("message", (ev) => {
    if (JSON.parse(ev.data).t === "cancel") cancelled = true;
  });
  pair.b.send = (d) => {
    if (cancelled) seen.push(d);
    origSend(d);
  };
  const err = await collect(pull(pair.a, { ...opts, signal: ac.signal })).catch((e) => e);
  assert.ok(err instanceof DownloadCancelled);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(cancelled, "cancel never reached the sender");
  assert.equal(seen.length, 0);
  assert.ok(!pair.log.some((l) => l.kind === "end"));
  assert.ok(pair.log.filter((l) => l.kind === "frame").length < (2 * CHUNK_SIZE) / MAX_PAYLOAD);
  stop();
});

test("channel close mid-transfer errors the stream", async () => {
  let n = 0;
  let pair;
  const hooks = {
    deliver(data, from) {
      if (from === "b" && typeof data !== "string" && ++n === 3) setImmediate(() => pair.close());
      return undefined;
    },
  };
  const s = await setup(plainBytes(CHUNK_SIZE), false, { hooks });
  pair = s.pair;
  await assert.rejects(collect(pull(pair.a, s.opts)), { message: MSG_GONE });
});

test("unknown fid gets an err", async () => {
  const { pair, stop, opts } = await setup(plainBytes(10), true);
  const other = "gggggggggggggggggggggg";
  await assert.rejects(collect(pull(pair.a, { ...opts, fid: other })), /not shared/);
  stop();
});

test("frames out of order error the stream", async () => {
  const { key } = await setup(new Uint8Array(0), false);
  const pair = channelPair();
  const s = pull(pair.a, { key, rid: RID, fid: FID, size: 10, enc: false });
  const done = collect(s);
  pair.b.send(JSON.stringify({ t: "start", fid: FID, size: 10, enc: false }));
  pair.b.send(encodeFrame({ fid: FID, chunk: 0, index: 1, last: true, payload: new Uint8Array(10) }));
  await assert.rejects(done, { message: MSG_CORRUPT });
});

test("too many bytes error the stream", async () => {
  const key = await generateRoomKey();
  const pair = channelPair();
  const done = collect(pull(pair.a, { key, rid: RID, fid: FID, size: 10, enc: false }));
  pair.b.send(JSON.stringify({ t: "start", fid: FID, size: 10, enc: false }));
  pair.b.send(encodeFrame({ fid: FID, chunk: 0, index: 0, last: false, payload: new Uint8Array(8) }));
  pair.b.send(encodeFrame({ fid: FID, chunk: 0, index: 1, last: true, payload: new Uint8Array(8) }));
  await assert.rejects(done, { message: MSG_CORRUPT });
});

test("an early end errors the stream", async () => {
  const key = await generateRoomKey();
  const pair = channelPair();
  const done = collect(pull(pair.a, { key, rid: RID, fid: FID, size: 10, enc: false }));
  pair.b.send(JSON.stringify({ t: "start", fid: FID, size: 10, enc: false }));
  pair.b.send(JSON.stringify({ t: "end", fid: FID }));
  await assert.rejects(done, { message: MSG_CORRUPT });
});

test("an oversize frame errors the stream", async () => {
  const key = await generateRoomKey();
  const pair = channelPair();
  const done = collect(pull(pair.a, { key, rid: RID, fid: FID, size: 200000, enc: false }));
  pair.b.send(JSON.stringify({ t: "start", fid: FID, size: 200000, enc: false }));
  const big = new Uint8Array(HEADER_LEN + MAX_PAYLOAD + 1);
  big.set(new Uint8Array(encodeFrame({ fid: FID, chunk: 0, index: 0, last: false, payload: new Uint8Array(0) })));
  pair.b.send(big.buffer);
  await assert.rejects(done, { message: MSG_CORRUPT });
});

test("backpressure keeps the buffer near the high mark", async () => {
  const { pair, stop, opts } = await setup(plainBytes(3 * CHUNK_SIZE), false);
  const out = await collect(pull(pair.a, opts));
  assert.equal(out.length, 3 * CHUNK_SIZE);
  assert.equal(pair.b.bufferedAmountLowThreshold, LOW_WATER);
  assert.ok(pair.stats.maxBuffered > LOW_WATER, "the test never filled the buffer");
  assert.ok(pair.stats.maxBuffered <= HIGH_WATER + HEADER_LEN + MAX_PAYLOAD, `buffered ${pair.stats.maxBuffered}`);
  stop();
});

test("two files are served on one channel", async () => {
  const key = await generateRoomKey();
  const pair = channelPair();
  const f2 = "hhhhhhhhhhhhhhhhhhhhhh";
  const a = plainBytes(300000);
  const b = plainBytes(70000).reverse();
  const files = {
    [FID]: { file: new Blob([a]), meta: { fid: FID, name: "a", type: "", size: a.length }, encrypt: true },
    [f2]: { file: new Blob([b]), meta: { fid: f2, name: "b", type: "", size: b.length }, encrypt: false },
  };
  const stop = serve(pair.b, (fid) => files[fid], { key, rid: RID });
  const [ra, rb] = await Promise.all([
    collect(pull(pair.a, { key, rid: RID, fid: FID, size: a.length, enc: true })),
    collect(pull(pair.a, { key, rid: RID, fid: f2, size: b.length, enc: false })),
  ]);
  assert.equal(Buffer.compare(ra, a), 0);
  assert.equal(Buffer.compare(rb, b), 0);
  stop();
});

test("ack control parses only for a safe non-negative chunk", () => {
  const ok = parseControl(JSON.stringify({ t: "ack", fid: FID, chunk: 3 }));
  assert.deepEqual(ok, { t: "ack", fid: FID, chunk: 3 });
  for (const chunk of [-1, 1.5, "1", null, 2 ** 60]) {
    assert.equal(parseControl(JSON.stringify({ t: "ack", fid: FID, chunk })), null);
  }
});

test("pull without reading stops after WINDOW + 1 chunks, reading finishes it", async () => {
  const bytes = plainBytes(6 * CHUNK_SIZE + 5);
  const { pair, stop, opts } = await setup(bytes, false);
  const stream = pull(pair.a, opts);
  await new Promise((r) => setTimeout(r, 1500));
  const lastFrames = pair.log.filter((l) => l.kind === "frame" && l.from === "b").length;
  const perChunk = Math.ceil(CHUNK_SIZE / MAX_PAYLOAD);
  assert.ok(lastFrames <= (WINDOW + 1) * perChunk, `sent ${lastFrames} frames`);
  assert.equal(pair.log.filter((l) => l.kind === "ack").length, 1);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(pair.log.filter((l) => l.kind === "frame").length, lastFrames, "sender kept going");
  const out = await collect(stream);
  assert.equal(Buffer.compare(out, bytes), 0);
  assert.ok(pair.log.filter((l) => l.kind === "ack").length >= 6);
  stop();
});

test("receiver refuses a chunk beyond the window", async () => {
  const key = await generateRoomKey();
  const pair = channelPair();
  const size = 5 * CHUNK_SIZE;
  const stream = pull(pair.a, { key, rid: RID, fid: FID, size, enc: false });
  const r = stream.getReader();
  const p = r.read().catch((e) => e);
  pair.b.send(JSON.stringify({ t: "start", fid: FID, size, enc: false }));
  await new Promise((r2) => setTimeout(r2, 20));
  pair.b.send(encodeFrame({ fid: FID, chunk: WINDOW, index: 0, last: false, payload: new Uint8Array(10) }));
  const err = await p;
  assert.ok(err instanceof Error);
  assert.equal(err.message, MSG_CORRUPT);
});

test("a failed pull cancels the sender, and a retry on the same channel works", async () => {
  const bytes = plainBytes(5000);
  const { pair, stop, opts } = await setup(bytes, true, { frameSize: 100, enc: false });
  await assert.rejects(collect(pull(pair.a, opts)), { message: MSG_CORRUPT });
  assert.ok(pair.log.some((l) => l.from === "a" && l.kind === "cancel"));
  const out = await collect(pull(pair.a, { ...opts, enc: true }));
  assert.equal(Buffer.compare(out, bytes), 0);
  stop();
});

test("cancel then an immediate re-pull succeeds", async () => {
  const bytes = plainBytes(5000);
  const { pair, stop, opts } = await setup(bytes, false, { frameSize: 100 });
  const ac = new AbortController();
  const first = collect(pull(pair.a, { ...opts, signal: ac.signal })).catch((e) => e);
  ac.abort();
  const second = collect(pull(pair.a, opts));
  assert.ok((await first) instanceof DownloadCancelled);
  assert.equal(Buffer.compare(await second, bytes), 0);
  stop();
});

test("a get for a running transfer restarts it", async () => {
  const bytes = plainBytes(5000);
  const { pair, stop, opts } = await setup(bytes, false, { frameSize: 100 });
  const dup = pull(pair.a, opts);
  const r = dup.getReader();
  await new Promise((res) => setTimeout(res, 20));
  const out = await collect(pull(pair.a, opts));
  assert.equal(Buffer.compare(out, bytes), 0);
  await r.cancel().catch(() => {});
  stop();
});

test("after a failed pull the sender sends no more frames", async () => {
  const { pair, stop, opts } = await setup(plainBytes(2 * CHUNK_SIZE), true, { enc: false });
  await assert.rejects(collect(pull(pair.a, opts)), { message: MSG_CORRUPT });
  await new Promise((r) => setTimeout(r, 100));
  const frames = () => pair.log.filter((l) => l.from === "b" && l.kind === "frame").length;
  const n = frames();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(frames(), n);
  assert.ok(n < (2 * CHUNK_SIZE) / MAX_PAYLOAD);
  assert.ok(!pair.log.some((l) => l.kind === "end"));
  stop();
});

test("frames and an end that arrive before our start are ignored", async () => {
  const key = await generateRoomKey();
  const pair = channelPair();
  const done = collect(pull(pair.a, { key, rid: RID, fid: FID, size: 4, enc: false }));
  pair.b.send(encodeFrame({ fid: FID, chunk: 7, index: 9, last: true, payload: new Uint8Array(3) }));
  pair.b.send(JSON.stringify({ t: "end", fid: FID }));
  pair.b.send(JSON.stringify({ t: "start", fid: FID, size: 4, enc: false, n: "someoneelse" }));
  pair.b.send(JSON.stringify({ t: "start", fid: FID, size: 4, enc: false }));
  pair.b.send(encodeFrame({ fid: FID, chunk: 0, index: 0, last: true, payload: new Uint8Array([1, 2, 3, 4]) }));
  pair.b.send(JSON.stringify({ t: "end", fid: FID }));
  assert.deepEqual([...(await done)], [1, 2, 3, 4]);
});

test("a pull that fails on a closed channel sends no cancel and is unreachable", async () => {
  const s = await setup(plainBytes(CHUNK_SIZE), false);
  s.pair.a.readyState = "closed";
  const err = await collect(pull(s.pair.a, s.opts)).catch((e) => e);
  assert.ok(err instanceof LocalUnreachable);
  assert.equal(err.message, MSG_GONE);
  assert.ok(!s.pair.log.some((l) => l.kind === "cancel"));
  s.stop();
});
