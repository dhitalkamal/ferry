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

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (ev) => ev.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (ev) => {
  const url = new URL(ev.request.url);
  if (ev.request.method === "POST" && url.origin === self.location.origin && url.pathname === "/share-target") {
    ev.respondWith(takeShare(ev.request).catch(() => Response.redirect("/", 303)));
  }
  // everything else: no respondWith, so the browser goes to the network
});
