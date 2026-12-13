import test from "node:test";
import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { b64uEncode, encryptBytes, generateRoomKey } from "../static/js/crypto.js";
import { DownloadCancelled } from "../static/js/downloader.js";
import {
  ENC_KEY,
  LOCAL_KEY,
  LocalUnreachable,
  Paced,
  UploadGate,
  mergeRemote,
  MAX_ANNOUNCE,
  MAX_HELD,
  addCapped,
  announceAad,
  dropSender,
  localSource,
  openAnnounce,
  openGone,
  readEnc,
  readLocal,
  route,
  sealAnnounce,
  sealGone,
  shouldFallback,
  writeEnc,
  writeLocal,
} from "../static/js/localplan.js";
import { UserError } from "../static/js/races.js";
import { openSignal, sealSignal } from "../static/js/rtcsignal.js";

const RID = "AAAAAAAAAAAAAAAAAAAAAA";
const FID = "ffffffffffffffffffffff";
const FROM = "c1";
const ann = (o = {}) => ({ fid: FID, name: "a.txt", type: "text/plain", size: 12, enc: true, ts: 5, ...o });
const store = (init = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
};

test("route: local only with the setting on, key ready and another device", () => {
  for (const local of [true, false]) {
    for (const keyReady of [true, false]) {
      for (const peers of [0, 1, 2, 5]) {
        const want = local && keyReady && peers > 1 ? "local" : "server";
        assert.equal(route({ local, peers, keyReady }), want, `${local} ${keyReady} ${peers}`);
      }
    }
  }
});

test("settings: both default to on, bad values count as on, a stored 0 is off", () => {
  assert.equal(readLocal(store()), true);
  assert.equal(readEnc(store()), true);
  assert.equal(readLocal(store({ [LOCAL_KEY]: "x" })), true);
  assert.equal(readEnc(store({ [ENC_KEY]: "" })), true);
  assert.equal(readLocal(store({ [LOCAL_KEY]: "0" })), false);
  assert.equal(readEnc(store({ [ENC_KEY]: "0" })), false);
  const s = store();
  writeLocal(s, false);
  writeEnc(s, false);
  assert.equal(readLocal(s), false);
  assert.equal(readEnc(s), false);
  writeLocal(s, true);
  writeEnc(s, true);
  assert.equal(readLocal(s), true);
  assert.equal(readEnc(s), true);
});

test("settings: a store that throws reads as on and does not throw on write", () => {
  const bad = {
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("blocked");
    },
  };
  assert.equal(readLocal(bad), true);
  assert.equal(readEnc(bad), true);
  writeLocal(bad, false);
  writeEnc(bad, false);
});

test("announce: seal and open round trip", async () => {
  const key = await generateRoomKey();
  const data = await sealAnnounce(key, RID, FROM, ann({ enc: false }));
  assert.ok(data.length <= MAX_ANNOUNCE);
  assert.deepEqual(await openAnnounce(key, RID, FROM, data), ann({ enc: false }));
});

test("announce: tamper, wrong key, wrong room and wrong purpose are dropped", async () => {
  const key = await generateRoomKey();
  const data = await sealAnnounce(key, RID, FROM, ann());
  const flipped = data.slice(0, 20) + (data[20] === "A" ? "B" : "A") + data.slice(21);
  assert.equal(await openAnnounce(key, RID, FROM, flipped), null);
  assert.equal(await openAnnounce(await generateRoomKey(), RID, FROM, data), null);
  assert.equal(await openAnnounce(key, "BBBBBBBBBBBBBBBBBBBBBB", FROM, data), null);
  assert.equal(await openAnnounce(key, RID, FROM, "not base64!"), null);
  const gone = await sealGone(key, RID, FROM, FID);
  assert.equal(await openAnnounce(key, RID, FROM, gone), null);
});

test("announce: bad shapes are dropped", async () => {
  const key = await generateRoomKey();
  const seal = async (v) =>
    b64uEncode(await encryptBytes(key, announceAad(RID, FROM), new TextEncoder().encode(JSON.stringify(v))));
  const bad = [
    ann({ fid: "short" }),
    ann({ fid: "ffffffffffffffffffffff!" }),
    ann({ name: "" }),
    ann({ name: 5 }),
    ann({ size: -1 }),
    ann({ size: 1.5 }),
    ann({ size: 10 * 1024 ** 3 + 1 }),
    ann({ enc: "yes" }),
    ann({ ts: "now" }),
    null,
    [],
  ];
  for (const v of bad) assert.equal(await openAnnounce(key, RID, FROM, await seal(v)), null, JSON.stringify(v));
  assert.deepEqual(await openAnnounce(key, RID, FROM, await seal(ann({ size: 10 * 1024 ** 3 }))), ann({ size: 10 * 1024 ** 3 }));
});

test("announce: over 4 KiB is refused on seal and on open", async () => {
  const key = await generateRoomKey();
  await assert.rejects(sealAnnounce(key, RID, FROM, ann({ name: "x".repeat(5000) })));
  const big = b64uEncode(await encryptBytes(key, announceAad(RID, FROM), new TextEncoder().encode(JSON.stringify(ann({ name: "x".repeat(5000) })))));
  assert.equal(await openAnnounce(key, RID, FROM, big), null);
});

test("gone: round trip, tamper and bad fid", async () => {
  const key = await generateRoomKey();
  const data = await sealGone(key, RID, FROM, FID);
  assert.equal(await openGone(key, RID, FROM, data), FID);
  assert.equal(await openGone(key, "BBBBBBBBBBBBBBBBBBBBBB", FROM, data), null);
  assert.equal(await openGone(key, RID, FROM, await sealGone(key, RID, FROM, "nope")), null);
  assert.equal(await openGone(await generateRoomKey(), RID, FROM, data), null);
});

test("held cap: 50 files, the 51st is refused, a known fid is replaced", () => {
  const m = new Map();
  for (let i = 0; i < MAX_HELD; i++) assert.equal(addCapped(m, `f${i}`, i, MAX_HELD), true);
  assert.equal(addCapped(m, "extra", 1, MAX_HELD), false);
  assert.equal(m.size, MAX_HELD);
  assert.equal(addCapped(m, "f3", 99, MAX_HELD), true);
  assert.equal(m.get("f3"), 99);
});

test("dropSender removes only that sender's entries", () => {
  const m = new Map([
    ["a", { from: "x" }],
    ["b", { from: "y" }],
    ["c", { from: "x" }],
  ]);
  assert.deepEqual(dropSender(m, "x").sort(), ["a", "c"]);
  assert.deepEqual([...m.keys()], ["b"]);
  assert.deepEqual(dropSender(m, "x"), []);
});

test("shouldFallback: unreachable falls back; cancel, user errors and others do not", () => {
  assert.equal(shouldFallback(new LocalUnreachable("the sending device went away")), true);
  assert.equal(shouldFallback(new LocalUnreachable("local connection timed out")), true);
  assert.equal(shouldFallback(new Error("the sending device went away")), false);
  assert.equal(shouldFallback(new Error("disk full")), false);
  assert.equal(shouldFallback(new DOMException("quota", "QuotaExceededError")), false);
  assert.equal(shouldFallback(new DownloadCancelled()), false);
  assert.equal(shouldFallback(new UserError("could not decrypt: the file was changed or the key is wrong")), false);
  assert.equal(shouldFallback(new UserError("file is corrupt or incomplete")), false);
  assert.equal(shouldFallback("x"), false);
});

test("rtc signal: upload kind seals and opens, bad fid is dropped", async () => {
  const key = await generateRoomKey();
  const data = await sealSignal(key, RID, "a", "b", { k: "upload", fid: FID });
  assert.deepEqual(await openSignal(key, RID, "a", "b", data), { k: "upload", fid: FID });
  const bad = await sealSignal(key, RID, "a", "b", { k: "upload", fid: "short" });
  assert.equal(await openSignal(key, RID, "a", "b", bad), null);
});

const bytesStream = (parts, log = []) => {
  let i = 0;
  return new ReadableStream(
    {
      pull(c) {
        log.push(`pull ${i}`);
        if (i < parts.length) c.enqueue(parts[i++]);
        else c.close();
      },
      cancel() {
        log.push("cancel");
      },
    },
    { highWaterMark: 0 },
  );
};

async function readAll(stream) {
  const out = [];
  const r = stream.getReader();
  for (;;) {
    const x = await r.read();
    if (x.done) return out;
    out.push(x.value);
  }
}

test("localSource: waits for the channel, then forwards chunks without reading ahead", async () => {
  const log = [];
  const parts = [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])];
  let release;
  const open = () => new Promise((r) => (release = () => r({})));
  const s = localSource(open, () => bytesStream(parts, log), new AbortController().signal);
  const r = s.getReader();
  const first = r.read();
  await new Promise((r2) => setTimeout(r2, 5));
  assert.deepEqual(log, []);
  release();
  assert.deepEqual((await first).value, parts[0]);
  await new Promise((r2) => setTimeout(r2, 5));
  assert.ok(log.length <= 2, `read ahead: ${log.join(",")}`);
  assert.deepEqual((await r.read()).value, parts[1]);
  assert.deepEqual((await r.read()).value, parts[2]);
  assert.equal((await r.read()).done, true);
});

test("localSource: a channel error errors the stream; an abort while waiting is a cancel", async () => {
  const boom = localSource(() => Promise.reject(new Error("local connection timed out")), () => bytesStream([]), new AbortController().signal);
  await assert.rejects(boom.getReader().read(), /timed out/);
  const ac = new AbortController();
  const waiting = localSource(() => new Promise(() => {}), () => bytesStream([]), ac.signal);
  const p = waiting.getReader().read();
  ac.abort();
  await assert.rejects(p, DownloadCancelled);
});

test("localSource: cancel reaches the inner stream", async () => {
  const log = [];
  const s = localSource(async () => ({}), () => bytesStream([new Uint8Array([1])], log), new AbortController().signal);
  const r = s.getReader();
  await r.read();
  await r.cancel("stop");
  assert.ok(log.includes("cancel"));
});

test("saveDownload: a source replaces the server stream (Blob path)", async () => {
  const saved = [];
  const g = globalThis;
  g.window = { setTimeout: () => 0 };
  g.document = {
    body: { append() {} },
    createElement: () => ({
      click() {
        saved.push(this);
      },
      remove() {},
    }),
  };
  const { saveDownload } = await import("../static/js/save.js");
  const key = await generateRoomKey();
  const seen = [];
  const parts = [new Uint8Array([104, 105]), new Uint8Array([33])];
  const res = await saveDownload({
    key,
    rid: RID,
    entryId: FID,
    meta: { fid: FID, name: "hi.txt", type: "text/plain", size: 3 },
    signal: new AbortController().signal,
    onProgress: () => {},
    source: (signal) => {
      seen.push(signal);
      return bytesStream(parts);
    },
  });
  assert.equal(res, "saved");
  assert.equal(seen.length, 1);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].download, "hi.txt");
  const blob = resolveObjectURL(saved[0].href);
  assert.equal(await blob.text(), "hi!");
  delete g.window;
  delete g.document;
});

test("announce and gone: bound to the sender id, old AAD does not open", async () => {
  const key = await generateRoomKey();
  const a = await sealAnnounce(key, RID, "c1", ann());
  assert.deepEqual(await openAnnounce(key, RID, "c1", a), ann());
  assert.equal(await openAnnounce(key, RID, "c2", a), null);
  const g = await sealGone(key, RID, "c1", FID);
  assert.equal(await openGone(key, RID, "c1", g), FID);
  assert.equal(await openGone(key, RID, "c2", g), null);
  const te = new TextEncoder();
  const oldA = b64uEncode(await encryptBytes(key, `${RID}:local-file`, te.encode(JSON.stringify(ann()))));
  const oldG = b64uEncode(await encryptBytes(key, `${RID}:local-gone`, te.encode(FID)));
  assert.equal(await openAnnounce(key, RID, "c1", oldA), null);
  assert.equal(await openGone(key, RID, "c1", oldG), null);
  assert.equal(announceAad(RID, "c1"), `${RID}:local-file:c1`);
});

test("mergeRemote: a known fid is updated in place, so a running download keeps its entry", () => {
  const m = new Map();
  const r = { from: "x", a: ann({ ts: 1 }) };
  assert.equal(mergeRemote(m, "x", r.a, false, 5, () => r), "added");
  r.dl = { running: true };
  const again = ann({ ts: 2, name: "b.txt" });
  assert.equal(mergeRemote(m, "x", again, false, 5, () => ({ from: "x", a: again })), "updated");
  assert.equal(m.get(FID), r);
  assert.equal(r.a, again);
  assert.deepEqual(r.dl, { running: true });
});

test("mergeRemote: another sender, a held fid and a full list are ignored", () => {
  const m = new Map();
  const r = { from: "x", a: ann() };
  mergeRemote(m, "x", r.a, false, 1, () => r);
  assert.equal(mergeRemote(m, "y", ann({ ts: 9 }), false, 1, () => ({ from: "y", a: ann() })), "ignored");
  assert.equal(r.a.ts, 5);
  assert.equal(mergeRemote(new Map(), "x", ann(), true, 5, () => r), "ignored");
  const other = ann({ fid: "gggggggggggggggggggggg" });
  assert.equal(mergeRemote(m, "x", other, false, 1, () => ({ from: "x", a: other })), "ignored");
});

function fakeClock() {
  const c = { t: 0, timers: [] };
  c.now = () => c.t;
  c.later = (fn, ms) => {
    const h = { at: c.t + ms, fn };
    c.timers.push(h);
    return h;
  };
  c.cancel = (h) => {
    c.timers = c.timers.filter((x) => x !== h);
  };
  c.advance = (ms) => {
    const end = c.t + ms;
    for (;;) {
      c.timers.sort((a, b) => a.at - b.at);
      const next = c.timers[0];
      if (!next || next.at > end) break;
      c.timers.shift();
      c.t = next.at;
      next.fn();
    }
    c.t = end;
  };
  return c;
}

test("Paced: 50 jobs run at most 10 per second", () => {
  const c = fakeClock();
  const p = new Paced(c, 10);
  const at = [];
  for (let i = 0; i < 50; i++) p.push(`f${i}`, () => at.push(c.t));
  c.advance(10000);
  assert.equal(at.length, 50);
  for (let i = 0; i < at.length; i++) {
    const inWindow = at.filter((t) => t >= at[i] && t < at[i] + 1000).length;
    assert.ok(inWindow <= 10, `window at ${at[i]} has ${inWindow}`);
  }
  assert.equal(at[0], 0);
  assert.ok(at[49] >= 4900);
});

test("Paced: a newer job for the same key replaces the waiting one; clear drops all", () => {
  const c = fakeClock();
  const p = new Paced(c, 10);
  const ran = [];
  p.push("a", () => ran.push("a1"));
  p.push("b", () => ran.push("b1"));
  p.push("b", () => ran.push("b2"));
  c.advance(1000);
  assert.deepEqual(ran, ["a1", "b2"]);
  p.push("x", () => ran.push("x"));
  p.push("y", () => ran.push("y"));
  p.clear();
  c.advance(1000);
  assert.deepEqual(ran, ["a1", "b2", "x"]);
});

test("UploadGate: unknown peer ignored, a peer after get or failed attempt honored, expiry ignored", () => {
  const g = new UploadGate(1000);
  assert.equal(g.allow("p", FID, 0), false);
  g.noteGet("p", FID, 100);
  assert.equal(g.allow("p", FID, 600), true);
  assert.equal(g.allow("p", "gggggggggggggggggggggg", 600), false);
  assert.equal(g.allow("q", FID, 600), false);
  assert.equal(g.allow("p", FID, 1200), false);
  g.noteFailed("q", 2000);
  assert.equal(g.allow("q", FID, 2500), true);
  assert.equal(g.allow("q", "gggggggggggggggggggggg", 2500), true);
  assert.equal(g.allow("r", FID, 2500), false);
  assert.equal(g.allow("q", FID, 3500), false);
  g.noteGet("p", FID, 4000);
  g.clear();
  assert.equal(g.allow("p", FID, 4001), false);
});
