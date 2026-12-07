import test from "node:test";
import assert from "node:assert/strict";
import { sameRoomState, sameRid } from "../static/js/resume.js";

test("same room and same key bytes is the same state", () => {
  assert.equal(sameRoomState("r1", "k1", "r1", "k1"), true);
});

test("a different room or a different key is a change", () => {
  assert.equal(sameRoomState("r1", "k1", "r2", "k1"), false);
  assert.equal(sameRoomState("r1", "k1", "r1", "k2"), false);
});

test("no key on either side is never the same state", () => {
  assert.equal(sameRoomState("r1", null, "r1", null), false);
  assert.equal(sameRoomState("r1", "k1", "r1", null), false);
  assert.equal(sameRoomState("r1", null, "r1", "k1"), false);
});

test("sameRid compares ids and treats an empty id as unset", () => {
  assert.equal(sameRid("r1", "r1"), true);
  assert.equal(sameRid("r1", "r2"), false);
  assert.equal(sameRid("", ""), false);
});

// a DOM-free stand-in, enough for FileShare to be built and driven
function stubDom() {
  // any method is a no-op, any plain property is just stored
  const el = () =>
    new Proxy(
      { classList: { add() {}, remove() {}, toggle() {} }, style: {}, dataset: {}, files: [] },
      {
        get: (t, k) => (k in t ? t[k] : k === "querySelector" || k === "querySelectorAll" ? () => null : () => {}),
        set: (t, k, v) => ((t[k] = v), true),
      },
    );
  globalThis.HTMLElement = class {};
  globalThis.document = { addEventListener() {}, activeElement: null, createElement: () => el(), createElementNS: () => el() };
  globalThis.window = { addEventListener() {}, setInterval: () => 0 };
  return { zone: el(), pick: el(), input: el(), list: el(), overlay: el(), say() {} };
}

async function makeShare() {
  const { FileShare } = await import("../static/js/files.js");
  const share = new FileShare(stubDom());
  // an upload in flight, added after the room is set so it is not cancelled by that
  const start = () => {
    const up = { name: "a", type: "", pct: 0, abort: new AbortController() };
    share.uploads.push(up);
    return up;
  };
  return { share, start };
}

const keyObj = { name: "key" };

test("FileShare: the same rid again keeps uploads running", async () => {
  const { share, start } = await makeShare();
  share.setRid("r1");
  const up = start();
  share.setRid("r1");
  assert.equal(up.abort.signal.aborted, false);
});

test("FileShare: a different rid cancels uploads", async () => {
  const { share, start } = await makeShare();
  share.setRid("r1");
  const up = start();
  share.setRid("r2");
  assert.equal(up.abort.signal.aborted, true);
});

test("FileShare: the same key bytes again keeps uploads running", async () => {
  const { share, start } = await makeShare();
  share.setRid("r1");
  share.setKey(keyObj, "raw1");
  const up = start();
  share.setKey({ name: "key again" }, "raw1");
  assert.equal(up.abort.signal.aborted, false);
});

test("FileShare: a different key cancels uploads", async () => {
  const { share, start } = await makeShare();
  share.setRid("r1");
  share.setKey(keyObj, "raw1");
  const up = start();
  share.setKey({ name: "other" }, "raw2");
  assert.equal(up.abort.signal.aborted, true);
});

test("FileShare: losing the key cancels uploads", async () => {
  const { share, start } = await makeShare();
  share.setRid("r1");
  share.setKey(keyObj, "raw1");
  const up = start();
  share.setKey(null, null);
  assert.equal(up.abort.signal.aborted, true);
});

test("pollFor returns at once when the probe already has an answer", async () => {
  const { pollFor } = await import("../static/js/resume.js");
  const slept = [];
  const got = await pollFor(() => "x", 3000, 200, async (ms) => slept.push(ms));
  assert.equal(got, "x");
  assert.deepEqual(slept, []);
});

test("pollFor waits for a late answer, in steps, within the limit", async () => {
  const { pollFor } = await import("../static/js/resume.js");
  let calls = 0;
  const slept = [];
  const got = await pollFor(() => (++calls === 4 ? "late" : null), 3000, 200, async (ms) => slept.push(ms));
  assert.equal(got, "late");
  assert.deepEqual(slept, [200, 200, 200]);
});

test("pollFor gives up with null after the limit", async () => {
  const { pollFor } = await import("../static/js/resume.js");
  let slept = 0;
  const got = await pollFor(() => null, 3000, 200, async (ms) => (slept += ms));
  assert.equal(got, null);
  assert.equal(slept, 3000);
});

test("raceStart: a cancel while waiting for the worker ends the wait at once", async () => {
  const { raceStart } = await import("../static/js/resume.js");
  const started = new Promise(() => {});
  let cancel;
  const done = new Promise((res) => (cancel = res));
  const t0 = Date.now();
  const p = raceStart(started, done, 10_000);
  setTimeout(() => cancel("cancelled"), 10);
  assert.equal(await p, "done");
  assert.ok(Date.now() - t0 < 1000, "the wait did not end on cancel");
});

test("raceStart: a failed transfer also ends the wait", async () => {
  const { raceStart } = await import("../static/js/resume.js");
  const done = Promise.reject(new Error("boom"));
  assert.equal(await raceStart(new Promise(() => {}), done, 10_000), "done");
});

test("raceStart: started wins when the worker answers", async () => {
  const { raceStart } = await import("../static/js/resume.js");
  assert.equal(await raceStart(Promise.resolve(), new Promise(() => {}), 10_000), "started");
});

test("raceStart: times out when nothing happens", async () => {
  const { raceStart } = await import("../static/js/resume.js");
  assert.equal(await raceStart(new Promise(() => {}), new Promise(() => {}), 20), "timeout");
});
