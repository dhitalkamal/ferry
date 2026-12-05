import { Socket } from "./socket.js";
import { debounce, formatCode, formatCountdown, setStatus, setText } from "./ui.js";
const CODE_TTL_MS = 5 * 60 * 1000;
const RID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
function el(id) {
    return document.getElementById(id);
}
const clip = el("clip");
const status = el("status");
const linkBtn = el("link-btn");
const leaveBtn = el("leave-btn");
const panel = el("link-panel");
const codeEl = el("link-code");
const timerEl = el("link-timer");
const qrCanvas = el("link-qr");
const codeForm = el("code-form");
const codeInput = el("code-input");
const notice = el("notice");
function ridFromHash() {
    const m = /^#room=(.+)$/.exec(location.hash);
    return m && RID_PATTERN.test(m[1]) ? m[1] : null;
}
function drawQR(canvas, text) {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const quiet = 2;
    const scale = 5;
    const size = (n + quiet * 2) * scale;
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx)
        return;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = "#000";
    for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
            if (qr.isDark(r, c))
                ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
        }
    }
}
if (clip && status && linkBtn && leaveBtn && panel && codeEl && timerEl && qrCanvas && codeForm && codeInput && notice) {
    status.textContent = "connecting...";
    let peers = 1;
    let rid = "";
    let linked = false;
    // set while a code join is in flight; the code is single use, so on hello
    // the socket switches to ?room= for reconnects
    let joiningCode = false;
    let countdown;
    const say = (msg) => {
        notice.textContent = msg;
    };
    const refreshStatus = (connected) => {
        setStatus(status, connected, peers, linked);
        leaveBtn.hidden = !linked;
    };
    const socket = new Socket({
        onOpen: () => refreshStatus(true),
        onClose: () => {
            if (joiningCode) {
                // the join failed after the check passed; go back to the old room
                joiningCode = false;
                socket.query = linked ? `room=${rid}` : "";
                say("could not join, try again");
            }
            refreshStatus(false);
        },
        onMessage: (m) => {
            if (m.type === "text") {
                setText(clip, m.data);
            }
            else if (m.type === "peers") {
                peers = Number(m.data) || 1;
                refreshStatus(true);
            }
            else if (m.type === "hello") {
                rid = m.data;
                if (joiningCode) {
                    joiningCode = false;
                    linked = true;
                    socket.query = `room=${rid}`;
                    history.replaceState(null, "", `#room=${rid}`);
                    say("");
                }
                refreshStatus(true);
            }
            else if (m.type === "pair-code") {
                showCode(m.data);
            }
        },
    });
    function stopCountdown() {
        window.clearInterval(countdown);
        countdown = undefined;
    }
    function showCode(code) {
        stopCountdown();
        codeEl.textContent = formatCode(code);
        drawQR(qrCanvas, `${location.origin}/#room=${rid}`);
        const end = Date.now() + CODE_TTL_MS;
        const tick = () => {
            const left = end - Date.now();
            if (left <= 0) {
                stopCountdown();
                timerEl.textContent = "expired";
                return;
            }
            timerEl.textContent = formatCountdown(left);
        };
        tick();
        countdown = window.setInterval(tick, 1000);
    }
    linkBtn.addEventListener("click", () => {
        if (!panel.hidden) {
            panel.hidden = true;
            stopCountdown();
            return;
        }
        panel.hidden = false;
        codeEl.textContent = "...";
        timerEl.textContent = "";
        socket.send({ type: "pair-create", from: "", data: "" });
    });
    leaveBtn.addEventListener("click", () => {
        history.replaceState(null, "", location.pathname + location.search);
        linked = false;
        joiningCode = false;
        socket.query = "";
        panel.hidden = true;
        stopCountdown();
        say("");
        socket.reconnect();
    });
    codeForm.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const code = codeInput.value.trim();
        if (!code)
            return;
        say("");
        // a plain request tells us why a code is refused, which a failed
        // WebSocket handshake hides; it does not use up the code
        const q = `code=${encodeURIComponent(code)}`;
        let resp;
        try {
            resp = await fetch(`/ws?${q}`);
        }
        catch {
            say("could not reach the server");
            return;
        }
        if (resp.status === 404) {
            say("code not found or expired");
        }
        else if (resp.status === 429) {
            say("too many tries, wait a minute");
        }
        else if (resp.status === 204) {
            codeInput.value = "";
            joiningCode = true;
            socket.query = q;
            socket.reconnect();
        }
        else {
            say("could not join, try again");
        }
    });
    const hashRid = ridFromHash();
    if (hashRid) {
        linked = true;
        rid = hashRid;
        socket.query = `room=${hashRid}`;
    }
    refreshStatus(false);
    status.textContent = "connecting...";
    const sendText = debounce(() => socket.send({ type: "text", from: "", data: clip.value }), 300);
    clip.addEventListener("input", sendText);
    socket.connect();
}
