import test from "node:test";
import assert from "node:assert/strict";
import { GateLease, GoneSet, Latest, Limiter, withinCap, OfferGate, OfferQueue, UserError, decideIncoming, keyCandidates, nextTs, pendingFor } from "../static/js/races.js";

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

test("key candidates: the home key is last and not repeated", () => {
  assert.deepEqual(keyCandidates(null, null, "h"), ["h"]);
  assert.deepEqual(keyCandidates("s", null, "h"), ["s", "h"]);
  assert.deepEqual(keyCandidates("s", "l", "s"), ["s", "l"]);
});

test("two holders share one offer gate", () => {
  let t = 0;
  const gate = new OfferGate(() => t);
  const main = new GateLease(gate, "main");
  const disc = new GateLease(gate, "disc");
  assert.equal(main.tryStart("x"), true);
  assert.equal(disc.tryStart("x"), false); // same client id on the other socket still waits
  assert.equal(disc.tryStart("y"), false);
  disc.reset(); // not the holder: must not free the main offer
  assert.equal(disc.tryStart("y"), false);
  assert.equal(disc.reveal("x"), false);
  assert.equal(main.reveal("x"), true);
  main.approve();
  assert.equal(disc.tryStart("y"), true);
  assert.equal(main.tryStart("z"), false);
  disc.reset();
  assert.equal(main.tryStart("z"), true);
});

test("a stale holder cannot release a newer offer", () => {
  let t = 0;
  const gate = new OfferGate(() => t, 1000, 0);
  const a = new GateLease(gate, "a");
  const b = new GateLease(gate, "b");
  assert.equal(a.tryStart("x"), true);
  t = 2000; // a's offer expired
  assert.equal(b.tryStart("y"), true);
  a.reset();
  assert.equal(a.tryStart("q"), false); // b still holds it
});

test("limiter runs at most n jobs at once, in order", async () => {
  const l = new Limiter(2);
  let now = 0;
  let peak = 0;
  const order = [];
  const gates = [];
  const job = (i) =>
    l.run(async () => {
      now++;
      peak = Math.max(peak, now);
      order.push(i);
      await new Promise((go) => gates.push(go));
      now--;
    });
  const all = [0, 1, 2, 3].map(job);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(order, [0, 1]);
  gates.shift()();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(order, [0, 1, 2]);
  while (gates.length || order.length < 4) {
    gates.shift()?.();
    await new Promise((r) => setTimeout(r, 5));
  }
  await Promise.all(all);
  assert.equal(peak, 2);
});

test("withinCap checks the header and the received length", () => {
  assert.equal(withinCap("100", null, 100), true);
  assert.equal(withinCap("101", null, 100), false);
  assert.equal(withinCap(null, 101, 100), false);
  assert.equal(withinCap(null, 100, 100), true);
  assert.equal(withinCap("abc", null, 100), false);
  assert.equal(withinCap(null, null, 100), true);
});
