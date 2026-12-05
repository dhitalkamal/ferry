// Clip history kept on this device only. Pure helpers: no DOM, no network.
import { historyKey } from "./home.js";
export const MAX_ITEMS = 10;
export const MAX_BYTES = 200 * 1024;
const enc = new TextEncoder();
const size = (t) => enc.encode(t).length;
// Newest first. Blank text is not kept; a repeat moves to the top. The oldest
// items go when there are too many or the total is over the byte cap.
export function addHistory(list, text, now) {
    if (text.trim() === "")
        return list;
    const out = [{ t: text, at: now }, ...list.filter((i) => i.t !== text)].slice(0, MAX_ITEMS);
    let total = out.reduce((n, i) => n + size(i.t), 0);
    while (out.length > 0 && total > MAX_BYTES) {
        const last = out.pop();
        if (last)
            total -= size(last.t);
    }
    return out;
}
export function parseHistory(raw) {
    if (!raw)
        return [];
    try {
        const v = JSON.parse(raw);
        if (!Array.isArray(v))
            return [];
        const out = [];
        for (const x of v) {
            const i = x;
            if (typeof i.t === "string" && typeof i.at === "number" && Number.isFinite(i.at))
                out.push({ t: i.t, at: i.at });
        }
        // run it through the same limits in case the stored list is too big
        return out.reduceRight((acc, i) => addHistory(acc, i.t, i.at), []).sort((a, b) => b.at - a.at);
    }
    catch {
        return [];
    }
}
export function loadHistory(s, rid) {
    if (!rid)
        return [];
    try {
        return parseHistory(s.getItem(historyKey(rid)));
    }
    catch {
        return [];
    }
}
export function saveHistory(s, rid, list) {
    if (!rid)
        return;
    try {
        if (list.length === 0)
            s.removeItem(historyKey(rid));
        else
            s.setItem(historyKey(rid), JSON.stringify(list));
    }
    catch {
        // storage blocked or full: the list lasts until the tab closes
    }
}
// first non-empty line, cut to n characters
export function firstLine(text, n = 80) {
    const line = text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
    const chars = Array.from(line.trim());
    return chars.length > n ? `${chars.slice(0, n).join("")}...` : chars.join("");
}
