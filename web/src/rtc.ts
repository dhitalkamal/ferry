// Peer connection manager for same-LAN transfers. The hub only relays sealed
// signals; no STUN or TURN, so a connection exists only on the same network.

import { b64uDecode, b64uEncode, decryptBytes, encryptBytes } from "./crypto.js";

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

export type Signal =
  | { k: "offer" | "answer"; sdp: string }
  | { k: "ice"; c: RTCIceCandidateInit };

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

export const signalAad = (rid: string, from: string, to: string): string => `${rid}:rtc:${from}:${to}`;

// the lower id makes the offer, so simultaneous starts do not collide
export function isOfferer(self: string, peer: string): boolean {
  return self < peer;
}

export async function sealSignal(key: CryptoKey, rid: string, from: string, to: string, sig: Signal): Promise<string> {
  const plain = enc.encode(JSON.stringify(sig));
  return b64uEncode(await encryptBytes(key, signalAad(rid, from, to), plain));
}

// returns null for anything that does not open or does not have the right shape
export async function openSignal(key: CryptoKey, rid: string, from: string, to: string, data: string): Promise<Signal | null> {
  try {
    const plain = await decryptBytes(key, signalAad(rid, from, to), b64uDecode(data));
    const m = JSON.parse(dec.decode(plain)) as Record<string, unknown> | null;
    if (m === null || typeof m !== "object") return null;
    if ((m.k === "offer" || m.k === "answer") && typeof m.sdp === "string") {
      return { k: m.k, sdp: m.sdp };
    }
    if (m.k === "ice" && m.c !== null && typeof m.c === "object") {
      return { k: "ice", c: m.c as RTCIceCandidateInit };
    }
    return null;
  } catch {
    return null;
  }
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
  announced: boolean; // onChannel already called for the remote-opened channel
  remote: boolean; // the peer made the offer
}

export class RtcManager {
  onChannel: (peer: string, ch: RTCDataChannel) => void = () => {};
  private peers = new Map<string, Entry>();

  constructor(private d: RtcDeps) {}

  async channel(peer: string): Promise<RTCDataChannel> {
    if (!this.d.key()) throw new Error("no room key");
    const have = this.peers.get(peer);
    if (have) return have.opened;
    const e = this.create(peer, false);
    if (isOfferer(this.d.self(), peer)) {
      try {
        e.ch = this.wire(peer, e, e.pc.createDataChannel("ferry", { ordered: true }));
        const offer = await e.pc.createOffer();
        await e.pc.setLocalDescription(offer);
        if (this.peers.get(peer) === e) await this.emit(peer, { k: "offer", sdp: offer.sdp ?? "" });
      } catch (err) {
        this.fail(peer, e, err instanceof Error ? err : new Error("local connection failed"));
      }
    }
    return e.opened;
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
    } catch {
      // a bad or stale signal must never break the socket handler
    }
  }

  drop(peer: string): void {
    const e = this.peers.get(peer);
    if (e) this.fail(peer, e, new Error("peer left"));
  }

  closeAll(): void {
    for (const [peer, e] of [...this.peers]) this.fail(peer, e, new Error("local connection closed"));
  }

  private async onOffer(from: string, sdp: string): Promise<void> {
    // an offer from a higher id means that peer broke the rule; ignore it
    if (isOfferer(this.d.self(), from)) return;
    let e = this.peers.get(from);
    if (e && e.remote) return; // one offer per connection
    if (e) this.fail(from, e, new Error("replaced by incoming offer"));
    e = this.create(from, true);
    try {
      await e.pc.setRemoteDescription({ type: "offer", sdp });
      e.remoteSet = true;
      await this.flush(e);
      const answer = await e.pc.createAnswer();
      await e.pc.setLocalDescription(answer);
      if (this.peers.get(from) === e) await this.emit(from, { k: "answer", sdp: answer.sdp ?? "" });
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
    if (!e) return;
    if (!e.remoteSet) {
      if (e.queue.length < 64) e.queue.push(c);
      return;
    }
    await e.pc.addIceCandidate(c);
  }

  private async flush(e: Entry): Promise<void> {
    const q = e.queue.splice(0);
    for (const c of q) await e.pc.addIceCandidate(c);
  }

  private create(peer: string, remote: boolean): Entry {
    if (this.peers.size >= MAX_PEERS) throw new Error("too many local connections");
    const cfg: RTCConfiguration = { iceServers: [] };
    const pc = this.d.makePc ? this.d.makePc(cfg) : new RTCPeerConnection(cfg);
    let resolve!: (ch: RTCDataChannel) => void;
    let reject!: (e: Error) => void;
    const opened = new Promise<RTCDataChannel>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    opened.catch(() => {}); // callers that never await it must not trigger unhandled rejections
    const e: Entry = {
      pc, queue: [], remoteSet: false, ch: null, opened, resolve, reject,
      timer: setTimeout(() => this.fail(peer, e, new Error("local connection timed out")), this.d.timeoutMs ?? OPEN_TIMEOUT_MS),
      announced: false, remote,
    };
    this.peers.set(peer, e);
    pc.onicecandidate = (ev) => {
      if (ev.candidate && this.peers.get(peer) === e) {
        void this.emit(peer, { k: "ice", c: ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate });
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
      if (e.remote && !e.announced) {
        e.announced = true;
        this.onChannel(peer, ch);
      }
    };
    ch.onopen = opened;
    ch.onclose = () => this.fail(peer, e, new Error("local connection closed"));
    if (ch.readyState === "open") opened();
    return ch;
  }

  private async emit(to: string, sig: Signal): Promise<void> {
    const key = this.d.key();
    if (!key) return;
    this.d.send(to, await sealSignal(key, this.d.rid(), this.d.self(), to, sig));
  }

  // forget the connection (only if it is still the current one) and close it
  private fail(peer: string, e: Entry, err: Error): void {
    clearTimeout(e.timer);
    if (this.peers.get(peer) === e) this.peers.delete(peer);
    e.reject(err);
    try {
      e.pc.close();
    } catch {
      // already closed
    }
  }
}
