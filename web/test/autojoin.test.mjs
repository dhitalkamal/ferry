import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AutoJoinLimiter,
  JoinWatch,
  SETTLE_MS,
  acceptAuto,
  decide,
  readAsk,
  writeAsk,
} from "../static/js/autojoin.js";

const clock = (t = 0) => {
  const c = { t, now: () => c.t };
  return c;
};

test("decide: only a request the server marks as by address joins automatically, and only with ask off", () => {
  for (const net of [true, false]) {
    for (const ask of [false, true]) {
      const lim = new AutoJoinLimiter(clock(100000).now);
      assert.equal(decide(net, ask, lim), net && !ask ? "auto" : "ask", `net=${net} ask=${ask}`);
    }
  }
});

test("decide: the limiter allows one automatic join per 10 s, then asks", () => {
  const c = clock(100000);
  const lim = new AutoJoinLimiter(c.now);
  assert.equal(decide(true, false, lim), "auto");
  assert.equal(decide(true, false, lim), "ask");
  c.t += 9999;
  assert.equal(decide(true, false, lim), "ask");
  c.t += 1;
  assert.equal(decide(true, false, lim), "auto");
});

test("decide: an ask answer does not use up the limiter", () => {
  const c = clock(100000);
  const lim = new AutoJoinLimiter(c.now);
  assert.equal(decide(false, false, lim), "ask");
  assert.equal(decide(true, true, lim), "ask");
  assert.equal(decide(true, false, lim), "auto");
});

test("acceptAuto: only a plain network-room request skips the code compare", () => {
  assert.equal(acceptAuto({ linked: false, joiningCode: false, hasHome: false }), true);
  assert.equal(acceptAuto({ linked: true, joiningCode: false, hasHome: false }), false);
  assert.equal(acceptAuto({ linked: false, joiningCode: true, hasHome: false }), false);
  assert.equal(acceptAuto({ linked: false, joiningCode: false, hasHome: true }), false);
});

test("JoinWatch: devices already in while settling are not announced", () => {
  const c = clock(0);
  const w = new JoinWatch(c.now);
  assert.equal(w.isNew("c1", "Mac"), false, "before the key: nothing is new");
  w.keyed();
  c.t += 1000;
  assert.equal(w.isNew("c2", "iPhone"), false, "settling");
  c.t += SETTLE_MS;
  assert.equal(w.isNew("c9", "iPhone"), false, "a reconnect: new id, known name");
  assert.equal(w.isNew("c3", "Pixel"), true, "a new device after settling");
  assert.equal(w.isNew("c3", "Pixel"), false, "announced once");
  assert.equal(w.isNew("c4", ""), false);
});

test("JoinWatch: a device that renames itself has not joined", () => {
  const c = clock(0);
  const w = new JoinWatch(c.now);
  w.keyed();
  assert.equal(w.isNew("c1", "iPhone"), false, "already in while settling");
  c.t += SETTLE_MS;
  assert.equal(w.isNew("c1", "Sam's phone"), false, "same id, new name");
  assert.equal(w.isNew("c2", "Sam's phone"), false, "and that name is known after a reconnect");
});

test("JoinWatch: reset forgets names and waits for the next key", () => {
  const c = clock(0);
  const w = new JoinWatch(c.now);
  w.keyed();
  c.t += SETTLE_MS;
  assert.equal(w.isNew("c1", "Pixel"), true);
  w.reset();
  c.t += SETTLE_MS;
  assert.equal(w.isNew("c2", "Pixel"), false, "no key yet after reset");
  w.keyed();
  c.t += SETTLE_MS;
  assert.equal(w.isNew("c3", "iPad"), true);
});

test("ask setting: read and write, off by default, storage errors tolerated", () => {
  const m = new Map();
  const store = {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, v),
    removeItem: (k) => m.delete(k),
  };
  assert.equal(readAsk(store), false);
  writeAsk(store, true);
  assert.equal(readAsk(store), true);
  writeAsk(store, false);
  assert.equal(readAsk(store), false);
  const broken = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
    removeItem: () => {
      throw new Error("denied");
    },
  };
  assert.equal(readAsk(broken), false);
  assert.doesNotThrow(() => writeAsk(broken, true));
});
