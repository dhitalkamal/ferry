import test from "node:test";
import assert from "node:assert/strict";
import { CHUNK_SIZE, SEALED_CHUNK, openChunk, sealedSize } from "../static/js/chunks.js";
import { decryptMeta, generateRoomKey } from "../static/js/crypto.js";
import { uploadFile } from "../static/js/uploader.js";
import { UserError } from "../static/js/races.js";

const RID = "AAAAAAAAAAAAAAAAAAAAAA";
const FID = "ffffffffffffffffffffff";
const noSleep = () => Promise.resolve();

const resp = (status, body) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status });

// in-memory server; hooks let a test inject failures
function fakeServer(opts = {}) {
  const s = {
    chunks: new Map(),
    created: null,
    deletes: 0,
    inflight: 0,
    maxInflight: 0,
    puts: 0,
    doneCalls: 0,
    createStatus: 201,
    failPut: opts.failPut ?? (() => null),
    doneStatuses: opts.doneStatuses ?? [],
    delay: opts.delay ?? 0,
    down: opts.down ?? (() => false), // true: every request fails with a network error
    sessionGone: false, // GET and PUT answer 404
    createDelay: opts.createDelay ?? 0,
    loseDoneReply: opts.loseDoneReply ?? false, // the first done is applied but its reply is lost
    committed: false,
    loseReply: new Set(opts.loseReply ?? []), // chunks stored whose first reply is lost
    lostOnce: false,
    createdCount: 0,
    putOkCount: new Map(),
  };
  s.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const path = String(url).replace(`/api/rooms/${RID}`, "");
    if (s.down()) throw new TypeError("network");
    if (method === "POST" && path === "/uploads") {
      s.createdCount++;
      if (s.createDelay) await new Promise((r) => setTimeout(r, s.createDelay));
      if (s.createStatus !== 201) return resp(s.createStatus);
      s.created = JSON.parse(init.body);
      return resp(201, { id: "u".repeat(22) });
    }
    let m = path.match(/^\/uploads\/u+\/chunks\/(\d+)$/);
    if (method === "PUT" && m) {
      const n = Number(m[1]);
      s.puts++;
      s.inflight++;
      s.maxInflight = Math.max(s.maxInflight, s.inflight);
      try {
        await new Promise((res, rej) => {
          const t = setTimeout(res, s.delay);
          init.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            rej(new DOMException("aborted", "AbortError"));
          });
        });
        if (s.down()) throw new TypeError("network");
        const f = s.failPut(n, s.puts);
        if (f === "net") throw new TypeError("network");
        if (f) return resp(f);
        if (s.sessionGone) return resp(404);
        s.putOkCount.set(n, (s.putOkCount.get(n) ?? 0) + 1);
        s.chunks.set(n, new Uint8Array(init.body));
        if (s.loseReply.delete(n)) {
          s.lostOnce = true;
          throw new TypeError("network");
        }
        return resp(204);
      } finally {
        s.inflight--;
      }
    }
    if (method === "GET" && /^\/uploads\/u+$/.test(path)) {
      if (s.sessionGone || s.committed) return resp(404);
      return resp(200, { have: [...s.chunks.keys()] });
    }
    if (method === "POST" && /\/done$/.test(path)) {
      s.doneCalls++;
      if (s.committed) return resp(404);
      if (s.loseDoneReply && s.doneCalls === 1) {
        s.committed = true;
        throw new TypeError("network");
      }
      const forced404 = s.doneStatuses[0] === 404 ? s.doneStatuses.shift() : null;
      if (forced404) return resp(404);
      const forced = s.doneStatuses.shift();
      if (forced === 409) {
        s.chunks.delete(1);
        return resp(409);
      }
      return resp(201, { id: "file1", expires: "2030-01-01T00:00:00Z" });
    }
    if (method === "DELETE") {
      s.deletes++;
      return resp(204);
    }
    return resp(404);
  };
  return s;
}

function pattern(n) {
  const a = new Uint8Array(n);
  for (let i = 0; i < n; i++) a[i] = (i * 31 + 7) & 255;
  return a;
}

const base = async (srv, file, extra = {}) => ({
  file,
  key: await generateRoomKey(),
  rid: RID,
  name: "a.bin",
  type: "application/octet-stream",
  fetch: srv.fetch,
  sleep: noSleep,
  fid: FID,
  ...extra,
});

test("a 3-chunk file arrives complete and every chunk decrypts", async () => {
  const srv = fakeServer();
  const data = pattern(2 * CHUNK_SIZE + 1000);
  const o = await base(srv, new Blob([data]));
  const out = await uploadFile(o);
  assert.equal(out.id, "file1");
  assert.equal(srv.created.size, sealedSize(data.length));
  assert.equal(srv.created.chunk, SEALED_CHUNK);
  const meta = await decryptMeta(o.key, RID, srv.created.meta);
  assert.equal(meta.v, 2);
  assert.equal(meta.chunk, CHUNK_SIZE);
  assert.equal(meta.size, data.length);
  let total = 0;
  for (let i = 0; i < 3; i++) {
    const sealed = srv.chunks.get(i);
    total += sealed.length;
    const plain = await openChunk(o.key, RID, FID, i, 3, sealed);
    assert.deepEqual(plain, data.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE));
  }
  assert.equal(total, sealedSize(data.length));
});

test("an empty file is one empty chunk", async () => {
  const srv = fakeServer();
  const o = await base(srv, new Blob([]));
  await uploadFile(o);
  assert.equal(srv.chunks.size, 1);
  assert.equal((await openChunk(o.key, RID, FID, 0, 1, srv.chunks.get(0))).length, 0);
});

test("never more than 3 PUTs in flight", async () => {
  const srv = fakeServer({ delay: 5 });
  await uploadFile(await base(srv, new Blob([pattern(7 * CHUNK_SIZE)])));
  assert.equal(srv.chunks.size, 7);
  assert.ok(srv.maxInflight <= 3 && srv.maxInflight >= 2, `peak ${srv.maxInflight}`);
});

test("a chunk that fails twice with 503 then succeeds", async () => {
  let fails = 0;
  const srv = fakeServer({ failPut: (n) => (n === 0 && fails++ < 2 ? 503 : null) });
  const states = [];
  await uploadFile(await base(srv, new Blob([pattern(CHUNK_SIZE + 5)]), { onProgress: (p) => states.push(p.state) }));
  assert.equal(srv.chunks.size, 2);
  assert.ok(states.includes("retrying"));
  assert.equal(states.at(-1), "finishing");
});

test("a network error then success", async () => {
  let fails = 0;
  const srv = fakeServer({ failPut: () => (fails++ < 1 ? "net" : null) });
  await uploadFile(await base(srv, new Blob([pattern(100)])));
  assert.equal(srv.chunks.size, 1);
});

test("six retries then a clear failure and the session is deleted", async () => {
  const srv = fakeServer({ failPut: () => 503 });
  await assert.rejects(uploadFile(await base(srv, new Blob([pattern(100)]))), UserError);
  assert.equal(srv.puts, 7);
  assert.equal(srv.deletes, 1);
});

test("a 404 on a chunk fails at once", async () => {
  const srv = fakeServer({ failPut: () => 404 });
  await assert.rejects(uploadFile(await base(srv, new Blob([pattern(100)]))), /lost on the server/);
  assert.equal(srv.puts, 1);
});

test("done answers 409 once: the missing chunk is resent", async () => {
  const srv = fakeServer({ doneStatuses: [409] });
  const out = await uploadFile(await base(srv, new Blob([pattern(2 * CHUNK_SIZE)])));
  assert.equal(out.id, "file1");
  assert.equal(srv.doneCalls, 2);
  assert.equal(srv.puts, 3);
});

test("abort mid-upload aborts requests and sends DELETE", async () => {
  const srv = fakeServer({ delay: 50 });
  const ac = new AbortController();
  const p = uploadFile(await base(srv, new Blob([pattern(6 * CHUNK_SIZE)]), { signal: ac.signal }));
  await new Promise((r) => setTimeout(r, 20));
  ac.abort();
  await assert.rejects(p, /cancelled/);
  assert.equal(srv.deletes, 1);
  assert.equal(srv.inflight, 0);
  assert.ok(srv.chunks.size < 6);
});

test("a 413 at create gives the over 10 GB message", async () => {
  const srv = fakeServer();
  srv.createStatus = 413;
  await assert.rejects(uploadFile(await base(srv, new Blob([pattern(10)]))), /over 10 GB/);
  assert.equal(srv.deletes, 0);
});

test("507, 429 and 404 at create map to clear messages", async () => {
  for (const [code, re] of [[507, /full/], [429, /too many uploads/], [404, /room is gone/]]) {
    const srv = fakeServer();
    srv.createStatus = code;
    await assert.rejects(uploadFile(await base(srv, new Blob([pattern(10)]))), re);
  }
});

test("the file is read slice by slice", async () => {
  const data = pattern(2 * CHUNK_SIZE + 10);
  const blob = new Blob([data]);
  const slices = [];
  let wholeRead = 0;
  const wrapped = {
    size: blob.size,
    slice(a, b) {
      slices.push(b - a);
      return blob.slice(a, b);
    },
    arrayBuffer() {
      wholeRead++;
      return blob.arrayBuffer();
    },
  };
  await uploadFile(await base(fakeServer(), wrapped));
  assert.equal(wholeRead, 0);
  assert.equal(slices.length, 3);
  assert.ok(slices.every((n) => n <= CHUNK_SIZE));
});

test("progress reports speed and eta from a moving window", async () => {
  let t = 0;
  const seen = [];
  const srv = fakeServer();
  await uploadFile(
    await base(srv, new Blob([pattern(3 * CHUNK_SIZE)]), {
      now: () => (t += 1000),
      onProgress: (p) => seen.push(p),
    }),
  );
  const mid = seen.find((p) => p.sent > 0 && p.sent < p.total && p.bytesPerSec > 0);
  assert.ok(mid && mid.etaSec > 0);
});

// ---- done reply lost ----

const FOUND = { id: "found-file", expires: "2030-01-01T00:00:00Z" };

test("a lost done reply: the retry gets 404 and findFile settles it as success", async () => {
  const srv = fakeServer({ loseDoneReply: true });
  const asked = [];
  const out = await uploadFile(
    await base(srv, new Blob([pattern(100)]), {
      findFile: async (fid) => {
        asked.push(fid);
        return FOUND;
      },
    }),
  );
  assert.deepEqual(out, FOUND);
  assert.deepEqual(asked, [FID]);
  assert.equal(srv.doneCalls, 2);
});

test("a lost done reply with no file found says the upload may not have finished", async () => {
  const srv = fakeServer({ loseDoneReply: true });
  await assert.rejects(
    uploadFile(await base(srv, new Blob([pattern(100)]), { findFile: async () => null })),
    /may not have finished; check the file list before sending it again/,
  );
});

test("without a findFile callback a retried 404 also says it may not have finished", async () => {
  const srv = fakeServer({ loseDoneReply: true });
  await assert.rejects(uploadFile(await base(srv, new Blob([pattern(100)]))), /may not have finished/);
});

test("a 404 on the first done attempt keeps the room-gone message and does not ask findFile", async () => {
  const srv = fakeServer({ doneStatuses: [404] });
  let asked = 0;
  await assert.rejects(
    uploadFile(await base(srv, new Blob([pattern(100)]), { findFile: async () => (asked++, FOUND) })),
    /the room is gone or the upload expired; try again/,
  );
  assert.equal(asked, 0);
});

// ---- long outage ----

function clockSleep() {
  const c = { t: 0, sleeps: [] };
  c.sleep = async (ms) => {
    c.sleeps.push(ms);
    c.t += ms;
  };
  return c;
}

test("an outage of 40 s: the upload waits, resumes and sends each chunk once", async () => {
  const c = clockSleep();
  const srv = fakeServer({ delay: 1, down: () => srv.chunks.size >= 3 && c.t < 40_000 });
  const states = [];
  const out = await uploadFile(
    await base(srv, new Blob([pattern(8 * CHUNK_SIZE)]), { sleep: c.sleep, onProgress: (p) => states.push(p.state) }),
  );
  assert.equal(out.id, "file1");
  assert.ok(states.includes("offline"), "no offline state was reported");
  assert.equal(srv.chunks.size, 8);
  for (let i = 0; i < 8; i++) assert.equal(srv.putOkCount.get(i), 1, `chunk ${i} was stored ${srv.putOkCount.get(i)} times`);
  assert.equal(states.at(-1), "finishing");
  assert.ok(c.sleeps.includes(15_000));
});

test("after an outage a chunk the server stored but never acknowledged is not sent again", async () => {
  const c = clockSleep();
  const srv = fakeServer({ loseReply: [1], down: () => srv.lostOnce && c.t < 40_000 });
  await uploadFile(await base(srv, new Blob([pattern(3 * CHUNK_SIZE)]), { sleep: c.sleep }));
  for (let i = 0; i < 3; i++) assert.equal(srv.putOkCount.get(i), 1, `chunk ${i} was stored ${srv.putOkCount.get(i)} times`);
});

test("a session that is gone after the outage gives the expired-offline message", async () => {
  const c = clockSleep();
  const srv = fakeServer({
    delay: 1,
    down: () => {
      if (c.t >= 40_000) srv.sessionGone = true;
      return srv.chunks.size >= 2 && c.t < 40_000;
    },
  });
  await assert.rejects(
    uploadFile(await base(srv, new Blob([pattern(6 * CHUNK_SIZE)]), { sleep: c.sleep })),
    /the upload expired while offline; send it again/,
  );
});

test("an outage that never ends fails after 10 minutes of waiting", async () => {
  const c = clockSleep();
  const srv = fakeServer({ down: () => srv.createdCount > 0 });
  await assert.rejects(uploadFile(await base(srv, new Blob([pattern(100)]), { sleep: c.sleep })), /could not reach the server/);
  const waited = c.sleeps.filter((ms) => ms === 15_000).length;
  assert.ok(waited >= 40, `waited ${waited} times`);
  assert.ok(c.t >= 10 * 60 * 1000);
});

test("cancel works while waiting for the network", async () => {
  let n = 0;
  const hang = (ms) => (n++ < 6 ? Promise.resolve() : new Promise(() => {}));
  const srv = fakeServer({ down: () => srv.createdCount > 0 });
  const ac = new AbortController();
  const states = [];
  const p = uploadFile(await base(srv, new Blob([pattern(100)]), { sleep: hang, signal: ac.signal, onProgress: (x) => states.push(x.state) }));
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(states.includes("offline"));
  ac.abort();
  await assert.rejects(p, /cancelled/);
});

// ---- abort while the session is being created ----

test("an abort after POST /uploads was sent still deletes the session the server made", async () => {
  const srv = fakeServer({ createDelay: 60 });
  const ac = new AbortController();
  const p = uploadFile(await base(srv, new Blob([pattern(100)]), { signal: ac.signal }));
  await new Promise((r) => setTimeout(r, 15));
  ac.abort();
  await assert.rejects(p, /cancelled/);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(srv.createdCount, 1);
  assert.equal(srv.deletes, 1);
});

// ---- lazy reads ----

test("with every PUT held, no more than 3 slices have been read", async () => {
  const data = pattern(8 * CHUNK_SIZE);
  const blob = new Blob([data]);
  let sliced = 0;
  const wrapped = {
    size: blob.size,
    slice(a, b) {
      sliced++;
      return blob.slice(a, b);
    },
  };
  const held = [];
  const fetchHold = async (url, init = {}) => {
    const method = init.method ?? "GET";
    if (method === "POST" && String(url).endsWith("/uploads")) return resp(201, { id: "u".repeat(22) });
    if (method === "PUT") return new Promise((res) => held.push(() => res(resp(204))));
    if (method === "POST") return resp(201, { id: "file1", expires: "2030-01-01T00:00:00Z" });
    return resp(204);
  };
  const o = await base(fakeServer(), wrapped, { fetch: fetchHold });
  const p = uploadFile(o);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(held.length, 3, "three PUTs should be pending");
  assert.equal(sliced, 3, `${sliced} slices were read while only 3 chunks can be in flight`);
  while (held.length) {
    held.shift()();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(sliced <= 3 + (8 - held.length), "slices read ran ahead of the sends");
  }
  await p;
  assert.equal(sliced, 8);
});
