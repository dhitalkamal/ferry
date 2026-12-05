export function setStatus(el, connected, peers) {
    if (!connected) {
        el.textContent = "reconnecting...";
        return;
    }
    const word = peers === 1 ? "device" : "devices";
    el.textContent = `connected - ${peers} ${word} on this network`;
}
// Replaces the text but keeps the caret near where it was.
export function setText(el, value) {
    if (el.value === value)
        return;
    const start = Math.min(el.selectionStart, value.length);
    const end = Math.min(el.selectionEnd, value.length);
    el.value = value;
    el.setSelectionRange(start, end);
}
export function debounce(fn, ms) {
    let t;
    return (...a) => {
        window.clearTimeout(t);
        t = window.setTimeout(() => fn(...a), ms);
    };
}
