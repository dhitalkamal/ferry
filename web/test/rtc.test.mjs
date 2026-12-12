import test from "node:test";
import assert from "node:assert/strict";
import { RtcManager, isOfferer, openSignal, sealSignal, MAX_PEERS } from "../static/js/rtc.js";
import { generateRoomKey } from "../static/js/crypto.js";

const RID = "AAAAAAAAAAAAAAAAAAAAAA";
const tick = () => new Promise((r) => setTimeout(r, 5));

class FakeChannel {
  constructor() {
    this.readyState = "connecting";
    this.binaryType = "";
  }
  open() {
    this.readyState = "open";
    this.onopen?.();
  }
}

class FakePc {
  constructor(cfg) {
    this.cfg = cfg;
    this.calls = [];
    this.candidates = [];
    this.closed = false;
    this.channel = null;
  }
  createDataChannel(label, opts) {
    this.calls.push(["createDataChannel", label, opts]);
    this.channel = new FakeChannel();
    return this.channel;
  }
  async createOffer() {
    return { type: "offer", sdp: "fake-offer" };
  }
  async createAnswer() {
    return { type: "answer", sdp: "fake-answer" };
  }
  async setLocalDescription(d) {
    this.calls.push(["local", d.type]);
  }
  async setRemoteDescription(d) {
    this.calls.push(["remote", d.type]);
  }
  async addIceCandidate(c) {
    this.calls.push(["ice", c.candidate]);
  }
  close() {
    this.closed = true;
  }
}

async function setup(self, extra = {}) {
  const key = await generateRoomKey();
  const sent = [];
  const pcs = [];
  const m = new RtcManager({
    self: () => self,
    rid: () => RID,
    key: () => key,
    send: (to, data) => sent.push({ to, data }),
    makePc: (cfg) => {
      const pc = new FakePc(cfg);
      pcs.push(pc);
      return pc;
    },
    ...extra,
  });
  return { key, sent, pcs, m };
}

test("isOfferer: lower id offers", () => {
  assert.equal(isOfferer("a", "b"), true);
  assert.equal(isOfferer("b", "a"), false);
  assert.equal(isOfferer("a", "a"), false);
});

test("seal and open round trip", async () => {
  const key = await generateRoomKey();
  const sig = { k: "offer", sdp: "v=0" };
  const data = await sealSignal(key, RID, "a", "b", sig);
  assert.deepEqual(await openSignal(key, RID, "a", "b", data), sig);
  const ice = { k: "ice", c: { candidate: "x", sdpMid: "0" } };
  assert.deepEqual(await openSignal(key, RID, "a", "b", await sealSignal(key, RID, "a", "b", ice)), ice);
});

test("open fails for wrong from, to, rid, key and a flipped byte", async () => {
  const key = await generateRoomKey();
  const data = await sealSignal(key, RID, "a", "b", { k: "answer", sdp: "s" });
  assert.equal(await openSignal(key, RID, "x", "b", data), null);
  assert.equal(await openSignal(key, RID, "a", "x", data), null);
  assert.equal(await openSignal(key, "BBBBBBBBBBBBBBBBBBBBBB", "a", "b", data), null);
  assert.equal(await openSignal(await generateRoomKey(), RID, "a", "b", data), null);
  const flipped = data.slice(0, 20) + (data[20] === "A" ? "B" : "A") + data.slice(21);
  assert.equal(await openSignal(key, RID, "a", "b", flipped), null);
  assert.equal(await openSignal(key, RID, "a", "b", "not base64 !!"), null);
});

test("open rejects a sealed payload with a bad shape", async () => {
  const key = await generateRoomKey();
  const bad = await sealSignal(key, RID, "a", "b", { k: "bogus" });
  assert.equal(await openSignal(key, RID, "a", "b", bad), null);
  const noSdp = await sealSignal(key, RID, "a", "b", { k: "offer" });
  assert.equal(await openSignal(key, RID, "a", "b", noSdp), null);
});

test("onSignal with garbage does not throw or create state", async () => {
  const { m, pcs, sent } = await setup("b");
  await m.onSignal("a", "garbage");
  await m.onSignal("a", "");
  await m.onSignal("a", "AAAA");
  assert.equal(pcs.length, 0);
  assert.equal(sent.length, 0);
});

test("offerer path sends a sealed offer to the right peer, no ice servers", async () => {
  const { m, pcs, sent, key } = await setup("a");
  const p = m.channel("b");
  p.catch(() => {});
  await tick();
  assert.deepEqual(pcs[0].cfg, { iceServers: [] });
  assert.deepEqual(pcs[0].calls[0], ["createDataChannel", "ferry", { ordered: true }]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "b");
  assert.deepEqual(await openSignal(key, RID, "a", "b", sent[0].data), { k: "offer", sdp: "fake-offer" });
  pcs[0].channel.open();
  const ch = await p;
  assert.equal(ch.binaryType, "arraybuffer");
  assert.equal(await m.channel("b"), ch);
  assert.equal(pcs.length, 1);
});

test("non offerer waits and sends nothing", async () => {
  const { m, pcs, sent } = await setup("b");
  const p = m.channel("a");
  p.catch(() => {});
  await tick();
  assert.equal(pcs.length, 1);
  assert.equal(sent.length, 0);
  m.closeAll();
  await assert.rejects(p);
});

test("queued ice is applied after the remote description", async () => {
  const { m, pcs, key } = await setup("a");
  const p = m.channel("b");
  p.catch(() => {});
  await tick();
  const ice = (c) => sealSignal(key, RID, "b", "a", { k: "ice", c: { candidate: c } });
  await m.onSignal("b", await ice("c1"));
  await m.onSignal("b", await ice("c2"));
  assert.deepEqual(pcs[0].calls.filter((c) => c[0] === "ice"), []);
  await m.onSignal("b", await sealSignal(key, RID, "b", "a", { k: "answer", sdp: "ans" }));
  const names = pcs[0].calls.map((c) => c.join(":"));
  assert.deepEqual(names.slice(-3), ["remote:answer", "ice:c1", "ice:c2"]);
  await m.onSignal("b", await ice("c3"));
  assert.equal(pcs[0].calls.at(-1).join(":"), "ice:c3");
  m.closeAll();
});

test("incoming offer is answered and the remote channel is announced", async () => {
  const { m, pcs, sent, key } = await setup("b");
  const got = [];
  m.onChannel = (peer, ch) => got.push([peer, ch]);
  await m.onSignal("a", await sealSignal(key, RID, "a", "b", { k: "offer", sdp: "off" }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "a");
  assert.deepEqual(await openSignal(key, RID, "b", "a", sent[0].data), { k: "answer", sdp: "fake-answer" });
  const ch = new FakeChannel();
  pcs[0].ondatachannel({ channel: ch });
  ch.open();
  assert.equal(got.length, 1);
  assert.equal(got[0][0], "a");
  assert.equal(ch.binaryType, "arraybuffer");
  assert.equal(await m.channel("a"), ch);
  m.closeAll();
});

test("an offer from a higher id is ignored", async () => {
  const { m, pcs, key } = await setup("a");
  await m.onSignal("b", await sealSignal(key, RID, "b", "a", { k: "offer", sdp: "off" }));
  assert.equal(pcs.length, 0);
});

test("timeout rejects, closes the pc and a later call starts fresh", async () => {
  const { m, pcs } = await setup("a", { timeoutMs: 20 });
  await assert.rejects(m.channel("b"), { message: "local connection timed out" });
  assert.equal(pcs[0].closed, true);
  const p = m.channel("b");
  p.catch(() => {});
  await tick();
  assert.equal(pcs.length, 2);
  m.closeAll();
});

test("drop closes and forgets the peer", async () => {
  const { m, pcs } = await setup("a");
  const p = m.channel("b");
  p.catch(() => {});
  await tick();
  m.drop("b");
  assert.equal(pcs[0].closed, true);
  await assert.rejects(p);
});

test("at most MAX_PEERS connections", async () => {
  const { m } = await setup("a");
  const ps = [];
  for (let i = 0; i < MAX_PEERS; i++) {
    const p = m.channel("p" + i);
    p.catch(() => {});
    ps.push(p);
  }
  await assert.rejects(m.channel("extra"), { message: "too many local connections" });
  m.closeAll();
});

test("no key means no channel", async () => {
  const m = new RtcManager({ self: () => "a", rid: () => RID, key: () => null, send() {}, makePc: () => new FakePc({}) });
  await assert.rejects(m.channel("b"));
});
