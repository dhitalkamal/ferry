// files from a paste event: shared as files only when the paste has no text

export interface PasteData {
  files: ArrayLike<File>;
  getData(type: string): string;
  types: readonly string[];
}

const GENERIC = new Set(["image.png", "image.jpg", "image.jpeg", "image.gif", "image.webp", "image.tiff", "image.heic", "blob"]);
const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/tiff": "tiff",
  "image/heic": "heic",
};

const pad = (n: number): string => String(n).padStart(2, "0");

function stamp(d: Date): string {
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${date} at ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
}

function isGeneric(name: string): boolean {
  const n = name.trim().toLowerCase();
  return n === "" || GENERIC.has(n);
}

function extOf(file: File): string {
  const byType = EXT[file.type.toLowerCase()];
  if (byType) return byType;
  const m = /\.([A-Za-z0-9]+)$/.exec(file.name.trim());
  return m ? m[1].toLowerCase() : "bin";
}

/** The name a pasted file is shared under. `n` is 1 for the first file in a second. */
export function pasteName(file: File, now: Date, n = 1): string {
  if (!isGeneric(file.name)) return file.name;
  const kind = file.type.toLowerCase().startsWith("image/") ? "image" : "file";
  const suffix = n > 1 ? ` ${n}` : "";
  return `Pasted ${kind} ${stamp(now)}${suffix}.${extOf(file)}`;
}

export function pastedFiles(dt: PasteData | null | undefined, now: Date = new Date()): File[] {
  if (!dt || dt.files.length === 0) return [];
  if (dt.getData("text/plain").trim() !== "") return [];
  const seen = new Map<string, number>();
  const out: File[] = [];
  for (const f of Array.from(dt.files)) {
    let name = pasteName(f, now);
    if (name !== f.name) {
      const base = name;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      name = pasteName(f, now, n);
    }
    out.push(name === f.name ? f : new File([f], name, { type: f.type, lastModified: f.lastModified }));
  }
  return out;
}
