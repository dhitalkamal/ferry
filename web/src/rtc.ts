// Peer connection manager for same-LAN transfers. The hub only relays sealed
// signals; no STUN or TURN, so a connection exists only on the same network.

import { isOfferer, openSignal, sealSignal } from "./rtcsignal.js";
import type { Signal } from "./rtcsignal.js";
import { LocalUnreachable } from "./unreachable.js";

export { isOfferer, openSignal, sealSignal, signalAad } from "./rtcsignal.js";
export type { Signal } from "./rtcsignal.js";

export const MAX_PEERS = 8;
export const OPEN_TIMEOUT_MS = 10000;

export interface RtcDeps {
  self: () => string;
  rid: () => string;
  key: () => CryptoKey | null;
  send: (to: string, data: string) => void;
  makePc?: (cfg: RTCConfiguration) => RTCPeerConnection;
  timeoutMs?: number;
}

interface Entry {
  pc: RTCPeerConnection;
  queue: RTCIceCandidateInit[];
  remoteSet: boolean;
  ch: RTCDataChannel | null;
  opened: Promise<RTCDataChannel>;
  resolve: (ch: RTCDataChannel) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  announced: boolean; // onChannel already called
  ours: boolean; // we called channel(); false when the peer started it
  remote: boolean; // the peer makes the offer
  gotOffer: boolean; // an offer is being, or was, applied
  localSent: boolean; // our offer or answer is in the send chain
  outIce: RTCIceCandidateInit[]; // candidates found before the local description went out
}

const EARLY_MAX = 64;
const EARLY_MS = 10000;

export class RtcManager {
  // Called once for every channel that opens, on both sides, whoever started
  // it. The app attaches serve() here.
  onChannel: (peer: string, ch: RTCDataChannel) => void = () => {};
  // A peer asks us to upload a file we hold to the server (its direct try failed).
  onUpload: (peer: string, fid: string) => void = () => {};
  // A connection we had open is forgotten. A channel closed from this side
  // fires no close event, so this is how its serve() learns it is over.
  onGone: (peer: string, ch: RTCDataChannel) => void = () => {};
  // A connection the peer started never opened (timeout or failure, not a
  // plain drop). The peer may then ask us to upload instead.
  onAttemptFailed: (peer: string) => void = () => {};
  private peers = new Map<string, Entry>();
  private chains = new Map<string, Promise<void>>(); // outgoing signals, one chain per peer
  private early = new Map<string, { list: RTCIceCandidateInit[]; timer: ReturnType<typeof setTimeout> }>();

  constructor(private d: RtcDeps) {}

  // Resolves when the channel to this peer is open, whoever started it. The
  // higher id cannot offer, so it sends "want" and waits for the offer.
  async channel(peer: string): Promise<RTCDataChannel> {
    if (!this.d.key()) throw new Error("no room key");
    const have = this.peers.get(peer);
    if (have) return have.opened;
    const offerer = isOfferer(this.d.self(), peer);
    const e = this.create(peer, !offerer, true);
    if (offerer) await this.startOffer(peer, e);
    else void this.emit(peer, { k: "want" });
    return e.opened;
  }

  private async startOffer(peer: string, e: Entry): Promise<void> {
    try {
      e.ch = this.wire(peer, e, e.pc.createDataChannel("ferry", { ordered: true }));
      const offer = await e.pc.createOffer();
      await e.pc.setLocalDescription(offer);
      if (this.peers.get(peer) === e) await this.sendLocal(peer, e, { k: "offer", sdp: offer.sdp ?? "" });
    } catch (err) {
      this.fail(peer, e, err instanceof Error ? err : new Error("local connection failed"));
    }
  }

  // the offer or answer must leave before any candidate found while it was made
  private async sendLocal(peer: string, e: Entry, sig: Signal): Promise<void> {
    const first = this.emit(peer, sig);
    e.localSent = true;
    for (const c of e.outIce.splice(0)) void this.emit(peer, { k: "ice", c });
    await first;
  }

  async onSignal(from: string, data: string): Promise<void> {
    try {
      const key = this.d.key();
      if (!key) return;
      const self = this.d.self();
      const sig = await openSignal(key, this.d.rid(), from, self, data);
      if (!sig) return;
      if (sig.k === "offer") await this.onOffer(from, sig.sdp);
      else if (sig.k === "answer") await this.onAnswer(from, sig.sdp);
      else if (sig.k === "ice") await this.onIce(from, sig.c);
      else if (sig.k === "want") await this.onWant(from);
      else if (sig.k === "upload") this.onUpload(from, sig.fid);
    } catch {
      // a bad or stale signal must never break the socket handler
    }
  }

  // sends one sealed signal; no connection is needed
  signal(to: string, sig: Signal): Promise<void> {
    return this.emit(to, sig);
  }

  drop(peer: string): void {
    this.dropEarly(peer);
    const e = this.peers.get(peer);
    if (e) this.fail(peer, e, new Error("peer left"), false);
  }

  closeAll(): void {
    for (const peer of [...this.early.keys()]) this.dropEarly(peer);
    for (const [peer, e] of [...this.peers]) this.fail(peer, e, new Error("local connection closed"), false);
  }

  private async onOffer(from: string, sdp: string): Promise<void> {
    // an offer from a higher id means that peer broke the rule; ignore it
    if (isOfferer(this.d.self(), from)) return;
    let e = this.peers.get(from);
    if (e?.gotOffer) return; // one offer per connection
    // an entry made by our own channel() call is used, not replaced
    if (!e) {
      e = this.create(from, true, false);
      const early = this.early.get(from);
      if (early) e.queue.push(...early.list);
      this.dropEarly(from);
    }
    e.gotOffer = true;
    try {
      await e.pc.setRemoteDescription({ type: "offer", sdp });
      e.remoteSet = true;
      await this.flush(e);
      const answer = await e.pc.createAnswer();
      await e.pc.setLocalDescription(answer);
      if (this.peers.get(from) === e) await this.sendLocal(from, e, { k: "answer", sdp: answer.sdp ?? "" });
    } catch (err) {
      this.fail(from, e, err instanceof Error ? err : new Error("local connection failed"));
    }
  }

  private async onAnswer(from: string, sdp: string): Promise<void> {
    const e = this.peers.get(from);
    if (!e || e.remote || e.remoteSet || !isOfferer(this.d.self(), from)) return;
    try {
      await e.pc.setRemoteDescription({ type: "answer", sdp });
      e.remoteSet = true;
      await this.flush(e);
    } catch (err) {
      this.fail(from, e, err instanceof Error ? err : new Error("local connection failed"));
    }
  }

  private async onIce(from: string, c: RTCIceCandidateInit): Promise<void> {
    const e = this.peers.get(from);
    if (!e) {
      // the offer may still be on its way
      let q = this.early.get(from);
      if (!q) {
        const timer = setTimeout(() => this.early.delete(from), EARLY_MS);
        (timer as { unref?: () => void }).unref?.();
        q = { list: [], timer };
        this.early.set(from, q);
      }
      if (q.list.length < EARLY_MAX) q.list.push(c);
      return;
    }
    if (!e.remoteSet) {
      if (e.queue.length < EARLY_MAX) e.queue.push(c);
      return;
    }
    await e.pc.addIceCandidate(c);
  }

  private async onWant(from: string): Promise<void> {
    if (!isOfferer(this.d.self(), from) || this.peers.has(from)) return;
    await this.startOffer(from, this.create(from, false, false));
  }

  private dropEarly(peer: string): void {
    const q = this.early.get(peer);
    if (q) clearTimeout(q.timer);
    this.early.delete(peer);
  }

  private async flush(e: Entry): Promise<void> {
    const q = e.queue.splice(0);
    for (const c of q) await e.pc.addIceCandidate(c);
  }

  private create(peer: string, remote: boolean, ours: boolean): Entry {
    if (this.peers.size >= MAX_PEERS) throw new LocalUnreachable("too many local connections");
    const cfg: RTCConfiguration = { iceServers: [] };
    let pc: RTCPeerConnection;
    try {
      pc = this.d.makePc ? this.d.makePc(cfg) : new RTCPeerConnection(cfg);
    } catch (err) {
      throw new LocalUnreachable(err instanceof Error ? err.message : "local connection failed");
    }
    // The peer's own timer starts before ours (its message needs time to
    // arrive), so a connection it started gives up first. That way its upload
    // request finds our failed attempt already recorded.
    const ms = this.d.timeoutMs ?? OPEN_TIMEOUT_MS;
    let resolve!: (ch: RTCDataChannel) => void;
    let reject!: (e: Error) => void;
    const opened = new Promise<RTCDataChannel>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    opened.catch(() => {}); // callers that never await it must not trigger unhandled rejections
    const e: Entry = {
      pc, queue: [], remoteSet: false, ch: null, opened, resolve, reject,
      timer: setTimeout(() => this.fail(peer, e, new Error("local connection timed out")), ours ? ms : Math.floor(ms * 0.7)),
      announced: false, ours, remote, gotOffer: false, localSent: false, outIce: [],
    };
    this.peers.set(peer, e);
    pc.onicecandidate = (ev) => {
      if (ev.candidate && this.peers.get(peer) === e) {
        const c = ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate;
        if (e.localSent) void this.emit(peer, { k: "ice", c });
        else e.outIce.push(c);
      }
    };
    pc.ondatachannel = (ev) => {
      if (this.peers.get(peer) === e && !e.ch) e.ch = this.wire(peer, e, ev.channel);
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        this.fail(peer, e, new Error("local connection failed"));
      }
    };
    return e;
  }

  private wire(peer: string, e: Entry, ch: RTCDataChannel): RTCDataChannel {
    ch.binaryType = "arraybuffer";
    const opened = (): void => {
      clearTimeout(e.timer);
      e.resolve(ch);
      if (!e.announced) {
        e.announced = true;
        this.onChannel(peer, ch);
      }
    };
    ch.onopen = opened;
    ch.onclose = () => this.fail(peer, e, new Error("local connection closed"));
    if (ch.readyState === "open") opened();
    return ch;
  }

  // sealing is async, so each peer gets one chain to keep send order = emit order
  private emit(to: string, sig: Signal): Promise<void> {
    const run = async (): Promise<void> => {
      const key = this.d.key();
      if (!key) return;
      this.d.send(to, await sealSignal(key, this.d.rid(), this.d.self(), to, sig));
    };
    const next = (this.chains.get(to) ?? Promise.resolve()).then(run, run).catch(() => {});
    this.chains.set(to, next);
    return next;
  }

  // forget the connection (only if it is still the current one) and close it
  private fail(peer: string, e: Entry, err: Error, report = true): void {
    clearTimeout(e.timer);
    const current = this.peers.get(peer) === e;
    if (current) this.peers.delete(peer);
    e.reject(new LocalUnreachable(err.message));
    try {
      e.pc.close();
    } catch {
      // already closed
    }
    if (!current) return;
    if (e.announced && e.ch) this.onGone(peer, e.ch);
    else if (report && !e.ours) this.onAttemptFailed(peer);
  }
}
