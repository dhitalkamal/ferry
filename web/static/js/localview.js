// DOM pieces for local transfers: the two settings switches and one list row.
import { downloadText, fileKind, formatSize } from "./files.js";
import { ENC_KEY, LOCAL_KEY, readEnc, readLocal, writeEnc, writeLocal } from "./localplan.js";
export const NOT_E2E_TITLE = "This file goes straight between devices on your Wi-Fi. The browser still encrypts the link, but Ferry's own end-to-end encryption is off for it.";
/** Wires the two switches in the devices sheet to storage. */
export function bindLocalSettings(local, enc, store) {
    const paint = () => {
        local.checked = readLocal(store);
        enc.checked = readEnc(store);
        enc.disabled = !local.checked;
    };
    paint();
    local.addEventListener("change", () => {
        writeLocal(store, local.checked);
        paint();
    });
    enc.addEventListener("change", () => writeEnc(store, enc.checked));
    window.addEventListener("storage", (ev) => {
        if (ev.key === LOCAL_KEY || ev.key === ENC_KEY || ev.key === null)
            paint();
    });
}
export function setDl(dl, p) {
    dl.pct = p.total > 0 ? Math.max(0, Math.min(100, Math.round((p.received / p.total) * 100))) : 100;
    dl.text = downloadText(p);
    paintDl(dl);
}
function paintDl(dl) {
    if (dl.fill)
        dl.fill.style.width = `${dl.pct}%`;
    if (dl.label)
        dl.label.textContent = dl.text;
}
export function textButton(label, fn, disabled = false) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "act txt";
    b.textContent = label;
    b.disabled = disabled;
    b.addEventListener("click", fn);
    return b;
}
function chip(text, title = "") {
    const c = document.createElement("span");
    c.className = "chip";
    c.textContent = text;
    if (title) {
        c.title = title;
        c.classList.add("warn");
    }
    return c;
}
function icon(type) {
    const kind = fileKind(type);
    const ico = document.createElement("span");
    ico.className = `file-ico ${kind}`;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", kind === "img" ? "#i-img" : "#i-doc");
    svg.append(use);
    ico.append(svg);
    return ico;
}
/** One row of the "On this network" list. */
export function localRow(a, sub, buttons, dl) {
    const li = document.createElement("li");
    li.className = "row";
    const grow = document.createElement("div");
    grow.className = "grow";
    const nm = document.createElement("div");
    nm.className = "name";
    nm.textContent = a.name;
    const chips = document.createElement("div");
    chips.className = "chips";
    chips.append(chip("Local"));
    if (!a.enc)
        chips.append(chip("Not end-to-end encrypted", NOT_E2E_TITLE));
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = sub;
    grow.append(nm, chips, meta);
    if (dl) {
        const bar = document.createElement("div");
        bar.className = "progress";
        bar.setAttribute("role", "progressbar");
        bar.setAttribute("aria-label", `Downloading ${a.name}`);
        const fill = document.createElement("i");
        bar.append(fill);
        dl.fill = fill;
        dl.label = meta;
        grow.append(bar);
        paintDl(dl);
    }
    li.append(icon(a.type), grow, ...buttons);
    return li;
}
export function heldRows(held, stop, upload) {
    const rows = [];
    for (const [fid, h] of [...held].sort((x, y) => y[1].ts - x[1].ts)) {
        const a = { fid, name: h.meta.name, type: h.meta.type, size: h.meta.size, enc: h.encrypt, ts: h.ts };
        const sub = `${formatSize(a.size)} - ${h.uploaded ? "Uploaded to server - " : ""}Keep this page open`;
        rows.push(localRow(a, sub, [
            textButton("Stop sharing", () => stop(fid)),
            textButton(h.uploaded ? "Uploaded" : "Upload to server", () => upload(h), h.uploaded),
        ]));
    }
    return rows;
}
export function remoteRows(remote, nameOf, download) {
    return [...remote.values()]
        .sort((x, y) => y.a.ts - x.a.ts)
        .map((r) => {
        const from = nameOf(r.from);
        const sub = `${formatSize(r.a.size)}${from ? ` - from ${from}` : ""}`;
        const dl = r.dl;
        const btn = dl ? textButton("Cancel", () => dl.abort.abort()) : textButton("Download", () => download(r));
        return localRow(r.a, dl ? dl.text : sub, [btn], dl);
    });
}
