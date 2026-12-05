import { GoneSet, UserError } from "./races.js";
import { decryptBytes, decryptMeta, encryptBytes, encryptMeta, fileAad, newFid, type FileMeta } from "./crypto.js";

// the server limit is 25 MiB of ciphertext, and encryption adds iv + tag
const SEAL_OVERHEAD = 12 + 16;
export const MAX_FILE_BYTES = 25 * 1024 * 1024 - SEAL_OVERHEAD;
const MAX_NAME_CHARS = 200;
const MAX_META_CHARS = 2048;

export interface FileEntry {
  id: string;
  meta: string;
  size: number;
  expires: string;
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

export function formatLeft(ms: number): string {
  if (ms <= 0) return "expired";
  const hours = Math.floor(ms / 3_600_000);
  if (hours >= 1) return `${hours} h left`;
  const mins = Math.ceil(ms / 60_000);
  return `${mins} min left`;
}

// "img", "pdf" or "doc": picks the row icon from the decrypted mime type
export function fileKind(type: string): "img" | "pdf" | "doc" {
  if (type.startsWith("image/")) return "img";
  if (type === "application/pdf") return "pdf";
  return "doc";
}

export interface FileEls {
  zone: HTMLElement;
  pick: HTMLButtonElement;
  input: HTMLInputElement;
  list: HTMLElement;
  overlay: HTMLElement;
  say: (msg: string) => void;
}

interface Upload {
  name: string;
  type: string;
  pct: number;
  bar?: HTMLElement;
  fill?: HTMLElement;
  label?: HTMLElement;
}

function hasFiles(ev: DragEvent): boolean {
  return Array.from(ev.dataTransfer?.types ?? []).includes("Files") || (ev.dataTransfer?.files.length ?? 0) > 0;
}

function svgIcon(id: string): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${id}`);
  svg.append(use);
  return svg;
}

interface Row {
  entry: FileEntry;
  meta: FileMeta | null | undefined; // undefined: still decrypting
}

export class FileShare {
  private rid = "";
  private key: CryptoKey | null = null;
  private rows = new Map<string, Row>();
  private gen = 0; // bumped when rid or key change, so late decrypts are dropped
  private queue: File[] = [];
  private uploading = false;
  private uploads: Upload[] = [];
  private tick: number | undefined;
  private gone = new GoneSet();

  constructor(private els: FileEls) {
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
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      depth++;
      if (this.key) els.overlay.classList.add("show");
    });
    document.addEventListener("dragover", (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = this.key ? "copy" : "none";
    });
    document.addEventListener("dragleave", () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) els.overlay.classList.remove("show");
    });
    document.addEventListener("drop", (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      hide();
      this.enqueue(Array.from(ev.dataTransfer?.files ?? []));
    });
    window.addEventListener("blur", hide);
    // keeps "expires in" fresh and drops entries that ran out
    this.tick = window.setInterval(() => this.render(), 30_000);
    this.applyEnabled();
  }

  setRid(rid: string): void {
    this.rid = rid;
    this.gen++;
    this.queue = [];
    this.gone.clear();
    this.rows.clear();
    this.render();
  }

  setKey(key: CryptoKey | null): void {
    this.key = key;
    this.gen++;
    this.applyEnabled();
    for (const r of this.rows.values()) this.decryptRow(r);
    this.render();
  }

  setList(entries: FileEntry[]): void {
    this.rows.clear();
    for (const e of entries) this.addRow(e);
    this.render();
  }

  add(entry: FileEntry): void {
    // a delete can overtake the add; a late add for a deleted id is dropped
    if (this.gone.has(entry.id, Date.now())) return;
    this.addRow(entry);
    this.render();
  }

  remove(id: string): void {
    this.gone.add(id, Date.now());
    this.rows.delete(id);
    this.render();
  }

  private addRow(entry: FileEntry): void {
    const row: Row = { entry, meta: undefined };
    this.rows.set(entry.id, row);
    this.decryptRow(row);
  }

  private decryptRow(row: Row): void {
    const key = this.key;
    if (!key) {
      row.meta = null;
      return;
    }
    row.meta = undefined;
    const my = this.gen;
    decryptMeta(key, this.rid, row.entry.meta).then(
      (m) => this.settle(my, row, m),
      () => this.settle(my, row, null),
    );
  }

  private settle(gen: number, row: Row, meta: FileMeta | null): void {
    if (gen !== this.gen || this.rows.get(row.entry.id) !== row) return;
    row.meta = meta;
    this.render();
  }

  private applyEnabled(): void {
    const on = this.key !== null;
    this.els.pick.disabled = !on;
    this.els.input.disabled = !on;
    this.els.zone.classList.toggle("disabled", !on);
  }

  addFiles(files: File[]): void {
    this.enqueue(files);
  }

  private enqueue(files: File[]): void {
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

  private async pump(): Promise<void> {
    if (this.uploading) return;
    this.uploading = true;
    try {
      let f: File | undefined;
      while ((f = this.queue.shift())) {
        try {
          await this.upload(f);
        } catch (err) {
          this.els.say(err instanceof UserError ? err.message : "upload failed");
        }
      }
    } finally {
      this.uploading = false;
    }
  }

  private async upload(file: File): Promise<void> {
    const name = Array.from(file.name).slice(0, MAX_NAME_CHARS).join("");
    const up: Upload = { name, type: file.type, pct: 0 };
    this.uploads.push(up);
    this.render();
    try {
      await this.send(file, name, up);
    } finally {
      this.uploads = this.uploads.filter((u) => u !== up);
      this.render();
    }
  }

  private setPct(up: Upload, frac: number): void {
    up.pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
    if (up.fill) up.fill.style.width = `${up.pct}%`;
    if (up.label) up.label.textContent = `${up.pct}%`;
    up.bar?.setAttribute("aria-valuenow", String(up.pct));
  }

  private async send(file: File, name: string, up: Upload): Promise<void> {
    const key = this.key;
    const rid = this.rid;
    const my = this.gen;
    if (!key) throw new UserError("waiting for the room key");
    const fid = newFid();
    const meta = await encryptMeta(key, rid, { fid, name, type: file.type, size: file.size });
    if (meta.length > MAX_META_CHARS) throw new UserError(`${file.name} has too long a name`);
    const body = await encryptBytes(key, fileAad(rid, fid), new Uint8Array(await file.arrayBuffer()));
    if (my !== this.gen) throw new UserError("room changed; upload cancelled");

    await new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/rooms/${rid}/files`);
      xhr.setRequestHeader("X-Meta", meta);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) this.setPct(up, ev.loaded / ev.total);
      };
      xhr.onerror = () => reject(new UserError(`could not upload ${name}: network error`));
      xhr.onload = () => {
        if (xhr.status === 201) resolve();
        else if (xhr.status === 413) reject(new UserError(`${name} is over 25 MiB and was not sent`));
        else if (xhr.status === 507) reject(new UserError("this room is full (20 files or 100 MiB); delete a file first"));
        else reject(new UserError(`could not upload ${name} (server said ${xhr.status})`));
      };
      xhr.send(body);
    });
  }

  private async download(row: Row): Promise<void> {
    const key = this.key;
    const rid = this.rid;
    if (!key || !row.meta) return;
    try {
      const resp = await fetch(`/api/rooms/${rid}/files/${row.entry.id}`, { cache: "no-store" });
      if (resp.status === 404) throw new UserError("the file has expired or was deleted");
      if (!resp.ok) throw new Error("download failed");
      const plain = await decryptBytes(key, fileAad(rid, row.meta.fid), new Uint8Array(await resp.arrayBuffer()));
      const url = URL.createObjectURL(new Blob([plain], { type: "application/octet-stream" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = row.meta.name;
      document.body.append(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      this.els.say(err instanceof UserError ? err.message : "could not download or decrypt the file");
    }
  }

  private async del(row: Row): Promise<void> {
    try {
      const resp = await fetch(`/api/rooms/${this.rid}/files/${row.entry.id}`, { method: "DELETE" });
      if (!resp.ok && resp.status !== 404) throw new Error("delete failed");
    } catch {
      this.els.say("could not delete the file");
    }
    // the file-gone message updates the list for every device
  }

  private iconBox(kind: "img" | "pdf" | "doc"): HTMLElement {
    const ico = document.createElement("span");
    ico.className = `file-ico ${kind}`;
    ico.append(svgIcon(kind === "img" ? "i-img" : "i-doc"));
    return ico;
  }

  private actButton(label: string, icon: string, row: Row, fn: () => void, disabled = false): HTMLButtonElement {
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

  private render(): void {
    const now = Date.now();
    const list = this.els.list;
    // a re-render must not drop keyboard focus from a row button
    const active = document.activeElement instanceof HTMLElement && list.contains(document.activeElement) ? document.activeElement : null;
    const keepId = active?.dataset.id;
    const keepAct = active?.dataset.act;

    const items: HTMLElement[] = [];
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
      li.append(this.iconBox(fileKind(up.type)), grow, label);
      items.push(li);
    }

    const rows = Array.from(this.rows.values())
      .filter((r) => Date.parse(r.entry.expires) > now)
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
        sub.textContent = `${formatSize(row.meta.size)} - ${left}`;
      } else if (row.meta === undefined) {
        name.textContent = "...";
        sub.textContent = left;
      } else {
        name.textContent = "encrypted file (no key)";
        sub.textContent = `${formatSize(row.entry.size)} - ${left}`;
      }
      grow.append(name, sub);
      li.append(
        this.iconBox(fileKind(row.meta ? row.meta.type : "")),
        grow,
        this.actButton("Download", "i-down", row, () => void this.download(row), !row.meta),
        this.actButton("Delete", "i-trash", row, () => void this.del(row)),
      );
      items.push(li);
    }
    list.replaceChildren(...items);
    const empty = this.els.zone.querySelector<HTMLElement>(".empty");
    if (empty) empty.hidden = items.length > 0;
    if (keepId && keepAct) {
      const again = Array.from(list.querySelectorAll<HTMLElement>("button")).find((b) => b.dataset.id === keepId && b.dataset.act === keepAct);
      again?.focus({ preventScroll: true });
    }
  }
}
