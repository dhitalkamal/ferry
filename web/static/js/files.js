import { GoneSet, Limiter, UserError, withinCap } from "./races.js";
import { decryptBytes, decryptMeta, fileAad, isChunked } from "./crypto.js";
import { CHUNK_OVERHEAD, MAX_FILE_BYTES, openChunk } from "./chunks.js";
import { UploadCancelled, uploadFile } from "./uploader.js";
import { saveDownload } from "./save.js";
import { pollFor, sameRid, sameRoomState } from "./resume.js";
import { MAX_THUMB_BYTES, thumbEligible } from "./thumb.js";
const SEAL_OVERHEAD = CHUNK_OVERHEAD;
const MAX_NAME_CHARS = 200;
export function formatSize(n) {
    if (n < 1024)
        return `${n} B`;
    if (n < 1024 * 1024)
        return `${(n / 1024).toFixed(1)} KiB`;
    if (n < 1024 ** 3)
        return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
    return `${(n / 1024 ** 3).toFixed(1)} GiB`;
}
export function formatRate(bps) {
    return `${formatSize(Math.round(bps))}/s`;
}
export function formatEta(sec) {
    if (sec < 60)
        return `${Math.max(1, sec)} s left`;
    if (sec < 3600)
        return `${Math.ceil(sec / 60)} min left`;
    return `${Math.floor(sec / 3600)} h ${Math.ceil((sec % 3600) / 60)} min left`;
}
export function progressText(p) {
    const head = `${formatSize(p.sent)} of ${formatSize(p.total)}`;
    if (p.state === "offline")
        return `${head} - waiting for network...`;
    if (p.state === "retrying")
        return `${head} - reconnecting...`;
    if (p.state === "finishing")
        return `${head} - finishing...`;
    if (p.bytesPerSec <= 0)
        return head;
    return `${head} - ${formatRate(p.bytesPerSec)} - ${p.etaSec > 0 ? formatEta(p.etaSec) : "..."}`;
}
export function downloadText(p) {
    const head = `${formatSize(p.received)} of ${formatSize(p.total)}`;
    if (p.bytesPerSec <= 0)
        return head;
    return `${head} - ${formatRate(p.bytesPerSec)} - ${p.etaSec > 0 ? formatEta(p.etaSec) : "..."}`;
}
export const OLD_FORMAT = "old format, cannot open";
export function formatLeft(ms) {
    if (ms <= 0)
        return "expired";
    const hours = Math.floor(ms / 3_600_000);
    if (hours >= 1)
        return `${hours} h left`;
    const mins = Math.ceil(ms / 60_000);
    return `${mins} min left`;
}
// "img", "pdf" or "doc": picks the row icon from the decrypted mime type
export function fileKind(type) {
    if (type.startsWith("image/"))
        return "img";
    if (type === "application/pdf")
        return "pdf";
    return "doc";
}
function hasFiles(ev) {
    return Array.from(ev.dataTransfer?.types ?? []).includes("Files") || (ev.dataTransfer?.files.length ?? 0) > 0;
}
function svgIcon(id) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `#${id}`);
    svg.append(use);
    return svg;
}
// metered connection: do not fetch images on our own
function saveData() {
    const c = navigator.connection;
    return c?.saveData === true;
}
// reads the body but gives up (null) once it passes cap bytes
async function readCapped(resp, cap) {
    if (!resp.body) {
        const all = new Uint8Array(await resp.arrayBuffer());
        return withinCap(null, all.length, cap) ? all : null;
    }
    const reader = resp.body.getReader();
    const parts = [];
    let n = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done)
            break;
        n += value.length;
        if (!withinCap(null, n, cap)) {
            await reader.cancel();
            return null;
        }
        parts.push(value);
    }
    const out = new Uint8Array(n);
    let at = 0;
    for (const p of parts) {
        out.set(p, at);
        at += p.length;
    }
    return out;
}
export class FileShare {
    els;
    rid = "";
    key = null;
    keyRaw = null;
    rows = new Map();
    gen = 0; // bumped when rid or key change, so late decrypts are dropped
    queue = [];
    uploading = false;
    uploads = [];
    tick;
    gone = new GoneSet();
    previewRow = null;
    thumbLimit = new Limiter(2);
    // true means the file was taken for a local transfer instead of an upload
    routeFile;
    constructor(els) {
        this.els = els;
        els.pick.addEventListener("click", () => els.input.click());
        els.input.addEventListener("change", () => {
            this.enqueue(Array.from(els.input.files ?? []));
            els.input.value = "";
        });
        // the whole page takes drops, not only the card
        let depth = 0;
        const hide = () => {
            depth = 0;
            els.overlay.classList.remove("show");
        };
        document.addEventListener("dragenter", (ev) => {
            if (!hasFiles(ev))
                return;
            ev.preventDefault();
            depth++;
            if (this.key)
                els.overlay.classList.add("show");
        });
        document.addEventListener("dragover", (ev) => {
            if (!hasFiles(ev))
                return;
            ev.preventDefault();
            if (ev.dataTransfer)
                ev.dataTransfer.dropEffect = this.key ? "copy" : "none";
        });
        document.addEventListener("dragleave", () => {
            depth = Math.max(0, depth - 1);
            if (depth === 0)
                els.overlay.classList.remove("show");
        });
        document.addEventListener("drop", (ev) => {
            if (!hasFiles(ev))
                return;
            ev.preventDefault();
            hide();
            this.enqueue(Array.from(ev.dataTransfer?.files ?? []));
        });
        window.addEventListener("blur", hide);
        // keeps "expires in" fresh and drops entries that ran out
        this.tick = window.setInterval(() => this.render(), 30_000);
        this.applyEnabled();
        const pv = els.preview;
        if (pv) {
            pv.close.addEventListener("click", () => this.closePreview());
            pv.download.addEventListener("click", () => {
                if (this.previewRow)
                    void this.download(this.previewRow);
            });
        }
    }
    closePreview() {
        this.previewRow = null;
        const pv = this.els.preview;
        if (!pv)
            return;
        pv.root.hidden = true;
        pv.img.removeAttribute("src");
    }
    openPreview(row) {
        const pv = this.els.preview;
        if (!pv || !row.thumb || !row.meta)
            return;
        this.previewRow = row;
        pv.title.textContent = row.meta.name;
        pv.img.alt = row.meta.name;
        pv.img.src = row.thumb;
        pv.root.hidden = false;
    }
    // frees the blob URL of a row that leaves the list
    dropRow(row) {
        row.dl?.abort.abort();
        if (row.thumb)
            URL.revokeObjectURL(row.thumb);
        row.thumb = undefined;
        row.thumbing = false;
        if (this.previewRow === row)
            this.closePreview();
    }
    dropAll() {
        for (const r of this.rows.values())
            this.dropRow(r);
        this.rows.clear();
    }
    cancelUploads() {
        for (const u of this.uploads)
            u.abort.abort();
    }
    setRid(rid) {
        // every reconnect says hello again with the same room
        if (sameRid(this.rid, rid))
            return;
        this.rid = rid;
        this.gen++;
        this.cancelUploads();
        this.queue = [];
        this.gone.clear();
        this.dropAll();
        this.render();
    }
    setKey(key, raw = null) {
        if (sameRoomState(this.rid, this.keyRaw, this.rid, raw)) {
            // the same key again: nothing running may stop
            this.key = key;
            return;
        }
        this.key = key;
        this.keyRaw = raw;
        this.gen++;
        this.cancelUploads();
        this.applyEnabled();
        for (const r of this.rows.values()) {
            this.dropRow(r);
            this.decryptRow(r);
        }
        this.render();
    }
    setList(entries) {
        const old = this.rows;
        this.rows = new Map();
        for (const e of entries) {
            const prev = old.get(e.id);
            // the same file keeps its decrypted state and thumbnail
            if (prev && prev.entry.meta === e.meta) {
                prev.entry = e;
                this.rows.set(e.id, prev);
                old.delete(e.id);
            }
            else {
                this.addRow(e);
            }
        }
        for (const r of old.values())
            this.dropRow(r);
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
        const row = this.rows.get(id);
        if (row)
            this.dropRow(row);
        this.rows.delete(id);
        this.render();
    }
    addRow(entry) {
        const row = { entry, meta: undefined };
        const prev = this.rows.get(entry.id);
        if (prev)
            this.dropRow(prev);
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
        if (meta && thumbEligible(meta.type, meta.size, row.entry.size)) {
            if (saveData())
                row.manual = true;
            else
                void this.loadThumb(row, gen);
        }
        this.render();
    }
    // at most two images load at a time; sizes are checked before decrypting
    async loadThumb(row, gen) {
        const key = this.key;
        const rid = this.rid;
        const meta = row.meta;
        if (!key || !meta || row.thumb || row.thumbing)
            return;
        row.thumbing = true;
        row.manual = false;
        try {
            await this.thumbLimit.run(async () => {
                if (gen !== this.gen || this.rows.get(row.entry.id) !== row)
                    return;
                const cap = MAX_THUMB_BYTES + SEAL_OVERHEAD;
                const resp = await fetch(`/api/rooms/${rid}/files/${row.entry.id}`, { cache: "no-store" });
                if (!resp.ok || !withinCap(resp.headers.get("Content-Length"), null, cap))
                    return;
                const body = await readCapped(resp, cap);
                if (!body)
                    return;
                const plain = isChunked(meta)
                    ? await openChunk(key, rid, meta.fid, 0, 1, body)
                    : await decryptBytes(key, fileAad(rid, meta.fid), body);
                if (plain.length > MAX_THUMB_BYTES)
                    return;
                // the row may have left the list or the room changed while this ran
                if (gen !== this.gen || this.rows.get(row.entry.id) !== row)
                    return;
                row.thumb = URL.createObjectURL(new Blob([plain], { type: meta.type }));
            });
        }
        catch {
            // no thumbnail: the icon stays
        }
        finally {
            row.thumbing = false;
        }
        this.render();
    }
    applyEnabled() {
        const on = this.key !== null;
        this.els.pick.disabled = !on;
        this.els.input.disabled = !on;
        this.els.zone.classList.toggle("disabled", !on);
    }
    addFiles(files) {
        this.enqueue(files);
    }
    enqueue(files) {
        if (!this.key) {
            this.els.say("waiting for the room key; files cannot be shared yet");
            return;
        }
        for (const f of files) {
            if (f.size > MAX_FILE_BYTES) {
                this.els.say(`${f.name} is over 10 GB and was not sent`);
                continue;
            }
            if (this.routeFile?.(f))
                continue;
            this.queue.push(f);
        }
        void this.pump();
    }
    // an upload that skips the local route (a local file sent to the server)
    uploadNow(f) {
        this.queue.push(f);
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
        }
    }
    async upload(file) {
        const name = Array.from(file.name).slice(0, MAX_NAME_CHARS).join("");
        const up = { name, type: file.type, pct: 0, abort: new AbortController() };
        this.uploads.push(up);
        this.render();
        try {
            await this.send(file, name, up);
        }
        finally {
            this.uploads = this.uploads.filter((u) => u !== up);
            this.render();
        }
    }
    // a file of this room by its fid, waiting a moment for its "file" event
    findFile(fid) {
        return pollFor(() => {
            for (const r of this.rows.values()) {
                if (r.meta && r.meta.fid === fid)
                    return { id: r.entry.id, expires: r.entry.expires };
            }
            return null;
        }, 3000, 200);
    }
    setPct(up, frac) {
        up.pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
        if (up.fill)
            up.fill.style.width = `${up.pct}%`;
        if (up.label)
            up.label.textContent = up.text ?? `${up.pct}%`;
        up.bar?.setAttribute("aria-valuenow", String(up.pct));
    }
    async send(file, name, up) {
        const key = this.key;
        const rid = this.rid;
        if (!key)
            throw new UserError("waiting for the room key");
        try {
            await uploadFile({
                file,
                key,
                rid,
                name,
                type: file.type,
                fetch: (input, init) => fetch(input, init),
                signal: up.abort.signal,
                findFile: (fid) => this.findFile(fid),
                onProgress: (p) => {
                    up.text = progressText(p);
                    this.setPct(up, p.total > 0 ? p.sent / p.total : 1);
                },
            });
        }
        catch (err) {
            if (err instanceof UploadCancelled)
                return;
            throw err;
        }
    }
    setDl(dl, p) {
        dl.pct = p.total > 0 ? Math.max(0, Math.min(100, Math.round((p.received / p.total) * 100))) : 100;
        dl.text = downloadText(p);
        this.paintDl(dl);
    }
    paintDl(dl) {
        if (dl.fill)
            dl.fill.style.width = `${dl.pct}%`;
        if (dl.label)
            dl.label.textContent = dl.text;
        dl.bar?.setAttribute("aria-valuenow", String(dl.pct));
    }
    async download(row) {
        const key = this.key;
        const rid = this.rid;
        const meta = row.meta;
        if (!key || !meta || row.dl || !isChunked(meta))
            return;
        const dl = { abort: new AbortController(), pct: 0, text: `0 B of ${formatSize(meta.size)}` };
        row.dl = dl;
        // saveDownload must start inside the click: the file picker needs the gesture
        const saving = saveDownload({
            key,
            rid,
            entryId: row.entry.id,
            meta,
            signal: dl.abort.signal,
            onProgress: (p) => this.setDl(dl, p),
        });
        this.render();
        try {
            await saving;
        }
        catch (err) {
            if (!dl.abort.signal.aborted) {
                this.els.say(err instanceof UserError ? err.message : "could not download or decrypt the file");
            }
        }
        finally {
            if (row.dl === dl)
                row.dl = undefined;
            this.render();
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
    iconBox(kind) {
        const ico = document.createElement("span");
        ico.className = `file-ico ${kind}`;
        ico.append(svgIcon(kind === "img" ? "i-img" : "i-doc"));
        return ico;
    }
    thumbButton(row, name) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "thumb";
        b.setAttribute("aria-label", `Preview ${name}`);
        b.dataset.id = row.entry.id;
        b.dataset.act = "Preview";
        const img = document.createElement("img");
        img.alt = "";
        img.src = row.thumb ?? "";
        b.append(img);
        b.addEventListener("click", () => this.openPreview(row));
        return b;
    }
    actButton(label, icon, row, fn, disabled = false) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "act";
        b.setAttribute("aria-label", label);
        b.title = label;
        b.dataset.id = row.entry.id;
        b.dataset.act = label;
        b.disabled = disabled;
        b.append(svgIcon(icon));
        b.addEventListener("click", fn);
        return b;
    }
    cancelButton(row, dl) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "act";
        b.setAttribute("aria-label", "Cancel download");
        b.title = "Cancel download";
        b.dataset.id = row.entry.id;
        b.dataset.act = "Cancel download";
        b.textContent = "x";
        b.addEventListener("click", () => dl.abort.abort());
        return b;
    }
    render() {
        const now = Date.now();
        const list = this.els.list;
        // a re-render must not drop keyboard focus from a row button
        const active = document.activeElement instanceof HTMLElement && list.contains(document.activeElement) ? document.activeElement : null;
        const keepId = active?.dataset.id;
        const keepAct = active?.dataset.act;
        const items = [];
        for (const up of this.uploads) {
            const li = document.createElement("li");
            li.className = "row";
            const grow = document.createElement("div");
            grow.className = "grow";
            const name = document.createElement("div");
            name.className = "name";
            name.textContent = up.name;
            const bar = document.createElement("div");
            bar.className = "progress";
            bar.setAttribute("role", "progressbar");
            bar.setAttribute("aria-label", `Uploading ${up.name}`);
            bar.setAttribute("aria-valuemin", "0");
            bar.setAttribute("aria-valuemax", "100");
            const fill = document.createElement("i");
            bar.append(fill);
            grow.append(name, bar);
            const label = document.createElement("span");
            label.className = "meta";
            up.bar = bar;
            up.fill = fill;
            up.label = label;
            this.setPct(up, up.pct / 100);
            const cancel = document.createElement("button");
            cancel.type = "button";
            cancel.className = "act";
            cancel.setAttribute("aria-label", "Cancel upload");
            cancel.title = "Cancel upload";
            cancel.textContent = "x";
            cancel.addEventListener("click", () => up.abort.abort());
            li.append(this.iconBox(fileKind(up.type)), grow, label, cancel);
            items.push(li);
        }
        for (const [id, r] of this.rows) {
            if (Date.parse(r.entry.expires) <= now) {
                this.dropRow(r);
                this.rows.delete(id);
            }
        }
        const rows = Array.from(this.rows.values())
            .sort((a, b) => Date.parse(a.entry.expires) - Date.parse(b.entry.expires));
        for (const row of rows) {
            const li = document.createElement("li");
            li.className = "row";
            const grow = document.createElement("div");
            grow.className = "grow";
            const name = document.createElement("div");
            name.className = "name";
            const sub = document.createElement("div");
            sub.className = "meta";
            const left = formatLeft(Date.parse(row.entry.expires) - now);
            if (row.meta) {
                name.textContent = row.meta.name;
                sub.textContent = isChunked(row.meta) ? `${formatSize(row.meta.size)} - ${left}` : `${OLD_FORMAT} - ${left}`;
            }
            else if (row.meta === undefined) {
                name.textContent = "...";
                sub.textContent = left;
            }
            else {
                name.textContent = "encrypted file (no key)";
                sub.textContent = `${formatSize(row.entry.size)} - ${left}`;
            }
            grow.append(name, sub);
            const dl = row.dl;
            if (dl) {
                const bar = document.createElement("div");
                bar.className = "progress";
                bar.setAttribute("role", "progressbar");
                bar.setAttribute("aria-label", `Downloading ${row.meta ? row.meta.name : "file"}`);
                bar.setAttribute("aria-valuemin", "0");
                bar.setAttribute("aria-valuemax", "100");
                const fill = document.createElement("i");
                bar.append(fill);
                dl.bar = bar;
                dl.fill = fill;
                dl.label = sub;
                grow.append(bar);
                this.paintDl(dl);
            }
            li.append(row.thumb && row.meta ? this.thumbButton(row, row.meta.name) : this.iconBox(fileKind(row.meta ? row.meta.type : "")), grow, ...(row.manual && !row.thumb && row.meta
                ? [
                    this.actButton("Tap to preview", "i-img", row, () => {
                        const gen = this.gen;
                        void this.loadThumb(row, gen).then(() => {
                            if (gen === this.gen && row.thumb)
                                this.openPreview(row);
                        });
                    }),
                ]
                : []), dl
                ? this.cancelButton(row, dl)
                : this.actButton("Download", "i-down", row, () => void this.download(row), !row.meta || !isChunked(row.meta)), this.actButton("Delete", "i-trash", row, () => void this.del(row)));
            items.push(li);
        }
        list.replaceChildren(...items);
        const empty = this.els.zone.querySelector(".empty");
        if (empty)
            empty.hidden = items.length > 0;
        if (keepId && keepAct) {
            const again = Array.from(list.querySelectorAll("button")).find((b) => b.dataset.id === keepId && b.dataset.act === keepAct);
            again?.focus({ preventScroll: true });
        }
    }
}
