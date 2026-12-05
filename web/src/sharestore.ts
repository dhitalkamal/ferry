// Reads and removes what sw.js stored for a share. Nothing here touches the network.
export interface SharedItem {
  title: string;
  text: string;
  url: string;
  files: File[];
}

const DB = "ferry-share";
const STORE = "items";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function readShared(id: string): Promise<SharedItem | null> {
  const db = await openDb();
  try {
    const v = await new Promise<unknown>((resolve, reject) => {
      const req = db.transaction(STORE).objectStore(STORE).get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (!v || typeof v !== "object") return null;
    const o = v as Partial<SharedItem>;
    return {
      title: typeof o.title === "string" ? o.title : "",
      text: typeof o.text === "string" ? o.text : "",
      url: typeof o.url === "string" ? o.url : "",
      files: Array.isArray(o.files) ? o.files.filter((f): f is File => f instanceof File) : [],
    };
  } finally {
    db.close();
  }
}

export async function deleteShared(id: string): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
