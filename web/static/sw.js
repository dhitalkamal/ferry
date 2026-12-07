// No caching on purpose: the server sends no-store so deploys are never
// stale. This worker exists so the app is installable and to catch shares.
const DB = "ferry-share";
const STORE = "items";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function put(id, value) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(value, id);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}

function newId() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function takeShare(request) {
  const form = await request.formData();
  const field = (n) => {
    const v = form.get(n);
    return typeof v === "string" ? v : "";
  };
  const files = form.getAll("files").filter((f) => typeof f !== "string");
  const id = newId();
  await put(id, { title: field("title"), text: field("text"), url: field("url"), files });
  return Response.redirect(`/?shared=${id}`, 303);
}

// streamed downloads: the page registers a token with a MessagePort, then
// navigates a hidden iframe to /dl/<token>. The page decrypts; this worker
// only relays plaintext chunks and never sees the key.
const DL_TTL_MS = 60000; // a token never fetched is dropped
const DL_IDLE_MS = 45000; // no word from the page while a chunk is wanted
const dls = new Map();

function dropDownload(id) {
  const d = dls.get(id);
  if (!d) return;
  clearTimeout(d.ttl);
  dls.delete(id);
}

self.addEventListener("message", (ev) => {
  const d = ev.data;
  if (!d || d.type !== "download" || !d.port) return;
  const id = d.id;
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(id) || dls.has(id)) return;
  const port = d.port;
  const entry = {
    port,
    name: String(d.name || "download"),
    size: Number(d.size),
    disposition: typeof d.disposition === "string" ? d.disposition.replace(/[\r\n]/g, "") : "attachment",
    at: Date.now(),
    ttl: setTimeout(() => {
      dls.delete(id);
      port.postMessage({ type: "expired" });
      port.close();
    }, DL_TTL_MS),
  };
  dls.set(id, entry);
  // until the iframe fetches, the only thing the page can say is "error"
  port.onmessage = (m) => {
    if (m.data && m.data.type === "error") {
      dropDownload(id);
      port.close();
    }
  };
  port.postMessage({ type: "ready" });
});

function downloadResponse(id) {
  const d = dls.get(id);
  if (!d || Date.now() - d.at > DL_TTL_MS || !Number.isSafeInteger(d.size) || d.size < 0) {
    dropDownload(id);
    return new Response("not found", { status: 404 });
  }
  dropDownload(id); // a token works once
  const port = d.port;
  let waiter = null;
  let idle;
  let over = false;
  const finish = () => {
    over = true;
    clearTimeout(idle);
    port.onmessage = null;
    port.close();
  };
  const arm = () => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      if (waiter) fail(new Error("the page stopped responding"));
    }, DL_IDLE_MS);
  };
  const fail = (err) => {
    if (over) return;
    const w = waiter;
    waiter = null;
    finish();
    if (w) {
      w.ctrl.error(err);
      w.resolve();
    }
  };
  const body = new ReadableStream({
    start() {
      port.onmessage = (m) => {
        const msg = m.data || {};
        if (over) return;
        if (msg.type === "ping") {
          if (waiter) arm();
        } else if (msg.type === "chunk" && waiter) {
          const w = waiter;
          waiter = null;
          clearTimeout(idle);
          w.ctrl.enqueue(new Uint8Array(msg.data));
          w.resolve();
        } else if (msg.type === "end" && waiter) {
          const w = waiter;
          waiter = null;
          finish();
          w.ctrl.close();
          w.resolve();
        } else if (msg.type === "error") {
          fail(new Error(String(msg.message || "download failed")));
        }
      };
      port.postMessage({ type: "started" });
    },
    pull(ctrl) {
      if (over) return undefined;
      return new Promise((resolve) => {
        waiter = { ctrl, resolve };
        arm();
        port.postMessage({ type: "pull" });
      });
    },
    cancel() {
      if (!over) port.postMessage({ type: "cancel" });
      finish();
    },
  });
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": d.disposition,
      "Content-Length": String(d.size),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (ev) => ev.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (ev) => {
  const url = new URL(ev.request.url);
  if (ev.request.method === "POST" && url.origin === self.location.origin && url.pathname === "/share-target") {
    ev.respondWith(takeShare(ev.request).catch(() => Response.redirect("/", 303)));
  }
  if (ev.request.method === "GET" && url.origin === self.location.origin && url.pathname.startsWith("/dl/")) {
    ev.respondWith(downloadResponse(url.pathname.slice(4)));
    return;
  }
  // everything else: no respondWith, so the browser goes to the network
});
