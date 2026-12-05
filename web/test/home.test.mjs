import test from "node:test";
import assert from "node:assert/strict";
import {
  HISTORY_KEY,
  acceptGrant,
  historyKey,
  HOME_KEY,
  buildGrantPayload,
  forgetAll,
  loadHome,
  openOnLoad,
  parseGrantPayload,
  parseHome,
  saveHome,
} from "../static/js/home.js";
import { b64uDecode, b64uEncode, exportRoomKey, generateRoomKey, makeGrant, makeRequest, openGrant } from "../static/js/crypto.js";

const RID = "AAAAAAAAAAAAAAAAAAAAAA";
const RID2 = "BBBBBBBBBBBBBBBBBBBBBB";
const KEY = "k".repeat(43);

function fakeStore(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    get length() {
      return m.size;
    },
    key: (i) => Array.from(m.keys())[i] ?? null,
    keys: () => Array.from(m.keys()),
  };
}

test("home saves and loads", () => {
  const s = fakeStore();
  assert.equal(loadHome(s), null);
  assert.equal(saveHome(s, { rid: RID, key: KEY }), true);
  assert.deepEqual(loadHome(s), { rid: RID, key: KEY });
  saveHome(s, { rid: RID2, key: KEY });
  assert.equal(loadHome(s).rid, RID2, "the last one wins");
});

test("a bad stored home is ignored", () => {
  assert.equal(parseHome("not json"), null);
  assert.equal(parseHome(JSON.stringify({ rid: "short", key: KEY })), null);
  assert.equal(parseHome(JSON.stringify({ rid: RID, key: "short" })), null);
  assert.equal(parseHome(JSON.stringify({ rid: RID })), null);
  assert.equal(parseHome(null), null);
});

test("saveHome reports a blocked store", () => {
  const s = fakeStore();
  s.setItem = () => {
    throw new Error("quota");
  };
  assert.equal(saveHome(s, { rid: RID, key: KEY }), false);
});

test("forget removes home, room keys and history only", () => {
  const s = fakeStore({
    [HOME_KEY]: "x",
    [HISTORY_KEY]: "[]",
    [historyKey(RID)]: "[]",
    [historyKey(RID2)]: "[]",
    [`ferry:key:${RID}`]: KEY,
    [`ferry:key:${RID2}`]: KEY,
    "ferry:name": "Mac",
  });
  forgetAll(s);
  assert.deepEqual(s.keys(), ["ferry:name"]);
});

test("grant payload: key only stays the raw 32 bytes", () => {
  const raw = new Uint8Array(32).fill(7);
  const bytes = buildGrantPayload(raw, b64uEncode(raw));
  assert.equal(bytes.length, 32);
  const p = parseGrantPayload(bytes, b64uDecode);
  assert.deepEqual(Array.from(p.raw), Array.from(raw));
  assert.equal(p.home, undefined);
});

test("grant payload: {k, r} builds and parses", () => {
  const raw = new Uint8Array(32).fill(9);
  const bytes = buildGrantPayload(raw, b64uEncode(raw), RID);
  const o = JSON.parse(new TextDecoder().decode(bytes));
  assert.deepEqual(o, { k: b64uEncode(raw), r: RID });
  const p = parseGrantPayload(bytes, b64uDecode);
  assert.deepEqual(Array.from(p.raw), Array.from(raw));
  assert.equal(p.home, RID);
});

test("grant payload: bad input is refused", () => {
  const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
  const k = b64uEncode(new Uint8Array(32));
  assert.throws(() => parseGrantPayload(enc({ k, r: "short" }), b64uDecode));
  assert.throws(() => parseGrantPayload(enc({ k: b64uEncode(new Uint8Array(5)), r: RID }), b64uDecode));
  assert.throws(() => parseGrantPayload(enc({ r: RID }), b64uDecode));
  assert.throws(() => parseGrantPayload(new Uint8Array(10), b64uDecode));
});

test("a sealed grant carries the home room, and the old form still opens", async () => {
  const roomKey = await generateRoomKey();
  for (const home of [undefined, RID2]) {
    const R = await makeRequest();
    const A = await makeRequest();
    const g = await makeGrant(roomKey, RID, R.pub, A, home);
    const opened = await openGrant(R, RID, A.pub, g.data);
    assert.equal(await exportRoomKey(opened.key), await exportRoomKey(roomKey));
    assert.equal(opened.home, home);
    assert.equal(opened.code, g.code);
  }
});

test("openOnLoad: link, code, home, none", () => {
  const home = { rid: RID, key: KEY };
  assert.deepEqual(openOnLoad({ home: null, hash: null, code: null }), { kind: "none" });
  assert.deepEqual(openOnLoad({ home, hash: null, code: null }), { kind: "home", rid: RID, key: KEY });
  assert.deepEqual(openOnLoad({ home: null, hash: { rid: RID2, k: KEY }, code: null }), { kind: "link", rid: RID2, k: KEY, confirm: false });
  assert.deepEqual(openOnLoad({ home, hash: { rid: RID2, k: KEY }, code: null }), { kind: "link", rid: RID2, k: KEY, confirm: true });
  assert.deepEqual(openOnLoad({ home, hash: { rid: RID, k: "" }, code: null }), { kind: "link", rid: RID, k: "", confirm: false });
  assert.deepEqual(openOnLoad({ home, hash: null, code: "ABCD-2345" }), { kind: "code", code: "ABCD-2345" });
  assert.equal(openOnLoad({ home, hash: { rid: RID2, k: KEY }, code: "ABCD-2345" }).kind, "link");
});

test("forget removes the per-room history of every room", () => {
  const s = fakeStore({ [historyKey(RID)]: "[]", [historyKey(RID2)]: "[]", "ferry:name": "Mac" });
  forgetAll(s);
  assert.deepEqual(s.keys(), ["ferry:name"]);
});

test("grant accept: same room or no room is always fine", () => {
  assert.equal(acceptGrant({ fromNetwork: false, rid: RID }), "accept");
  assert.equal(acceptGrant({ fromNetwork: false, rid: RID, grantHome: RID }), "accept");
  assert.equal(acceptGrant({ fromNetwork: true, rid: RID, grantHome: RID }), "accept");
});

test("grant accept: another room moves us only from the network room", () => {
  assert.equal(acceptGrant({ fromNetwork: true, rid: RID, grantHome: RID2 }), "move");
  assert.equal(acceptGrant({ fromNetwork: false, rid: RID, grantHome: RID2 }), "reject");
});
