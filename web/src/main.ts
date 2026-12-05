import {
  b64uDecode,
  confirmCode,
  decrypt,
  encrypt,
  exportRoomKey,
  generateRoomKey,
  importRoomKey,
  makeGrant,
  makeRequest,
  openGrant,
  type Request as KeyRequest,
} from "./crypto.js";
import { FileShare, type FileEntry } from "./files.js";
import { decide } from "./keyplan.js";
import { Socket } from "./socket.js";
import { debounce, formatCode, formatCountdown, promptBox, setLock, setStatus, setText } from "./ui.js";

const CODE_TTL_MS = 5 * 60 * 1000;
const RID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const REQUEST_TTL_MS = 2 * 60 * 1000;
const MAX_TEXT_BYTES = 64 * 1024;

function el<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

const clip = el<HTMLTextAreaElement>("clip");
const status = el("status");
const linkBtn = el<HTMLButtonElement>("link-btn");
const leaveBtn = el<HTMLButtonElement>("leave-btn");
const panel = el("link-panel");
const codeEl = el("link-code");
const timerEl = el("link-timer");
const qrCanvas = el<HTMLCanvasElement>("link-qr");
const codeForm = el<HTMLFormElement>("code-form");
const codeInput = el<HTMLInputElement>("code-input");
const notice = el("notice");
const lock = el("lock");
const waiting = el("waiting");
const approvals = el("approvals");
const dropZone = el("drop-zone");
const pickBtn = el<HTMLButtonElement>("pick-btn");
const fileInput = el<HTMLInputElement>("file-input");
const fileList = el("file-list");
const uploadBar = el<HTMLProgressElement>("upload-bar");

// #room=<rid>&k=<key>; the fragment never goes to the server
function parseHash(): { rid: string; k: string } | null {
  const p = new URLSearchParams(location.hash.slice(1));
  const rid = p.get("room");
  if (!rid || !RID_PATTERN.test(rid)) return null;
  return { rid, k: p.get("k") ?? "" };
}

function storedKey(rid: string): string | null {
  try {
    return localStorage.getItem(`wifi-clip:key:${rid}`);
  } catch {
    return null;
  }
}

function storeKey(rid: string, raw: string | null): void {
  try {
    if (raw === null) localStorage.removeItem(`wifi-clip:key:${rid}`);
    else localStorage.setItem(`wifi-clip:key:${rid}`, raw);
  } catch {
    // storage may be blocked; the key then lasts until the tab closes
  }
}

function drawQR(canvas: HTMLCanvasElement, text: string): void {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 2;
  const scale = 5;
  const size = (n + quiet * 2) * scale;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = "#000";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
    }
  }
}

if (clip && status && linkBtn && leaveBtn && panel && codeEl && timerEl && qrCanvas && codeForm && codeInput && notice && lock && waiting && approvals && dropZone && pickBtn && fileInput && fileList && uploadBar) {
  status.textContent = "connecting...";
  let peers = 1;
  let rid = "";
  let linked = false;
  // set while a code join is in flight; the code is single use, so on hello
  // the socket switches to ?room= for reconnects
  let joiningCode = false;
  let countdown: number | undefined;

  // key state
  let roomKey: CryptoKey | null = null;
  let peersKnown = false; // first peers message after the current hello
  let keyReady = false; // false while the stored key for this rid is loading
  let requesting: { req: KeyRequest; timer: number } | null = null;
  let confirming = false; // a grant was opened and awaits the user's check
  let incoming: string | null = null; // latest ciphertext seen, kept until a key arrives
  let epoch = 0; // bumped on every hello so stale async work is dropped
  let hashInfo = parseHash();
  const approvalBoxes = new Map<string, HTMLElement>();

  const say = (msg: string) => {
    notice.textContent = msg;
  };

  const share = new FileShare({
    zone: dropZone,
    pick: pickBtn,
    input: fileInput,
    list: fileList,
    progress: uploadBar,
    say,
  });

  const parseEntry = (data: string): FileEntry | null => {
    try {
      const e = JSON.parse(data) as Partial<FileEntry>;
      if (typeof e.id !== "string" || typeof e.meta !== "string" || typeof e.size !== "number" || typeof e.expires !== "string") return null;
      return { id: e.id, meta: e.meta, size: e.size, expires: e.expires };
    } catch {
      return null;
    }
  };

  const refreshStatus = (connected: boolean) => {
    setStatus(status, connected, peers, linked);
    leaveBtn.hidden = !linked;
  };

  const socket = new Socket({
    onOpen: () => refreshStatus(true),
    onClose: () => {
      if (joiningCode) {
        // the join failed after the check passed; go back to the old room
        joiningCode = false;
        socket.query = linked ? `room=${rid}` : "";
        say("could not join, try again");
      }
      peersKnown = false;
      refreshStatus(false);
    },
    onMessage: (m) => {
      if (m.type === "text") {
        incoming = m.data;
        void showIncoming();
      } else if (m.type === "files") {
        try {
          const list = JSON.parse(m.data) as unknown;
          const entries = Array.isArray(list) ? list.map((x) => parseEntry(JSON.stringify(x))) : [];
          share.setList(entries.filter((e): e is FileEntry => e !== null));
        } catch {
          share.setList([]);
        }
      } else if (m.type === "file") {
        const e = parseEntry(m.data);
        if (e) share.add(e);
      } else if (m.type === "file-gone") {
        share.remove(m.data);
      } else if (m.type === "peers") {
        peers = Number(m.data) || 1;
        peersKnown = true;
        refreshStatus(true);
        if (keyReady) void seekKey();
      } else if (m.type === "key-request") {
        void onKeyRequest(m.from, m.data);
      } else if (m.type === "key-grant") {
        void onKeyGrant(m.data);
      } else if (m.type === "hello") {
        rid = m.data;
        peersKnown = false;
        share.setRid(rid);
        void loadKey(rid);
        if (joiningCode) {
          joiningCode = false;
          linked = true;
          socket.query = `room=${rid}`;
          history.replaceState(null, "", `#room=${rid}`);
          say("");
        }
        refreshStatus(true);
      } else if (m.type === "pair-code") {
        void showCode(m.data);
      }
    },
  });


  function applyKey(key: CryptoKey | null): void {
    roomKey = key;
    share.setKey(key);
    clip!.readOnly = key === null;
    setLock(lock!, key !== null);
  }

  function clearRequest(): void {
    if (requesting) window.clearTimeout(requesting.timer);
    requesting = null;
    confirming = false;
    waiting!.hidden = true;
    waiting!.replaceChildren();
    approvalBoxes.forEach((b) => b.remove());
    approvalBoxes.clear();
  }

  async function showIncoming(): Promise<void> {
    if (incoming === null || !roomKey) return;
    try {
      setText(clip!, await decrypt(roomKey, rid, incoming));
    } catch {
      say("could not decrypt a message from another device");
    }
  }

  // runs on every hello: stored key, then the link fragment, else none yet
  async function loadKey(forRid: string): Promise<void> {
    const my = ++epoch;
    keyReady = false;
    clearRequest();
    applyKey(null);
    let raw = storedKey(forRid);
    if (!raw && hashInfo && hashInfo.rid === forRid && hashInfo.k) raw = hashInfo.k;
    let key: CryptoKey | null = null;
    if (raw) {
      try {
        key = await importRoomKey(raw);
      } catch {
        storeKey(forRid, null);
      }
    }
    if (my !== epoch) return;
    if (hashInfo && hashInfo.rid === forRid) {
      // drop the key from the address bar once it is imported
      hashInfo = null;
      history.replaceState(null, "", `#room=${forRid}`);
    }
    keyReady = true;
    if (key) {
      storeKey(forRid, raw);
      applyKey(key);
      await showIncoming();
    } else {
      await seekKey();
    }
  }

  // alone: make a key. Not alone: ask the others for it.
  async function seekKey(): Promise<void> {
    if (confirming) return;
    const plan = decide({ hasKey: roomKey !== null, keyLoaded: keyReady, peersKnown, peers, requesting: requesting !== null });
    if (plan === "wait" || plan === "none") return;
    const my = epoch;
    if (plan === "generate") {
      const key = await generateRoomKey();
      if (my !== epoch || roomKey) return;
      await adopt(key);
      return;
    }
    const req = await makeRequest();
    if (my !== epoch || roomKey || requesting) return;
    const timer = window.setTimeout(() => {
      // a new request uses a fresh key pair
      requesting = null;
      void seekKey();
    }, REQUEST_TTL_MS);
    requesting = { req, timer };
    waiting!.hidden = false;
    waiting!.textContent = "Waiting for approval. Approve this device on one that is already in.";
    socket.send({ type: "key-request", from: "", data: req.pub });
  }

  async function adopt(key: CryptoKey): Promise<void> {
    const raw = await exportRoomKey(key);
    storeKey(rid, raw);
    clearRequest();
    applyKey(key);
    await showIncoming();
  }

  async function onKeyRequest(from: string, pub: string): Promise<void> {
    if (!roomKey || !from) return;
    const my = epoch;
    let mine: KeyRequest;
    let code: string;
    try {
      if (b64uDecode(pub).length !== 65) return;
      mine = await makeRequest();
      code = await confirmCode(mine.pub, pub);
    } catch {
      return;
    }
    if (my !== epoch || !roomKey) return;
    approvalBoxes.get(from)?.remove();
    const key = roomKey;
    const done = () => {
      window.clearTimeout(timer);
      box.remove();
      approvalBoxes.delete(from);
    };
    const box = promptBox(`A device wants to join - code ${code}`, [
      [
        "Approve",
        async () => {
          done();
          try {
            const g = await makeGrant(key, rid, pub, mine);
            socket.send({ type: "key-grant", from: "", to: from, data: g.data });
          } catch {
            say("could not approve that device");
          }
        },
      ],
      ["Deny", done],
    ]);
    const timer = window.setTimeout(done, REQUEST_TTL_MS);
    approvalBoxes.set(from, box);
    approvals!.append(box);
  }

  // the first grant wins; the user compares the code before the key is kept
  async function onKeyGrant(data: string): Promise<void> {
    if (roomKey || !requesting || confirming) return;
    const my = epoch;
    let opened: { key: CryptoKey; code: string };
    try {
      opened = await openGrant(requesting.req, rid, data);
    } catch {
      return;
    }
    if (my !== epoch || roomKey || confirming) return;
    confirming = true;
    window.clearTimeout(requesting.timer);
    const retry = () => {
      confirming = false;
      requesting = null;
      waiting!.hidden = true;
      void seekKey();
    };
    waiting!.hidden = false;
    waiting!.replaceChildren(
      promptBox(`Waiting for approval - code ${opened.code}. Same code on the other screen?`, [
        ["Yes, join", () => void adopt(opened.key)],
        ["No", retry],
      ]),
    );
  }

  function stopCountdown(): void {
    window.clearInterval(countdown);
    countdown = undefined;
  }

  async function showCode(code: string): Promise<void> {
    stopCountdown();
    codeEl!.textContent = formatCode(code);
    const k = roomKey ? `&k=${await exportRoomKey(roomKey)}` : "";
    drawQR(qrCanvas!, `${location.origin}/#room=${rid}${k}`);
    const end = Date.now() + CODE_TTL_MS;
    const tick = () => {
      const left = end - Date.now();
      if (left <= 0) {
        stopCountdown();
        timerEl!.textContent = "expired";
        return;
      }
      timerEl!.textContent = formatCountdown(left);
    };
    tick();
    countdown = window.setInterval(tick, 1000);
  }

  linkBtn.addEventListener("click", () => {
    if (!panel.hidden) {
      panel.hidden = true;
      stopCountdown();
      return;
    }
    panel.hidden = false;
    codeEl.textContent = "...";
    timerEl.textContent = "";
    socket.send({ type: "pair-create", from: "", data: "" });
  });

  leaveBtn.addEventListener("click", () => {
    storeKey(rid, null);
    epoch++;
    keyReady = false;
    clearRequest();
    applyKey(null);
    incoming = null;
    setText(clip, "");
    history.replaceState(null, "", location.pathname + location.search);
    linked = false;
    joiningCode = false;
    socket.query = "";
    panel.hidden = true;
    stopCountdown();
    say("");
    socket.reconnect();
  });

  codeForm.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const code = codeInput.value.trim();
    if (!code) return;
    say("");
    // a plain request tells us why a code is refused, which a failed
    // WebSocket handshake hides; it does not use up the code
    const q = `code=${encodeURIComponent(code)}`;
    let resp: Response;
    try {
      resp = await fetch(`/ws?${q}`);
    } catch {
      say("could not reach the server");
      return;
    }
    if (resp.status === 404) {
      say("code not found or expired");
    } else if (resp.status === 429) {
      say("too many tries, wait a minute");
    } else if (resp.status === 204) {
      codeInput.value = "";
      joiningCode = true;
      socket.query = q;
      socket.reconnect();
    } else {
      say("could not join, try again");
    }
  });

  applyKey(null);
  if (hashInfo) {
    linked = true;
    rid = hashInfo.rid;
    socket.query = `room=${hashInfo.rid}`;
  }
  refreshStatus(false);
  status.textContent = "connecting...";

  const sendText = debounce(async () => {
    if (!roomKey) return;
    if (new TextEncoder().encode(clip.value).length > MAX_TEXT_BYTES) {
      say("text is over 64 KiB and was not sent");
      return;
    }
    say("");
    socket.send({ type: "text", from: "", data: await encrypt(roomKey, rid, clip.value) });
  }, 300);
  clip.addEventListener("input", sendText);
  socket.connect();
}
