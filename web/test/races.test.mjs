import test from "node:test";
import assert from "node:assert/strict";
import { GoneSet, Latest, UserError, decideIncoming, keyCandidates, nextTs } from "../static/js/races.js";

test("incoming older than last taken is stale", () => {
  assert.equal(decideIncoming(10, 10, null), "stale");
  assert.equal(decideIncoming(10, 5, null), "stale");
});
test("incoming newer with no pending edit applies", () => {
  assert.equal(decideIncoming(10, 11, null), "apply");
});
test("incoming older than an unsent edit keeps the local text", () => {
  assert.equal(decideIncoming(10, 12, 15), "keep-local");
  assert.equal(decideIncoming(10, 15, 15), "keep-local");
});
test("incoming newer than an unsent edit applies", () => {
  assert.equal(decideIncoming(10, 16, 15), "apply");
});
test("nextTs is after the clock and after anything seen", () => {
  assert.equal(nextTs(100, 50), 100);
  assert.equal(nextTs(100, 100), 101);
  assert.equal(nextTs(100, 200), 201);
});

test("gone id is remembered, then expires", () => {
  const g = new GoneSet(60_000);
  g.add("a", 1000);
  assert.equal(g.has("a", 1000), true);
  assert.equal(g.has("a", 60_999), true);
  assert.equal(g.has("a", 61_000), false);
  assert.equal(g.has("a", 61_001), false);
  assert.equal(g.has("b", 1000), false);
});
test("gone set prunes old ids on add and clears", () => {
  const g = new GoneSet(100);
  g.add("a", 0);
  g.add("b", 500);
  assert.equal(g.size, 1);
  g.clear();
  assert.equal(g.has("b", 500), false);
});

test("only the newest token is valid", () => {
  const l = new Latest();
  const a = l.next();
  const b = l.next();
  assert.equal(l.valid(a), false);
  assert.equal(l.valid(b), true);
  l.cancel();
  assert.equal(l.valid(b), false);
});

test("key candidates: stored first, then link, no blanks or repeats", () => {
  assert.deepEqual(keyCandidates("s", "l"), ["s", "l"]);
  assert.deepEqual(keyCandidates("s", "s"), ["s"]);
  assert.deepEqual(keyCandidates(null, "l"), ["l"]);
  assert.deepEqual(keyCandidates("", ""), []);
});

test("user error is an Error with its message", () => {
  const e = new UserError("x");
  assert.equal(e instanceof Error, true);
  assert.equal(e.message, "x");
});
