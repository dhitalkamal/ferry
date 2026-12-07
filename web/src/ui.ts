import { approveTitle } from "./names.js";

export function setStatus(el: HTMLElement, connected: boolean, peers: number, linked: boolean, dot?: HTMLElement | null, home = false): void {
  dot?.classList.toggle("off", !connected);
  if (!connected) {
    el.textContent = "reconnecting...";
    return;
  }
  if (home) {
    el.textContent = `Your devices (${peers})`;
    return;
  }
  const word = peers === 1 ? "device" : "devices";
  const where = linked ? "in this room" : "on this network";
  el.textContent = `${peers} ${word} ${where}`;
}

// Replaces the text but keeps the caret near where it was.
export function setText(el: HTMLTextAreaElement, value: string): void {
  if (el.value === value) return;
  const start = Math.min(el.selectionStart, value.length);
  const end = Math.min(el.selectionEnd, value.length);
  el.value = value;
  el.setSelectionRange(start, end);
}

export function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number): ((...a: A) => void) & { cancel: () => void } {
  let t: number | undefined;
  const run = (...a: A) => {
    window.clearTimeout(t);
    t = window.setTimeout(() => fn(...a), ms);
  };
  run.cancel = () => window.clearTimeout(t);
  return run;
}

// 8 chars -> ABCD-2345
export function formatCode(code: string): string {
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

// upper-case, letters and digits only, at most 8: what a typed or pasted code means
export function cleanCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatAgo(ms: number): string {
  const mins = Math.floor(Math.max(0, ms) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  return `${Math.floor(mins / 60)} h ago`;
}

export function setLock(el: HTMLElement, hasKey: boolean): void {
  const text = el.querySelector("#lock-text") ?? el;
  text.textContent = hasKey ? "Encrypted" : "Waiting for access";
  el.classList.toggle("on", hasKey);
}

// Copies with the async clipboard API where the page may use it; plain http
// on a LAN address cannot, so fall back to a hidden textarea.
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the textarea route
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.className = "offscreen";
  const back = document.activeElement as HTMLElement | null;
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  back?.focus?.();
  return ok;
}

// ---- toast ----

export class Toast {
  private timer: number | undefined;
  constructor(
    private box: HTMLElement,
    private text: HTMLElement,
    private icon: SVGUseElement | null,
  ) {}

  show(msg: string, ok: boolean): void {
    window.clearTimeout(this.timer);
    if (!msg) {
      this.text.textContent = "";
      this.box.classList.remove("show");
      return;
    }
    this.text.textContent = msg;
    this.box.classList.toggle("bad", !ok);
    this.icon?.setAttribute("href", ok ? "#i-check" : "#i-warn");
    this.box.classList.add("show");
    this.timer = window.setTimeout(() => this.box.classList.remove("show"), 2500);
  }
}

// ---- sheet markup ----

function icon(id: string): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${id}`);
  svg.append(use);
  return svg;
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

let sheetSeq = 0;

function makeSheet(title: string): { sheet: HTMLElement; h: HTMLElement } {
  const sheet = make("div", "sheet");
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  sheet.tabIndex = -1;
  const h = make("h2", undefined, title);
  h.id = `sheet-title-${++sheetSeq}`;
  sheet.setAttribute("aria-labelledby", h.id);
  sheet.append(make("div", "grabber"));
  return { sheet, h };
}

// The digits as tiles, plus a visually hidden "code NNNN" for screen readers.
function digits(code: string): HTMLElement[] {
  const sr = make("span", "sr-only", `code ${code}`);
  const tiles = make("div", "big-digits");
  tiles.setAttribute("aria-hidden", "true");
  for (const ch of code) tiles.append(make("span", undefined, ch));
  return [sr, tiles];
}

function button(label: string, cls: string, fn: () => void): HTMLButtonElement {
  const b = make("button", `btn ${cls}`.trim(), label);
  b.type = "button";
  b.addEventListener("click", fn);
  return b;
}

// Approve sheet for the key holder. The root has class "prompt".
export function approveSheet(code: string, label: string, onApprove: () => void, onDeny: () => void, toHome = false): HTMLElement {
  const root = make("div", "prompt scrim");
  const { sheet, h } = makeSheet(approveTitle(label, toHome));
  const ico = make("div", "warn-ico");
  ico.append(icon("i-device"));
  sheet.append(
    ico,
    h,
    make("p", undefined, "Approve only if the other screen shows the same code."),
    ...digits(code),
    (() => {
      const row = make("div", "btns");
      row.append(button("Deny", "danger", onDeny), button("Approve", "primary", onApprove));
      return row;
    })(),
  );
  root.append(sheet);
  return root;
}

const WAIT_HINT = "On a device that is already in, check that it shows this code and tap Approve.";

// Requester side, before and while a holder shows its code.
export function renderWaiting(root: HTMLElement, code: string | null, auto = false): void {
  const { sheet, h } = makeSheet(auto ? "Joining your devices" : "Waiting for approval");
  const spin = make("div", "spinner");
  spin.setAttribute("aria-hidden", "true");
  sheet.append(spin, h);
  if (auto) {
    // a device that asks before letting others in still shows its prompt, so
    // keep the code visible for that case
    sheet.append(make("p", undefined, "Getting the key from a device on this network."));
    if (code) sheet.append(make("p", "hint", "If a device asks to approve, check it shows this code:"), ...digits(code));
  } else if (code) {
    sheet.append(make("p", undefined, WAIT_HINT), ...digits(code), make("div", "hint", "Or scan the QR code from that device to join instantly."));
  } else {
    sheet.append(make("p", undefined, "Approve this device on one that is already in."));
  }
  root.hidden = false;
  root.replaceChildren(sheet);
}

// Linked room, alone, no key yet.
export function renderNoKey(root: HTMLElement): void {
  const { sheet, h } = makeSheet("Waiting for access");
  const spin = make("div", "spinner");
  spin.setAttribute("aria-hidden", "true");
  sheet.append(
    spin,
    h,
    make("p", undefined, "Waiting for a device that has the key. Open this room on one of your devices, or scan its QR link."),
  );
  root.hidden = false;
  root.replaceChildren(sheet);
}

// After the grant opened: the user compares the code on both screens.
export function renderConfirm(root: HTMLElement, code: string, onYes: () => void, onNo: () => void, movesRoom = false): void {
  const { sheet, h } = makeSheet("Same code on the other screen?");
  const ico = make("div", "warn-ico");
  ico.append(icon("i-device"));
  const row = make("div", "btns");
  row.append(button("No", "", onNo), button("Yes, join", "primary", onYes));
  sheet.append(ico, h, make("p", undefined, movesRoom ? "This joins that device's private room. Join only if both screens show the same code." : "Join only if both screens show the same code."), ...digits(code), row);
  root.hidden = false;
  root.replaceChildren(sheet);
}

export function hideSheetRoot(root: HTMLElement): void {
  root.hidden = true;
  root.replaceChildren();
}

// ---- sheet behaviour: focus, Esc, scrim click, page inert while open ----

interface Dismiss {
  can: () => boolean;
  dismiss: () => void;
}

export class Sheets {
  private dismissers = new Map<HTMLElement, Dismiss>();
  private opener: HTMLElement | null = null;
  private open = false;

  constructor(
    private page: HTMLElement,
    private roots: HTMLElement[],
  ) {
    const obs = new MutationObserver(() => this.sync());
    for (const r of roots) obs.observe(r, { attributes: true, attributeFilter: ["hidden"], childList: true, subtree: false });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") this.escape(ev);
    });
    document.addEventListener("mousedown", (ev) => this.scrimClick(ev));
    this.sync();
  }

  // a sheet root that Esc and a click on the scrim may close
  dismissible(root: HTMLElement, d: Dismiss): void {
    this.dismissers.set(root, d);
  }

  private visible(): HTMLElement[] {
    const out: HTMLElement[] = [];
    for (const r of this.roots) {
      if (r.hidden) continue;
      if (r.classList.contains("scrim")) out.push(r);
      else for (const c of Array.from(r.children)) if (c instanceof HTMLElement && !c.hidden) out.push(c);
    }
    return out;
  }

  private top(): HTMLElement | null {
    const v = this.visible();
    // a pending approval is shown one at a time, the first one
    const approvals = v.filter((e) => e.classList.contains("prompt"));
    if (approvals.length) return approvals[0] ?? null;
    return v[v.length - 1] ?? null;
  }

  private sync(): void {
    const top = this.top();
    if (top && !this.open) {
      this.open = true;
      this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    this.page.inert = top !== null;
    if (top) {
      // sheets under the top one must not take focus
      for (const e of this.visible()) e.inert = e !== top && !e.classList.contains("prompt");
      top.inert = false;
      if (!top.contains(document.activeElement)) {
        const target = top.querySelector<HTMLElement>("[data-autofocus]") ?? top.querySelector<HTMLElement>(".sheet");
        target?.focus({ preventScroll: true });
      }
    } else if (this.open) {
      this.open = false;
      const back = this.opener;
      this.opener = null;
      if (back && document.contains(back) && !back.hasAttribute("disabled")) back.focus({ preventScroll: true });
    }
  }

  private escape(ev: KeyboardEvent): void {
    const top = this.top();
    if (!top) return;
    const d = this.dismissers.get(top);
    if (d && d.can()) {
      ev.preventDefault();
      d.dismiss();
    }
  }

  private scrimClick(ev: MouseEvent): void {
    const t = ev.target;
    if (!(t instanceof HTMLElement) || !t.classList.contains("scrim")) return;
    const d = this.dismissers.get(t);
    if (d && d.can()) d.dismiss();
  }
}
