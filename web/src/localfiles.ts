// Files shared straight between devices on one network. This class owns the
// state and the "On this network" list; the decisions live in localplan.ts.

import { newFid, type FileMeta } from "./crypto.js";
import type { DownloadProgress } from "./downloader.js";
import { formatSize } from "./files.js";
import { pull, serve, type ShareEntry } from "./p2p.js";
import type { ChannelLike } from "./p2pframe.js";
import { UserError } from "./races.js";
import { sameRoomState } from "./resume.js";
import type { RtcManager } from "./rtc.js";
import { saveDownload } from "./save.js";
import {
  MAX_HELD,
  MAX_REMOTE,
  Paced,
  UploadGate,
  addCapped,
  dropSender,
  localSource,
  mergeRemote,
  openAnnounce,
  openGone,
  readEnc,
  readLocal,
  route,
  sealAnnounce,
  sealGone,
  shouldFallback,
  type Announce,
} from "./localplan.js";
import { heldRows, remoteRows, setDl, type Dl } from "./localview.js";

const MAX_NAME_CHARS = 200;
const ANNOUNCE_DELAY_MS = 300;
const clock = { now: () => Date.now(), later: (f: () => void, ms: number) => window.setTimeout(f, ms), cancel: (h: unknown) => window.clearTimeout(h as number) };

export interface LocalDeps {
  box: HTMLElement; // the whole section, hidden while the list is empty
  list: HTMLElement;
  rtc: RtcManager;
  key: () => CryptoKey | null;
  rid: () => string;
  self: () => string; // our client id, bound into local-file and local-gone
  peers: () => number;
  nameOf: (id: string) => string;
  send: (type: string, data: string) => boolean;
  say: (msg: string) => void;
  uploadNow: (f: File) => void; // FileShare: upload through the server, never routed locally
}

interface Held {
  file: File;
  meta: FileMeta;
  encrypt: boolean;
  ts: number;
  uploaded: boolean;
}

interface Remote {
  from: string;
  a: Announce;
  dl?: Dl;
}

export class LocalShare {
  private held = new Map<string, Held>();
  private remote = new Map<string, Remote>();
  private stops = new Map<RTCDataChannel, () => void>();
  private pace = new Paced(clock);
  private gate = new UploadGate();
  private rid = "";
  private raw: string | null = null;
  private timer: number | undefined;

  constructor(
    private d: LocalDeps,
    private store: Pick<Storage, "getItem">,
  ) {
    d.rtc.onChannel = (peer, ch) => this.attach(peer, ch);
    d.rtc.onGone = (_peer, ch) => this.stops.get(ch)?.();
    d.rtc.onAttemptFailed = (peer) => this.gate.noteFailed(peer, Date.now());
    d.rtc.onUpload = (peer, fid) => this.onUploadAsk(peer, fid);
    window.addEventListener("pagehide", () => this.stopAll());
  }

  // a new connection: old peer ids and channels are dead
  onHello(rid: string): void {
    this.stopAll();
    this.dropRemote();
    if (rid !== this.rid) this.clearHeld();
    this.rid = rid;
    this.render();
  }

  setKey(key: CryptoKey | null, raw: string | null): void {
    if (key && sameRoomState(this.rid, this.raw, this.rid, raw)) {
      this.announceSoon();
      return;
    }
    this.stopAll();
    this.dropRemote();
    // held files stay for a new key of the same room and are announced again
    if (!key) this.clearHeld();
    this.raw = key ? raw : null;
    this.render();
    if (key) this.announceSoon();
  }

  peersUp(): void {
    this.announceSoon();
  }

  stopAll(): void {
    for (const s of [...this.stops.values()]) s();
    this.stops.clear();
    this.gate.clear();
    this.d.rtc.closeAll();
  }

  private clearHeld(): void {
    this.held.clear();
    this.pace.clear();
  }

  private dropRemote(): void {
    for (const r of this.remote.values()) r.dl?.abort.abort();
    this.remote.clear();
  }

  // FileShare hook: true means this class took the file
  take(f: File): boolean {
    const key = this.d.key();
    if (route({ local: readLocal(this.store), peers: this.d.peers(), keyReady: key !== null }) !== "local") return false;
    const name = Array.from(f.name).slice(0, MAX_NAME_CHARS).join("");
    const fid = newFid();
    const meta: FileMeta = { fid, name, type: f.type.slice(0, 100), size: f.size };
    const held: Held = { file: f, meta, encrypt: readEnc(this.store), ts: Date.now(), uploaded: false };
    if (!addCapped(this.held, fid, held, MAX_HELD)) {
      this.d.say("Too many files shared on this network; sending through the server.");
      return false;
    }
    this.pace.push(fid, () => void this.announce(fid, held));
    this.render();
    return true;
  }

  private announceSoon(): void {
    if (this.held.size === 0) return;
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      for (const [fid, h] of this.held) this.pace.push(fid, () => void this.announce(fid, h));
    }, ANNOUNCE_DELAY_MS);
  }

  private async announce(fid: string, h: Held): Promise<void> {
    const key = this.d.key();
    const self = this.d.self();
    if (!key || !self) return;
    try {
      const data = await sealAnnounce(key, this.d.rid(), self, { fid, name: h.meta.name, type: h.meta.type, size: h.meta.size, enc: h.encrypt, ts: h.ts });
      if (this.held.get(fid) === h) this.d.send("local-file", data);
    } catch {
      this.d.say("Could not share a file on this network.");
      this.held.delete(fid);
      this.render();
    }
  }

  private attach(peer: string, ch: RTCDataChannel): void {
    const key = this.d.key();
    if (!key) return;
    const stop = serve(ch, (fid) => this.lookup(fid), { key, rid: this.d.rid(), onGet: (fid) => this.gate.noteGet(peer, fid, Date.now()) });
    const end = () => {
      stop();
      this.stops.delete(ch);
      ch.removeEventListener("close", end);
    };
    this.stops.set(ch, end);
    ch.addEventListener("close", end);
  }

  private lookup(fid: string): ShareEntry | undefined {
    const h = this.held.get(fid);
    return h ? { file: h.file, meta: h.meta, encrypt: h.encrypt } : undefined;
  }

  // only after that peer really tried: a plain "upload" is not enough
  private onUploadAsk(peer: string, fid: string): void {
    const h = this.held.get(fid);
    if (!h || h.uploaded || !this.gate.allow(peer, fid, Date.now())) return;
    this.uploadHeld(h);
  }

  private uploadHeld(h: Held): void {
    if (h.uploaded) return;
    h.uploaded = true;
    this.d.uploadNow(h.file);
    this.render();
  }

  private async stopSharing(fid: string): Promise<void> {
    this.held.delete(fid);
    this.render();
    const key = this.d.key();
    const self = this.d.self();
    if (!key || !self) return;
    try {
      this.d.send("local-gone", await sealGone(key, this.d.rid(), self, fid));
    } catch {
      // peers drop the entry when this device leaves
    }
  }

  async onLocalFile(from: string, data: string): Promise<void> {
    const key = this.d.key();
    if (!key || !from) return;
    const my = this.raw;
    const rid = this.d.rid();
    const a = await openAnnounce(key, rid, from, data);
    if (!a || my !== this.raw || this.d.key() !== key || this.d.rid() !== rid) return;
    // an existing entry is updated in place: a running download holds it
    if (mergeRemote(this.remote, from, a, this.held.has(a.fid), MAX_REMOTE, () => ({ from, a })) !== "ignored") this.render();
  }

  async onLocalGone(from: string, data: string): Promise<void> {
    const key = this.d.key();
    if (!key) return;
    const fid = await openGone(key, this.d.rid(), from, data);
    const r = fid ? this.remote.get(fid) : undefined;
    if (!fid || !r || r.from !== from) return;
    r.dl?.abort.abort();
    this.remote.delete(fid);
    this.render();
  }

  dropFrom(from: string): void {
    for (const r of this.remote.values()) if (r.from === from) r.dl?.abort.abort();
    dropSender(this.remote, from);
    this.render();
  }

  private async download(r: Remote): Promise<void> {
    const key = this.d.key();
    const rid = this.d.rid();
    const { from, a } = r;
    if (!key || r.dl) return;
    const dl: Dl = { abort: new AbortController(), pct: 0, text: `0 B of ${formatSize(a.size)}` };
    r.dl = dl;
    const onProgress = (p: DownloadProgress) => setDl(dl, p);
    const meta: FileMeta = { fid: a.fid, name: a.name, type: a.type, size: a.size };
    // saveDownload must start inside the click: the file picker needs the gesture
    const saving = saveDownload({
      key,
      rid,
      entryId: a.fid,
      meta,
      signal: dl.abort.signal,
      onProgress,
      source: (signal) =>
        localSource(
          () => this.d.rtc.channel(from) as Promise<ChannelLike>,
          (ch) =>
            pull(ch, {
              key,
              rid,
              fid: a.fid,
              size: a.size,
              enc: a.enc,
              signal,
              onProgress: (p) =>
                onProgress({ received: p.done, total: p.total, bytesPerSec: p.bps, etaSec: p.bps > 0 ? Math.ceil((p.total - p.done) / p.bps) : 0 }),
            }),
          signal,
        ),
    });
    this.render();
    try {
      await saving;
    } catch (err) {
      if (!dl.abort.signal.aborted) this.failed(r, err);
    } finally {
      if (r.dl === dl) r.dl = undefined;
      this.render();
    }
  }

  private failed(r: Remote, err: unknown): void {
    const who = this.d.nameOf(r.from) || "the other device";
    if (shouldFallback(err)) {
      this.d.say(`Could not reach ${who} directly. Asking it to upload through the server...`);
      void this.d.rtc.signal(r.from, { k: "upload", fid: r.a.fid });
    } else {
      this.d.say(err instanceof UserError ? err.message : "could not download or decrypt the file");
    }
  }

  render(): void {
    const items = [
      ...heldRows(this.held, (fid) => void this.stopSharing(fid), (h) => this.uploadHeld(h)),
      ...remoteRows(this.remote, this.d.nameOf, (r) => void this.download(r)),
    ];
    this.d.list.replaceChildren(...items);
    this.d.box.hidden = items.length === 0;
  }
}
