export function setStatus(el: HTMLElement, connected: boolean, peers: number, linked: boolean): void {
  if (!connected) {
    el.textContent = "reconnecting...";
    return;
  }
  const word = peers === 1 ? "device" : "devices";
  const where = linked ? "in this room" : "on this network";
  el.textContent = `connected - ${peers} ${word} ${where}`;
}

// Replaces the text but keeps the caret near where it was.
export function setText(el: HTMLTextAreaElement, value: string): void {
  if (el.value === value) return;
  const start = Math.min(el.selectionStart, value.length);
  const end = Math.min(el.selectionEnd, value.length);
  el.value = value;
  el.setSelectionRange(start, end);
}

export function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number): (...a: A) => void {
  let t: number | undefined;
  return (...a: A) => {
    window.clearTimeout(t);
    t = window.setTimeout(() => fn(...a), ms);
  };
}

// 8 chars -> ABCD-2345
export function formatCode(code: string): string {
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function setLock(el: HTMLElement, hasKey: boolean): void {
  el.textContent = hasKey ? "end-to-end encrypted" : "waiting for access";
  el.classList.toggle("on", hasKey);
}

// A line of text followed by buttons, for the approve and confirm prompts.
export function promptBox(text: string, buttons: Array<[string, () => void]>): HTMLElement {
  const box = document.createElement("div");
  box.className = "prompt";
  const span = document.createElement("span");
  span.textContent = text;
  box.append(span);
  for (const [label, fn] of buttons) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.addEventListener("click", fn);
    box.append(b);
  }
  return box;
}
