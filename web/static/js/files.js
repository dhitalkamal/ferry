import { GoneSet, UserError } from "./races.js";
import { decryptBytes, decryptMeta, encryptBytes, encryptMeta, fileAad, newFid } from "./crypto.js";
// the server limit is 25 MiB of ciphertext, and encryption adds iv + tag
const SEAL_OVERHEAD = 12 + 16;
export const MAX_FILE_BYTES = 25 * 1024 * 1024 - SEAL_OVERHEAD;
const MAX_NAME_CHARS = 200;
const MAX_META_CHARS = 2048;
export function formatSize(n) {
    if (n < 1024)
        return `${n} B`;
    if (n < 1024 * 1024)
        return `${(n / 1024).toFixed(1)} KiB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}
export function formatLeft(ms) {
    if (ms <= 0)
        return "expired";
    const hours = Math.floor(ms / 3_600_000);
    if (hours >= 1)
        return `expires in ${hours} h`;
    const mins = Math.ceil(ms / 60_000);
    return `expires in ${mins} min`;
}
export class FileShare {
    els;
    rid = "";
    key = null;
    rows = new Map();
    gen = 0; // bumped when rid or key change, so late decrypts are dropped
    queue = [];
    uploading = false;
    tick;
    gone = new GoneSet();
    constructor(els) {
        this.els = els;
        els.pick.addEventListener("click", () => els.input.click());
        els.input.addEventListener("change", () => {
            this.enqueue(Array.from(els.input.files ?? []));
            els.input.value = "";
        });
        for (const t of ["dragenter", "dragover"]) {
            els.zone.addEventListener(t, (ev) => {
                ev.preventDefault();
                if (this.key)
                    els.zone.classList.add("over");
            });
        }
        for (const t of ["dragleave", "drop"]) {
            els.zone.addEventListener(t, () => els.zone.classList.remove("over"));
        }
        els.zone.addEventListener("drop", (ev) => {
            ev.preventDefault();
            this.enqueue(Array.from(ev.dataTransfer?.files ?? []));
        });
        // keeps "expires in" fresh and drops entries that ran out
        this.tick = window.setInterval(() => this.render(), 30_000);
        this.applyEnabled();
    }
    setRid(rid) {
        this.rid = rid;
        this.gen++;
        this.queue = [];
        this.gone.clear();
        this.rows.clear();
        this.render();
    }
    setKey(key) {
        this.key = key;
        this.gen++;
        this.applyEnabled();
        for (const r of this.rows.values())
            this.decryptRow(r);
        this.render();
    }
    setList(entries) {
        this.rows.clear();
        for (const e of entries)
            this.addRow(e);
        this.render();
    }
    add(entry) {
        // a delete can overtake the add; a late add for a deleted id is dropped
        if (this.gone.has(entry.id, Date.now()))
            return;
        this.addRow(entry);
        this.render();
    }
    remove(id) {
        this.gone.add(id, Date.now());
        this.rows.delete(id);
        this.render();
    }
    addRow(entry) {
        const row = { entry, meta: undefined };
        this.rows.set(entry.id, row);
        this.decryptRow(row);
    }
    decryptRow(row) {
        const key = this.key;
        if (!key) {
            row.meta = null;
            return;
        }
        row.meta = undefined;
        const my = this.gen;
        decryptMeta(key, this.rid, row.entry.meta).then((m) => this.settle(my, row, m), () => this.settle(my, row, null));
    }
    settle(gen, row, meta) {
        if (gen !== this.gen || this.rows.get(row.entry.id) !== row)
            return;
        row.meta = meta;
        this.render();
    }
    applyEnabled() {
        const on = this.key !== null;
        this.els.pick.disabled = !on;
        this.els.input.disabled = !on;
        this.els.zone.classList.toggle("disabled", !on);
    }
    enqueue(files) {
        if (!this.key) {
            this.els.say("waiting for the room key; files cannot be shared yet");
            return;
        }
        for (const f of files) {
            if (f.size > MAX_FILE_BYTES) {
                this.els.say(`${f.name} is over 25 MiB and was not sent`);
                continue;
            }
            this.queue.push(f);
        }
        void this.pump();
    }
    async pump() {
        if (this.uploading)
            return;
        this.uploading = true;
        try {
            let f;
            while ((f = this.queue.shift())) {
                try {
                    await this.upload(f);
                }
                catch (err) {
                    this.els.say(err instanceof UserError ? err.message : "upload failed");
                }
            }
        }
        finally {
            this.uploading = false;
            this.els.progress.hidden = true;
        }
    }
    async upload(file) {
        const key = this.key;
        const rid = this.rid;
        const my = this.gen;
        if (!key)
            throw new UserError("waiting for the room key");
        this.els.say("");
        const name = Array.from(file.name).slice(0, MAX_NAME_CHARS).join("");
        const fid = newFid();
        const meta = await encryptMeta(key, rid, { fid, name, type: file.type, size: file.size });
        if (meta.length > MAX_META_CHARS)
            throw new UserError(`${file.name} has too long a name`);
        const body = await encryptBytes(key, fileAad(rid, fid), new Uint8Array(await file.arrayBuffer()));
        if (my !== this.gen)
            throw new UserError("room changed; upload cancelled");
        const bar = this.els.progress;
        bar.hidden = false;
        bar.value = 0;
        await new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open("POST", `/api/rooms/${rid}/files`);
            xhr.setRequestHeader("X-Meta", meta);
            xhr.setRequestHeader("Content-Type", "application/octet-stream");
            xhr.upload.onprogress = (ev) => {
                if (ev.lengthComputable)
                    bar.value = ev.loaded / ev.total;
            };
            xhr.onerror = () => reject(new UserError(`could not upload ${name}: network error`));
            xhr.onload = () => {
                if (xhr.status === 201)
                    resolve();
                else if (xhr.status === 413)
                    reject(new UserError(`${name} is over 25 MiB and was not sent`));
                else if (xhr.status === 507)
                    reject(new UserError("this room is full (20 files or 100 MiB); delete a file first"));
                else
                    reject(new UserError(`could not upload ${name} (server said ${xhr.status})`));
            };
            xhr.send(body);
        });
    }
    async download(row) {
        const key = this.key;
        const rid = this.rid;
        if (!key || !row.meta)
            return;
        try {
            const resp = await fetch(`/api/rooms/${rid}/files/${row.entry.id}`, { cache: "no-store" });
            if (resp.status === 404)
                throw new UserError("the file has expired or was deleted");
            if (!resp.ok)
                throw new Error("download failed");
            const plain = await decryptBytes(key, fileAad(rid, row.meta.fid), new Uint8Array(await resp.arrayBuffer()));
            const url = URL.createObjectURL(new Blob([plain], { type: "application/octet-stream" }));
            const a = document.createElement("a");
            a.href = url;
            a.download = row.meta.name;
            document.body.append(a);
            a.click();
            a.remove();
            window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
        }
        catch (err) {
            this.els.say(err instanceof UserError ? err.message : "could not download or decrypt the file");
        }
    }
    async del(row) {
        try {
            const resp = await fetch(`/api/rooms/${this.rid}/files/${row.entry.id}`, { method: "DELETE" });
            if (!resp.ok && resp.status !== 404)
                throw new Error("delete failed");
        }
        catch {
            this.els.say("could not delete the file");
        }
        // the file-gone message updates the list for every device
    }
    render() {
        const now = Date.now();
        const rows = Array.from(this.rows.values())
            .filter((r) => Date.parse(r.entry.expires) > now)
            .sort((a, b) => Date.parse(a.entry.expires) - Date.parse(b.entry.expires));
        const items = rows.map((row) => {
            const li = document.createElement("li");
            const info = document.createElement("span");
            info.className = "file-info";
            const name = document.createElement("strong");
            const sub = document.createElement("span");
            sub.className = "file-sub";
            const left = formatLeft(Date.parse(row.entry.expires) - now);
            if (row.meta) {
                name.textContent = row.meta.name;
                sub.textContent = `${formatSize(row.meta.size)} - ${left}`;
            }
            else if (row.meta === undefined) {
                name.textContent = "...";
                sub.textContent = left;
            }
            else {
                name.textContent = "encrypted file (no key)";
                sub.textContent = `${formatSize(row.entry.size)} - ${left}`;
            }
            info.append(name, sub);
            li.append(info);
            const dl = document.createElement("button");
            dl.type = "button";
            dl.textContent = "Download";
            dl.disabled = !row.meta;
            dl.addEventListener("click", () => void this.download(row));
            const rm = document.createElement("button");
            rm.type = "button";
            rm.textContent = "Delete";
            rm.addEventListener("click", () => void this.del(row));
            li.append(dl, rm);
            return li;
        });
        this.els.list.replaceChildren(...items);
    }
}
