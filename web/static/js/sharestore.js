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
export async function readShared(id) {
    const db = await openDb();
    try {
        const v = await new Promise((resolve, reject) => {
            const req = db.transaction(STORE).objectStore(STORE).get(id);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        if (!v || typeof v !== "object")
            return null;
        const o = v;
        return {
            title: typeof o.title === "string" ? o.title : "",
            text: typeof o.text === "string" ? o.text : "",
            url: typeof o.url === "string" ? o.url : "",
            files: Array.isArray(o.files) ? o.files.filter((f) => f instanceof File) : [],
        };
    }
    finally {
        db.close();
    }
}
export async function deleteShared(id) {
    const db = await openDb();
    try {
        await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, "readwrite");
            tx.objectStore(STORE).delete(id);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }
    finally {
        db.close();
    }
}
