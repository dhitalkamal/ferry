import test from "node:test";
import assert from "node:assert/strict";
import { appendShared, joinShared, sharedIdFromSearch, withoutShared } from "../static/js/share.js";

const ID = "AbCdEfGhIjKlMnOpQrStUv";

test("shared id is read from the query", () => {
  assert.equal(sharedIdFromSearch(`?shared=${ID}`), ID);
  assert.equal(sharedIdFromSearch(`?x=1&shared=${ID}`), ID);
});
test("bad or missing ids are refused", () => {
  assert.equal(sharedIdFromSearch(""), null);
  assert.equal(sharedIdFromSearch("?shared="), null);
  assert.equal(sharedIdFromSearch("?shared=short"), null);
  assert.equal(sharedIdFromSearch("?shared=../../etc/passwd-aaaaaaaa"), null);
});
test("joinShared keeps each part once", () => {
  assert.equal(joinShared("T", "hello", "https://a.b"), "T\nhello\nhttps://a.b");
  assert.equal(joinShared("", "see https://a.b", "https://a.b"), "see https://a.b");
  assert.equal(joinShared(" ", "", ""), "");
});
test("appendShared", () => {
  assert.equal(appendShared("", "x"), "x");
  assert.equal(appendShared("  \n", "x"), "x");
  assert.equal(appendShared("old\n", "x"), "old\n\nx");
  assert.equal(appendShared("old", ""), "old");
});
test("withoutShared drops only the shared param", () => {
  assert.equal(withoutShared(`?shared=${ID}`), "");
  assert.equal(withoutShared(`?a=1&shared=${ID}`), "?a=1");
});
