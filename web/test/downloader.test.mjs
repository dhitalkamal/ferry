import test from "node:test";
import assert from "node:assert/strict";
import { CHUNK_SIZE, SEALED_CHUNK, openChunk, sealChunk, sealedSize, chunkCount, plainRange } from "../static/js/chunks.js";
import { generateRoomKey } from "../static/js/crypto.js";
import { DownloadCancelled, chunkStream, contentDisposition } from "../static/js/downloader.js";

const RID = "AAAAAAAAAAAAAAAAAAAAAA";
const FID = "ffffffffffffffffffffff";
const ENTRY = "e".repeat(22);
const noSleep = () => Promise.resolve();

function plainBytes(size) {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + 7) & 255;
  return b;
}

async function seal(key, plain) {
  const count = chunkCount(plain.length);
  const parts = [];
  for (let i = 0; i < count; i++) {
    const { start, end } = plainRange(plain.length, i);
    parts.push(await sealChunk(key, RID, FID, i, count, plain.slice(start, end)));
  }
  const blob = new Uint8Array(sealedSize(plain.length));
  let at = 0;
  for (const p of parts) {
    blob.set(p, at);
    at += p.length;
  }
  return blob;
}

// serves Range requests over blob; hooks let a test change what comes back
function fakeFetch(blob, hooks = {}) {
  const s = { calls: [], inflight: 0, maxInflight: 0, started: 0, delivered: 0 };
  s.fetch = async (url, init = {}) => {
    s.calls.push(init.headers.Range);
    const n = s.calls.length;
    if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
    const m = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range);
    const start = Number(m[1]);
    const end = Number(m[2]) + 1;
    const custom = hooks.respond?.(n, start, end, blob);
    s.inflight++;
    s.maxInflight = Math.max(s.maxInflight, s.inflight);
    try {
      await new Promise((r) => setTimeout(r, hooks.delay ?? 0));
      if (custom) return custom;
      if (end > blob.length) return new Response(null, { status: 416 });
      return new Response(blob.slice(start, end), { status: 206 });
    } finally {
      s.inflight--;
    }
  };
  return s;
}

async function drain(stream, onChunk) {
  const r = stream.getReader();
  const parts = [];
  for (;;) {
    const x = await r.read();
    if (x.done) break;
    if (onChunk) await onChunk(x.value);
    parts.push(x.value);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const metaFor = (size) => ({ fid: FID, name: "a.bin", type: "application/octet-stream", size, v: 2, chunk: CHUNK_SIZE });

async function setup(size, hooks) {
  const key = await generateRoomKey();
  const plain = plainBytes(size);
  const blob = await seal(key, plain);
  const srv = fakeFetch(blob, hooks);
  const open = (extra = {}) =>
    chunkStream({ key, rid: RID, entryId: ENTRY, meta: metaFor(size), fetch: srv.fetch, sleep: noSleep, ...extra });
  return { key, plain, blob, srv, open };
}

for (const [label, size] of [["0 bytes", 0], ["1 chunk", 1000], ["3 chunks", CHUNK_SIZE * 2 + 5]]) {
  test(`round trip: ${label}`, async () => {
    const t = await setup(size);
    const progress = [];
    const out = await drain(t.open({ onProgress: (p) => progress.push(p) }));
    assert.deepEqual(out, t.plain);
    assert.equal(progress.at(-1).received, size);
    assert.equal(progress.at(-1).total, size);
    assert.equal(t.srv.calls.length, chunkCount(size));
  });
}

test("ranges asked for match the sealed layout", async () => {
  const t = await setup(CHUNK_SIZE + 10);
  await drain(t.open());
  assert.deepEqual(t.srv.calls, [`bytes=0-${SEALED_CHUNK - 1}`, `bytes=${SEALED_CHUNK}-${SEALED_CHUNK + 37}`]);
});

test("a stalled reader does not pull the whole file", async () => {
  const t = await setup(CHUNK_SIZE * 5);
  const r = t.open().getReader();
  await r.read();
  await new Promise((r2) => setTimeout(r2, 50));
  // one read: chunk 0 delivered, at most 2 more started ahead
  assert.ok(t.srv.calls.length <= 3, `fetched ${t.srv.calls.length} chunks`);
  await r.cancel();
});

test("prefetch never has more than 2 fetches in flight", async () => {
  const t = await setup(CHUNK_SIZE * 6, { delay: 5 });
  await drain(t.open());
  assert.ok(t.srv.maxInflight <= 2, `max in flight ${t.srv.maxInflight}`);
  assert.ok(t.srv.maxInflight >= 1);
});

test("a swapped chunk errors", async () => {
  const t = await setup(CHUNK_SIZE * 2);
  const hooks = {
    respond: (n, start, end, blob) => (start === 0 ? new Response(blob.slice(SEALED_CHUNK, SEALED_CHUNK * 2), { status: 206 }) : null),
  };
  const srv = fakeFetch(t.blob, hooks);
  const s = chunkStream({ key: t.key, rid: RID, entryId: ENTRY, meta: metaFor(CHUNK_SIZE * 2), fetch: srv.fetch, sleep: noSleep });
  await assert.rejects(drain(s), /could not decrypt/);
});

test("a chunk from another file errors", async () => {
  const a = await setup(1000);
  const key = a.key;
  const other = await sealChunk(key, RID, "g".repeat(22), 0, 1, plainBytes(1000));
  const srv = fakeFetch(a.blob, { respond: () => new Response(other, { status: 206 }) });
  const s = chunkStream({ key, rid: RID, entryId: ENTRY, meta: metaFor(1000), fetch: srv.fetch, sleep: noSleep });
  await assert.rejects(drain(s), /could not decrypt/);
});

test("a truncated file (last chunk missing, 416) errors", async () => {
  const size = CHUNK_SIZE * 2 + 5;
  const t = await setup(size);
  const cut = t.blob.slice(0, SEALED_CHUNK * 2);
  const srv = fakeFetch(cut);
  const s = chunkStream({ key: t.key, rid: RID, entryId: ENTRY, meta: metaFor(size), fetch: srv.fetch, sleep: noSleep });
  await assert.rejects(drain(s), /corrupt or incomplete/);
});

test("a short body errors", async () => {
  const t = await setup(1000);
  const srv = fakeFetch(t.blob, { respond: (n, s, e, blob) => new Response(blob.slice(s, e - 1), { status: 206 }) });
  const s = chunkStream({ key: t.key, rid: RID, entryId: ENTRY, meta: metaFor(1000), fetch: srv.fetch, sleep: noSleep });
  await assert.rejects(drain(s), /corrupt or incomplete/);
});

test("a total length mismatch errors", async () => {
  const t = await setup(CHUNK_SIZE + 10);
  let n = 0;
  const open = async (...args) => {
    const out = await openChunk(...args);
    return n++ === 1 ? out.slice(0, out.length - 1) : out;
  };
  const s = t.open({ open });
  await assert.rejects(drain(s), /corrupt or incomplete/);
});

test("a 503 is retried", async () => {
  const t = await setup(CHUNK_SIZE + 10, { respond: (n) => (n === 2 || n === 3 ? new Response(null, { status: 503 }) : null) });
  const out = await drain(t.open());
  assert.deepEqual(out, t.plain);
  assert.equal(t.srv.calls.length, 4);
});

test("gives up after 6 retries", async () => {
  const t = await setup(1000, { respond: () => new Response(null, { status: 503 }) });
  await assert.rejects(drain(t.open()), /server said 503/);
  assert.equal(t.srv.calls.length, 7);
});

test("a network error is retried", async () => {
  const t = await setup(1000);
  let n = 0;
  const base = t.srv.fetch;
  const flaky = async (u, i) => {
    if (n++ === 0) throw new TypeError("network");
    return base(u, i);
  };
  const out = await drain(t.open({ fetch: flaky }));
  assert.deepEqual(out, t.plain);
});

test("404 says the file is gone and is not retried", async () => {
  const t = await setup(1000, { respond: () => new Response(null, { status: 404 }) });
  await assert.rejects(drain(t.open()), /expired or was deleted/);
  assert.equal(t.srv.calls.length, 1);
});

test("abort stops fetching", async () => {
  const t = await setup(CHUNK_SIZE * 6, { delay: 5 });
  const ac = new AbortController();
  const r = t.open({ signal: ac.signal }).getReader();
  await r.read();
  ac.abort();
  const seen = t.srv.calls.length;
  await assert.rejects(r.read(), (e) => e instanceof DownloadCancelled);
  await new Promise((x) => setTimeout(x, 40));
  assert.equal(t.srv.calls.length, seen);
});

test("contentDisposition: plain name", () => {
  assert.equal(contentDisposition("a.txt"), `attachment; filename="a.txt"; filename*=UTF-8''a.txt`);
});

test("contentDisposition: unicode name", () => {
  const h = contentDisposition("r\u00e9sum\u00e9 \u65e5\u672c.pdf");
  assert.match(h, /filename="r_sum_ __\.pdf"/);
  assert.ok(h.includes("filename*=UTF-8''r%C3%A9sum%C3%A9%20%E6%97%A5%E6%9C%AC.pdf"));
  assert.match(h, /^[\x20-\x7e]+$/);
});

test("contentDisposition: quotes and specials", () => {
  const h = contentDisposition(`a"b';c%d*(e).txt`);
  assert.ok(h.includes(`filename="a_b'_c_d*(e).txt"`));
  assert.ok(h.includes("filename*=UTF-8''a%22b%27%3Bc%25d%2A%28e%29.txt"));
});

test("contentDisposition: slashes and CR/LF are stripped", () => {
  const h = contentDisposition("..\\up/../x\r\ny\u0000.txt");
  assert.ok(!/[\r\n\0]/.test(h));
  assert.ok(!h.includes("/"));
  assert.match(h, /filename="\.\._up_\.\._xy\.txt"/);
});

test("contentDisposition: empty and dot names fall back", () => {
  for (const n of ["", "..", "\r\n"]) assert.match(contentDisposition(n), /filename="download"/);
});
