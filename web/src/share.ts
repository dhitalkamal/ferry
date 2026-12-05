// Pure helpers for the Android share target; the storage side is in sharestore.ts.

const ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export function sharedIdFromSearch(search: string): string | null {
  const id = new URLSearchParams(search).get("shared");
  return id !== null && ID_PATTERN.test(id) ? id : null;
}

// Android apps often put the link in text as well as url; keep each part once.
export function joinShared(title: string, text: string, url: string): string {
  const parts: string[] = [];
  for (const raw of [title, text, url]) {
    const p = raw.trim();
    if (!p) continue;
    if (parts.some((q) => q === p || q.includes(p))) continue;
    parts.push(p);
  }
  return parts.join("\n");
}

// Text goes after what is already in the box, separated by a blank line.
export function appendShared(current: string, shared: string): string {
  if (!shared) return current;
  return current.trim() ? `${current.replace(/\s+$/, "")}\n\n${shared}` : shared;
}

// "?shared=x&a=1" -> "?a=1"; empty when nothing else is left.
export function withoutShared(search: string): string {
  const p = new URLSearchParams(search);
  p.delete("shared");
  const s = p.toString();
  return s ? `?${s}` : "";
}
