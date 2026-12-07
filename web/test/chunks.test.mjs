import test from "node:test";
import assert from "node:assert/strict";
import {
  CHUNK_SIZE,
  CHUNK_OVERHEAD,
  SEALED_CHUNK,
  MAX_FILE_BYTES,
  chunkAad,
  chunkCount,
  openChunk,
  plainRange,
  sealChunk,
  sealedRange,
  sealedSize,
} from "../static/js/chunks.js";
import { generateRoomKey, isChunked } from "../static/js/crypto.js";

const RID = "AAAAAAAAAAAAAAAAAAAAAA";
const FID = "ffffffffffffffffffffff";
const pattern = (n) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + 7) & 255;
  return b;
};

test("constants and aad", () => {
  assert.equal(CHUNK_SIZE, 8388608);
  assert.equal(SEALED_CHUNK, CHUNK_SIZE + CHUNK_OVERHEAD);
  assert.equal(chunkAad("r", "f", 2, true), "r:file:f:2:1");
  assert.equal(chunkAad("r", "f", 0, false), "r:file:f:0:0");
});

test("chunk counts and ranges", () => {
  assert.equal(chunkCount(0), 1);
  assert.equal(chunkCount(CHUNK_SIZE), 1);
  assert.equal(chunkCount(CHUNK_SIZE + 1), 2);
  assert.deepEqual(plainRange(CHUNK_SIZE + 1, 1), { start: CHUNK_SIZE, end: CHUNK_SIZE + 1 });
  assert.deepEqual(sealedRange(CHUNK_SIZE + 1, 1), { start: SEALED_CHUNK, end: SEALED_CHUNK + 1 + 28 });
  assert.deepEqual(sealedRange(0, 0), { start: 0, end: 28 });
  assert.throws(() => plainRange(10, 1));
  assert.throws(() => sealedRange(10, -1));
});

for (const size of [0, 1, CHUNK_SIZE - 1, CHUNK_SIZE, CHUNK_SIZE + 1, 3 * CHUNK_SIZE + 5]) {
  test(`round trip size ${size}`, async () => {
    const key = await generateRoomKey();
    const data = pattern(size);
    const count = chunkCount(size);
    const parts = [];
    for (let i = 0; i < count; i++) {
      const { start, end } = plainRange(size, i);
      const sealed = await sealChunk(key, RID, FID, i, count, data.slice(start, end));
      const r = sealedRange(size, i);
      assert.equal(sealed.length, r.end - r.start);
      parts.push(sealed);
    }
    assert.equal(parts.reduce((n, p) => n + p.length, 0), sealedSize(size));
    assert.equal(sealedSize(size), size + 28 * count);
    const out = new Uint8Array(size);
    for (let i = 0; i < count; i++) {
      const plain = await openChunk(key, RID, FID, i, count, parts[i]);
      out.set(plain, plainRange(size, i).start);
    }
    assert.deepEqual(out, data);
  });
}

test("tampering is rejected", async () => {
  const key = await generateRoomKey();
  const size = 3 * CHUNK_SIZE + 5;
  const count = chunkCount(size);
  const full = pattern(CHUNK_SIZE);
  const c0 = await sealChunk(key, RID, FID, 0, count, full);
  const c1 = await sealChunk(key, RID, FID, 1, count, full);
  await openChunk(key, RID, FID, 0, count, c0);

  await assert.rejects(openChunk(key, RID, FID, 1, count, c0), "swapped position");
  await assert.rejects(openChunk(key, RID, FID, 0, count, c1), "swapped position back");
  await assert.rejects(openChunk(key, RID, FID, 0, 1, c0), "non-last opened as last");
  await assert.rejects(openChunk(key, RID, FID, 0, 1, c1), "truncation");
  await assert.rejects(openChunk(key, RID, "gggggggggggggggggggggg", 0, count, c0), "other fid");
  await assert.rejects(openChunk(key, "BBBBBBBBBBBBBBBBBBBBBB", FID, 0, count, c0), "other rid");
  await assert.rejects(openChunk(await generateRoomKey(), RID, FID, 0, count, c0), "other key");

  const flipped = c0.slice();
  flipped[100] ^= 1;
  await assert.rejects(openChunk(key, RID, FID, 0, count, flipped), "flipped byte");

  await assert.rejects(openChunk(key, RID, FID, 0, count, c0.slice(0, c0.length - 1)), "short");
  await assert.rejects(openChunk(key, RID, FID, 0, count, new Uint8Array(SEALED_CHUNK + 1)), "long");
  await assert.rejects(openChunk(key, RID, FID, 0, count, new Uint8Array(10)), "tiny");
  await assert.rejects(openChunk(key, RID, FID, count, count, c0), "index out of range");
  await assert.rejects(openChunk(key, RID, FID, -1, count, c0), "negative index");
});

test("last chunk opens only as last", async () => {
  const key = await generateRoomKey();
  const last = await sealChunk(key, RID, FID, 1, 2, pattern(5));
  assert.equal((await openChunk(key, RID, FID, 1, 2, last)).length, 5);
  await assert.rejects(openChunk(key, RID, FID, 1, 3, last));
});

test("input validation", async () => {
  for (const bad of [-1, 1.5, NaN, Infinity, MAX_FILE_BYTES + 1, Number.MAX_SAFE_INTEGER + 2]) {
    assert.throws(() => chunkCount(bad), /file size|10 GiB/);
    assert.throws(() => sealedSize(bad));
  }
  assert.equal(chunkCount(MAX_FILE_BYTES), 1280);
  const key = await generateRoomKey();
  await assert.rejects(sealChunk(key, RID, FID, 1, 1, new Uint8Array(1)));
  await assert.rejects(sealChunk(key, RID, FID, 0, 0, new Uint8Array(1)));
  await assert.rejects(sealChunk(key, RID, FID, 0, 1, new Uint8Array(CHUNK_SIZE + 1)));
});

test("isChunked", () => {
  const base = { fid: "f", name: "n", type: "t", size: 1 };
  assert.equal(isChunked({ ...base, v: 2, chunk: CHUNK_SIZE }), true);
  assert.equal(isChunked(base), false);
  assert.equal(isChunked({ ...base, v: 1, chunk: CHUNK_SIZE }), false);
  assert.equal(isChunked({ ...base, v: 2 }), false);
  assert.equal(isChunked({ ...base, v: 2, chunk: 1024 }), false);
});

// these check the explicit length tests in openChunk by their message: without
// them the same inputs would still fail, but inside decrypt with another error
test("openChunk names a bad length before it tries to decrypt", async () => {
  const { generateRoomKey } = await import("../static/js/crypto.js");
  const key = await generateRoomKey();
  const RID = "AAAAAAAAAAAAAAAAAAAAAA";
  const FID = "ffffffffffffffffffffff";
  const bad = /bad length/;
  await assert.rejects(openChunk(key, RID, FID, 0, 1, new Uint8Array(CHUNK_OVERHEAD - 1)), bad);
  await assert.rejects(openChunk(key, RID, FID, 0, 1, new Uint8Array(SEALED_CHUNK + 1)), bad);
  // a chunk that is not the last must be full size
  await assert.rejects(openChunk(key, RID, FID, 0, 3, new Uint8Array(SEALED_CHUNK - 1)), bad);
  await assert.rejects(openChunk(key, RID, FID, 1, 3, new Uint8Array(CHUNK_OVERHEAD)), bad);
});

test("openChunk accepts the exact lengths a valid chunk has", async () => {
  const { generateRoomKey } = await import("../static/js/crypto.js");
  const key = await generateRoomKey();
  const RID = "AAAAAAAAAAAAAAAAAAAAAA";
  const FID = "ffffffffffffffffffffff";
  const empty = await sealChunk(key, RID, FID, 0, 1, new Uint8Array(0));
  assert.equal(empty.length, CHUNK_OVERHEAD);
  assert.equal((await openChunk(key, RID, FID, 0, 1, empty)).length, 0);
});
