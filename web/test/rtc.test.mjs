import test from "node:test";
import assert from "node:assert/strict";
import { RtcManager, isOfferer, openSignal, sealSignal, MAX_PEERS } from "../static/js/rtc.js";
import { LocalUnreachable } from "../static/js/unreachable.js";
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

test("non offerer sends only a sealed want and waits", async () => {
  const { m, pcs, sent, key } = await setup("b");
  const p = m.channel("a");
  p.catch(() => {});
  await tick();
  assert.equal(pcs.length, 1);
  assert.equal(pcs[0].calls.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "a");
  assert.deepEqual(await openSignal(key, RID, "b", "a", sent[0].data), { k: "want" });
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

async function until(cond) {
  for (let i = 0; i < 400 && !cond(); i++) await tick();
}

// two managers wired together; data channels open once both descriptions are set
async function pairUp(opts = {}) {
  const key = await generateRoomKey();
  const mgrs = {};
  const pcs = { a: [], b: [] };
  const sentLog = [];
  const mk = (self, other) => {
    mgrs[self] = new RtcManager({
      self: () => self,
      rid: () => RID,
      key: () => key,
      send: (to, data) => {
        sentLog.push({ from: self, to, data });
        setTimeout(() => void mgrs[to].onSignal(self, data), 1);
      },
      makePc: () => {
        const pc = new FakePc({});
        pc.onSet = () => {
          if (pc.hasLocal && pc.hasRemote) {
            const ch = pc.channel ?? new FakeChannel();
            if (!pc.channel) pc.ondatachannel?.({ channel: ch });
            ch.open();
          }
        };
        const sl = pc.setLocalDescription.bind(pc);
        pc.setLocalDescription = async (d) => {
          await sl(d);
          pc.hasLocal = true;
          await opts.onLocal?.(pc);
          pc.onSet();
        };
        const sr = pc.setRemoteDescription.bind(pc);
        pc.setRemoteDescription = async (d) => {
          await sr(d);
          pc.hasRemote = true;
          pc.onSet();
        };
        pcs[self].push(pc);
        return pc;
      },
    });
  };
  mk("a", "b");
  mk("b", "a");
  const opened = { a: [], b: [] };
  mgrs.a.onChannel = (p) => opened.a.push(p);
  mgrs.b.onChannel = (p) => opened.b.push(p);
  return { mgrs, pcs, opened, sentLog, key };
}

test("higher id can open a channel: want makes the lower id offer", async () => {
  const { mgrs, pcs, opened } = await pairUp();
  const ch = await mgrs.b.channel("a");
  assert.equal(ch.readyState, "open");
  assert.equal(pcs.a.length, 1);
  assert.equal(pcs.b.length, 1);
  await until(() => opened.a.length && opened.b.length);
  await tick();
  assert.deepEqual(opened.b, ["a"]);
  assert.deepEqual(opened.a, ["b"]);
  mgrs.a.closeAll();
  mgrs.b.closeAll();
});

test("lower id channel() resolves and onChannel fires once on each side", async () => {
  const { mgrs, opened } = await pairUp();
  await mgrs.a.channel("b");
  await until(() => opened.a.length && opened.b.length);
  await tick();
  assert.deepEqual(opened.a, ["b"]);
  assert.deepEqual(opened.b, ["a"]);
  mgrs.a.closeAll();
  mgrs.b.closeAll();
});

test("both call channel() at once: one pc pair, both resolve", async () => {
  const { mgrs, pcs, opened } = await pairUp();
  const [x, y] = await Promise.all([mgrs.a.channel("b"), mgrs.b.channel("a")]);
  assert.equal(x.readyState, "open");
  assert.equal(y.readyState, "open");
  await until(() => opened.a.length && opened.b.length);
  await tick();
  assert.equal(pcs.a.length, 1);
  assert.equal(pcs.b.length, 1);
  assert.deepEqual(opened.a, ["b"]);
  assert.deepEqual(opened.b, ["a"]);
  mgrs.a.closeAll();
  mgrs.b.closeAll();
});

test("a want for an existing entry is ignored", async () => {
  const { key, sent, pcs, m } = await setup("a");
  m.channel("b").catch(() => {});
  // sealing is async; under load the offer can take longer than one tick
  await until(() => sent.length > 0);
  const before = sent.length;
  await m.onSignal("b", await sealSignal(key, RID, "b", "a", { k: "want" }));
  await tick();
  assert.equal(pcs.length, 1);
  assert.equal(sent.length, before);
  m.closeAll();
});

test("an ice raised while the offer is made is sent after the offer", async () => {
  const { key, sent, m } = await setup("a", { timeoutMs: 100 });
  const origMake = m.d.makePc;
  m.d.makePc = (cfg) => {
    const pc = origMake(cfg);
    const sl = pc.setLocalDescription.bind(pc);
    pc.setLocalDescription = async (d) => {
      pc.onicecandidate?.({ candidate: { toJSON: () => ({ candidate: "c1" }) } });
      await sl(d);
    };
    return pc;
  };
  const p = m.channel("b").catch(() => {});
  await tick();
  await tick();
  const kinds = [];
  for (const s of sent) kinds.push((await openSignal(key, RID, "a", "b", s.data)).k);
  assert.deepEqual(kinds, ["offer", "ice"]);
  m.closeAll();
  await p;
});

test("ice that arrives before its offer is kept and applied", async () => {
  const { key, pcs, m } = await setup("b");
  await m.onSignal("a", await sealSignal(key, RID, "a", "b", { k: "ice", c: { candidate: "early" } }));
  await m.onSignal("a", await sealSignal(key, RID, "a", "b", { k: "offer", sdp: "o" }));
  assert.ok(pcs[0].calls.some((c) => c[0] === "ice" && c[1] === "early"));
  m.closeAll();
});

test("an upload signal reaches onUpload; signal() seals one for the peer", async () => {
  const { key, sent, pcs, m } = await setup("a");
  const got = [];
  m.onUpload = (peer, fid) => got.push([peer, fid]);
  const fid = "ffffffffffffffffffffff";
  await m.onSignal("b", await sealSignal(key, RID, "b", "a", { k: "upload", fid }));
  assert.deepEqual(got, [["b", fid]]);
  await m.signal("b", { k: "upload", fid });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "b");
  assert.deepEqual(await openSignal(key, RID, "a", "b", sent[0].data), { k: "upload", fid });
  assert.equal(pcs.length, 0);
});

test("drop of an open connection calls onGone once with its channel", async () => {
  const { m, pcs } = await setup("a");
  const gone = [];
  m.onGone = (peer, ch) => gone.push([peer, ch]);
  const p = m.channel("b");
  await tick();
  pcs[0].channel.open();
  const ch = await p;
  m.drop("b");
  m.drop("b");
  pcs[0].onconnectionstatechange?.();
  assert.deepEqual(gone, [["b", ch]]);
});

test("onGone is not called for a connection that never opened", async () => {
  const { m } = await setup("a");
  const gone = [];
  m.onGone = (peer) => gone.push(peer);
  const p = m.channel("b");
  p.catch(() => {});
  await tick();
  m.closeAll();
  assert.deepEqual(gone, []);
});

test("every connection failure is a LocalUnreachable", async () => {
  const { m } = await setup("a", { timeoutMs: 20 });
  await assert.rejects(m.channel("b"), (e) => e instanceof LocalUnreachable && e.message === "local connection timed out");
  const full = await setup("a");
  const ps = [];
  for (let i = 0; i < MAX_PEERS; i++) {
    const p = full.m.channel("p" + i);
    p.catch(() => {});
    ps.push(p);
  }
  await assert.rejects(full.m.channel("extra"), (e) => e instanceof LocalUnreachable);
  full.m.drop("p0");
  await assert.rejects(ps[0], (e) => e instanceof LocalUnreachable);
  full.m.closeAll();
  const bad = await setup("a", {
    makePc: () => {
      throw new Error("RTCPeerConnection is not available");
    },
  });
  await assert.rejects(bad.m.channel("b"), (e) => e instanceof LocalUnreachable);
});

test("a connection the peer started that times out or fails is reported; a drop is not", async () => {
  const { key, m, pcs } = await setup("z", { timeoutMs: 100 });
  const failed = [];
  m.onAttemptFailed = (peer) => failed.push(peer);
  await m.onSignal("a", await sealSignal(key, RID, "a", "z", { k: "offer", sdp: "o" }));
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(failed, ["a"]);
  assert.equal(pcs[0].closed, true);
  await m.onSignal("c", await sealSignal(key, RID, "c", "z", { k: "offer", sdp: "o" }));
  pcs[1].connectionState = "failed";
  pcs[1].onconnectionstatechange();
  assert.deepEqual(failed, ["a", "c"]);
  await m.onSignal("d", await sealSignal(key, RID, "d", "z", { k: "offer", sdp: "o" }));
  m.drop("d");
  m.closeAll();
  assert.deepEqual(failed, ["a", "c"]);
});

test("our own failed channel() is not reported as a peer attempt", async () => {
  const { m } = await setup("a", { timeoutMs: 20 });
  const failed = [];
  m.onAttemptFailed = (peer) => failed.push(peer);
  await assert.rejects(m.channel("b"));
  assert.deepEqual(failed, []);
});
