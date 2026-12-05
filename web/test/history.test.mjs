import test from "node:test";
import assert from "node:assert/strict";
import { MAX_BYTES, MAX_ITEMS, addHistory, firstLine, loadHistory, parseHistory, saveHistory } from "../static/js/history.js";

test("add puts the newest first and keeps the time", () => {
  let l = addHistory([], "one", 1);
  l = addHistory(l, "two", 2);
  assert.deepEqual(l, [
    { t: "two", at: 2 },
    { t: "one", at: 1 },
  ]);
});

test("a repeated text moves to the top, once", () => {
  let l = addHistory([], "a", 1);
  l = addHistory(l, "b", 2);
  l = addHistory(l, "a", 3);
  assert.deepEqual(l.map((i) => i.t), ["a", "b"]);
  assert.equal(l[0].at, 3);
});

test("blank text is not kept", () => {
  assert.deepEqual(addHistory([], "  \n ", 1), []);
  assert.deepEqual(addHistory([], "", 1), []);
});

test("only the last 10 are kept", () => {
  let l = [];
  for (let i = 0; i < 15; i++) l = addHistory(l, `t${i}`, i);
  assert.equal(l.length, MAX_ITEMS);
  assert.equal(l[0].t, "t14");
  assert.equal(l[9].t, "t5");
});

test("the total size cap drops the oldest first", () => {
  const big = (c) => c.repeat(60 * 1024);
  let l = [];
  for (const c of ["a", "b", "c", "d"]) l = addHistory(l, big(c), 1);
  const total = l.reduce((n, i) => n + new TextEncoder().encode(i.t).length, 0);
  assert.ok(total <= MAX_BYTES);
  assert.deepEqual(l.map((i) => i.t[0]), ["d", "c", "b"]);
});

test("size counts bytes, not characters", () => {
  const wide = "\u00e9".repeat(60 * 1024); // 2 bytes each
  let l = addHistory([], wide, 1);
  l = addHistory(l, wide + "x", 2);
  assert.equal(l.length, 1);
});

test("save and load round trip; bad data gives an empty list", () => {
  const m = new Map();
  const s = {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    length: 0,
    key: () => null,
  };
  const l = addHistory(addHistory([], "x", 1), "y", 2);
  const A = "a".repeat(22);
  const B = "b".repeat(22);
  saveHistory(s, A, l);
  assert.deepEqual(loadHistory(s, A), l);
  assert.deepEqual(loadHistory(s, B), []); // another room sees nothing
  assert.ok(m.has(`ferry:history:${A}`));
  saveHistory(s, A, []);
  assert.deepEqual(loadHistory(s, A), []);
  assert.deepEqual(parseHistory("{"), []);
  assert.deepEqual(parseHistory('{"a":1}'), []);
  assert.deepEqual(parseHistory('[{"t":1,"at":2},{"t":"ok","at":3}]'), [{ t: "ok", at: 3 }]);
});

test("a stored list that is too long is cut when loaded", () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ t: `t${i}`, at: 100 - i }));
  assert.equal(parseHistory(JSON.stringify(many)).length, MAX_ITEMS);
});

test("firstLine", () => {
  assert.equal(firstLine("\n\n  hello\nworld"), "hello");
  assert.equal(firstLine("x".repeat(100), 10), "xxxxxxxxxx...");
  assert.equal(firstLine(""), "");
});
