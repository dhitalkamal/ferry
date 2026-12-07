import test from "node:test";
import assert from "node:assert/strict";
import { CHUNK_SIZE, CHUNK_OVERHEAD } from "../static/js/chunks.js";
import { MAX_THUMB_BYTES, thumbEligible } from "../static/js/thumb.js";

test("the thumbnail limit is one chunk, so a thumbnail is always one sealed chunk", () => {
  assert.equal(MAX_THUMB_BYTES, CHUNK_SIZE);
});

test("an image of exactly one chunk gets a thumbnail", () => {
  assert.equal(thumbEligible("image/png", CHUNK_SIZE, CHUNK_SIZE + CHUNK_OVERHEAD), true);
});

test("an image of 10 MiB is over the limit now", () => {
  assert.equal(thumbEligible("image/png", 10 * 1024 * 1024, 10 * 1024 * 1024 + 2 * CHUNK_OVERHEAD), false);
});

test("one byte over a chunk is refused", () => {
  assert.equal(thumbEligible("image/jpeg", CHUNK_SIZE + 1, CHUNK_SIZE + 1 + 2 * CHUNK_OVERHEAD), false);
});

test("a stored size larger than one sealed chunk is refused whatever the metadata says", () => {
  assert.equal(thumbEligible("image/png", 1000, CHUNK_SIZE + CHUNK_OVERHEAD + 1), false);
});

test("only images get thumbnails", () => {
  assert.equal(thumbEligible("application/pdf", 1000, 1028), false);
});
