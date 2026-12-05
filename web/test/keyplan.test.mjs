import test from "node:test";
import assert from "node:assert/strict";
import { decide } from "../static/js/keyplan.js";

const base = { hasKey: false, keyLoaded: true, peersKnown: true, peers: 1, requesting: false };

test("peers unknown waits", () => {
  assert.equal(decide({ ...base, peersKnown: false }), "wait");
});
test("stored key check pending waits", () => {
  assert.equal(decide({ ...base, keyLoaded: false }), "wait");
});
test("alone generates", () => {
  assert.equal(decide(base), "generate");
});
test("two or more peers and no key requests", () => {
  assert.equal(decide({ ...base, peers: 2 }), "request");
  assert.equal(decide({ ...base, peers: 5 }), "request");
});
test("has key does nothing", () => {
  assert.equal(decide({ ...base, hasKey: true, peers: 3 }), "none");
});
test("already requesting does nothing", () => {
  assert.equal(decide({ ...base, peers: 3, requesting: true }), "none");
});
