import test from "node:test";
import assert from "node:assert/strict";
import { GoneSet, Latest, OfferGate, OfferQueue, UserError, decideIncoming, keyCandidates, nextTs, pendingFor } from "../static/js/races.js";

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

function gateAt() {
  const clock = { t: 1000 };
  return { clock, gate: new OfferGate(() => clock.t, 30000, 3000) };
}

test("a second request is ignored while an offer is outstanding", () => {
  const { gate } = gateAt();
  assert.equal(gate.tryStart("a"), true);
  assert.equal(gate.tryStart("b"), false);
  assert.equal(gate.tryStart("a"), false);
});

test("an offer with no reveal expires after 30 s, then 3 s of cooldown", () => {
  const { clock, gate } = gateAt();
  assert.equal(gate.tryStart("a"), true);
  clock.t += 29999;
  assert.equal(gate.tryStart("b"), false);
  clock.t += 1;
  assert.equal(gate.tryStart("b"), false);
  clock.t += 2999;
  assert.equal(gate.tryStart("b"), false);
  clock.t += 1;
  assert.equal(gate.tryStart("b"), true);
});

test("a revealed offer stays held until the user answers", () => {
  const { clock, gate } = gateAt();
  gate.tryStart("a");
  assert.equal(gate.reveal("b"), false);
  assert.equal(gate.reveal("a"), true);
  assert.equal(gate.reveal("a"), false);
  clock.t += 120000;
  assert.equal(gate.tryStart("b"), false);
  gate.approve();
  assert.equal(gate.tryStart("b"), true);
});

test("after a deny the next offer waits 3 s", () => {
  const { clock, gate } = gateAt();
  gate.tryStart("a");
  gate.reveal("a");
  gate.deny();
  assert.equal(gate.tryStart("b"), false);
  clock.t += 2999;
  assert.equal(gate.tryStart("b"), false);
  clock.t += 1;
  assert.equal(gate.tryStart("b"), true);
});

test("reset frees the gate at once", () => {
  const { gate } = gateAt();
  gate.tryStart("a");
  gate.deny();
  gate.reset();
  assert.equal(gate.tryStart("b"), true);
});

test("offer queue keeps 5 distinct senders in order", () => {
  const q = new OfferQueue(5);
  assert.equal(q.push("a", "pa"), true);
  assert.equal(q.push("a", "pa2"), false);
  for (const id of ["b", "c", "d", "e"]) assert.equal(q.push(id, "p" + id), true);
  assert.equal(q.push("f", "pf"), false);
  assert.deepEqual(q.next(), { from: "a", pub: "pa" });
  assert.equal(q.push("f", "pf"), true);
  // a sender that was already taken out is not queued again
  assert.equal(q.push("a", "pa"), false);
  assert.equal(q.size, 5);
});

test("pending text is only for its own room", () => {
  const p = { rid: "R1", text: "x", ts: 1 };
  assert.equal(pendingFor(p, "R1"), p);
  assert.equal(pendingFor(p, "R2"), null);
  assert.equal(pendingFor(null, "R1"), null);
});
