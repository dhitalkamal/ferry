export function setStatus(el: HTMLElement, connected: boolean, peers: number): void {
  if (!connected) {
    el.textContent = "reconnecting...";
    return;
  }
  const word = peers === 1 ? "device" : "devices";
  el.textContent = `connected - ${peers} ${word} on this network`;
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
