import { b64uDecode, checkCommitment, commitment, confirmCode, decrypt, encrypt, exportRoomKey, generateRoomKey, importRoomKey, makeGrant, makeRequest, openGrant, } from "./crypto.js";
import { FileShare } from "./files.js";
import { decide } from "./keyplan.js";
import { Latest, OfferGate, OfferQueue, decideIncoming, keyCandidates, nextTs, pendingFor } from "./races.js";
import { Socket } from "./socket.js";
import { debounce, formatCode, formatCountdown, promptBox, setLock, setStatus, setText } from "./ui.js";
const CODE_TTL_MS = 5 * 60 * 1000;
const RID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const REQUEST_TTL_MS = 2 * 60 * 1000;
const OFFER_WAIT_MS = 20 * 1000; // requester: time a grant gets before the next offer is tried
const MAX_TEXT_BYTES = 64 * 1024;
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
const lock = el("lock");
const waiting = el("waiting");
const approvals = el("approvals");
const dropZone = el("drop-zone");
const pickBtn = el("pick-btn");
const fileInput = el("file-input");
const fileList = el("file-list");
const uploadBar = el("upload-bar");
// #room=<rid>&k=<key>; the fragment never goes to the server
function parseHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    const rid = p.get("room");
    if (!rid || !RID_PATTERN.test(rid))
        return null;
    return { rid, k: p.get("k") ?? "" };
}
function storedKey(rid) {
    try {
        return localStorage.getItem(`wifi-clip:key:${rid}`);
    }
    catch {
        return null;
    }
}
function storeKey(rid, raw) {
    try {
        if (raw === null)
            localStorage.removeItem(`wifi-clip:key:${rid}`);
        else
            localStorage.setItem(`wifi-clip:key:${rid}`, raw);
    }
    catch {
        // storage may be blocked; the key then lasts until the tab closes
    }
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
if (clip && status && linkBtn && leaveBtn && panel && codeEl && timerEl && qrCanvas && codeForm && codeInput && notice && lock && waiting && approvals && dropZone && pickBtn && fileInput && fileList && uploadBar) {
    status.textContent = "connecting...";
    let peers = 1;
    let rid = "";
    let linked = false;
    // set while a code join is in flight; the code is single use, so on hello
    // the socket switches to ?room= for reconnects
    let joiningCode = false;
    let countdown;
    const codeToken = new Latest();
    // key state
    let roomKey = null;
    let peersKnown = false; // first peers message after the current hello
    let keyReady = false; // false while the stored key for this rid is loading
    // offerer/offerPub name the offer being tried; others wait in the queue
    let requesting = null;
    // holder side: one outstanding offer at a time
    const gate = new OfferGate(Date.now);
    let offer = null;
    let lastTs = 0; // newest text timestamp accepted in this room
    let confirming = false; // a grant was opened and awaits the user's check
    let incoming = null; // latest ciphertext seen, kept until a key arrives
    let epoch = 0; // bumped on every hello so stale async work is dropped
    // newest local edit not yet sent (socket closed or key not ready)
    let pending = null;
    let hashInfo = parseHash();
    const approvalBoxes = new Map();
    const say = (msg) => {
        notice.textContent = msg;
    };
    const share = new FileShare({
        zone: dropZone,
        pick: pickBtn,
        input: fileInput,
        list: fileList,
        progress: uploadBar,
        say,
    });
    const parseEntry = (data) => {
        try {
            const e = JSON.parse(data);
            if (typeof e.id !== "string" || typeof e.meta !== "string" || typeof e.size !== "number" || typeof e.expires !== "string")
                return null;
            return { id: e.id, meta: e.meta, size: e.size, expires: e.expires };
        }
        catch {
            return null;
        }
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
            peersKnown = false;
            refreshStatus(false);
        },
        onMessage: (m) => {
            if (m.type === "text") {
                incoming = m.data;
                void showIncoming();
            }
            else if (m.type === "files") {
                try {
                    const list = JSON.parse(m.data);
                    const entries = Array.isArray(list) ? list.map((x) => parseEntry(JSON.stringify(x))) : [];
                    share.setList(entries.filter((e) => e !== null));
                }
                catch {
                    share.setList([]);
                }
            }
            else if (m.type === "file") {
                const e = parseEntry(m.data);
                if (e)
                    share.add(e);
            }
            else if (m.type === "file-gone") {
                share.remove(m.data);
            }
            else if (m.type === "peers") {
                peers = Number(m.data) || 1;
                peersKnown = true;
                refreshStatus(true);
                if (keyReady)
                    void seekKey();
            }
            else if (m.type === "key-request") {
                void onKeyRequest(m.from, m.data);
            }
            else if (m.type === "key-offer") {
                void onKeyOffer(m.from, m.data);
            }
            else if (m.type === "key-reveal") {
                void onKeyReveal(m.from, m.data);
            }
            else if (m.type === "key-grant") {
                void onKeyGrant(m.from, m.data);
            }
            else if (m.type === "hello") {
                rid = m.data;
                peersKnown = false;
                // text typed in another room must never go to this one
                pending = pendingFor(pending, m.data);
                // a ciphertext from the previous room must never meet this room's key
                incoming = null;
                share.setRid(rid);
                void loadKey(rid);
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
                void showCode(m.data);
            }
            else if (m.type === "pair-error") {
                stopCountdown();
                if (!panel.hidden) {
                    codeEl.textContent = m.data;
                    timerEl.textContent = "";
                }
            }
        },
    });
    function applyKey(key) {
        roomKey = key;
        share.setKey(key);
        clip.readOnly = key === null;
        setLock(lock, key !== null);
    }
    function clearRequest() {
        if (requesting) {
            window.clearTimeout(requesting.timer);
            window.clearTimeout(requesting.advance);
        }
        requesting = null;
        confirming = false;
        waiting.hidden = true;
        waiting.replaceChildren();
        approvalBoxes.forEach((b) => {
            window.clearTimeout(b.timer);
            b.box.remove();
        });
        approvalBoxes.clear();
        offer = null;
        gate.reset();
    }
    async function showIncoming() {
        if (incoming === null || !roomKey)
            return;
        const my = epoch;
        const key = roomKey;
        const forRid = rid;
        try {
            const msg = await decrypt(key, forRid, incoming);
            if (my !== epoch || roomKey !== key)
                return;
            const verdict = decideIncoming(lastTs, msg.ts, pending ? pending.ts : null);
            if (verdict !== "apply")
                return;
            lastTs = msg.ts;
            pending = null;
            setText(clip, msg.t);
        }
        catch {
            say("could not decrypt a message from another device");
        }
    }
    // runs on every hello: stored key, then the link fragment, else none yet
    async function loadKey(forRid) {
        const my = ++epoch;
        keyReady = false;
        lastTs = 0;
        clearRequest();
        applyKey(null);
        const fromLink = hashInfo && hashInfo.rid === forRid && hashInfo.k ? hashInfo.k : null;
        let key = null;
        let raw = null;
        // a corrupt stored key falls back to the one from the link, same run
        for (const cand of keyCandidates(storedKey(forRid), fromLink)) {
            try {
                key = await importRoomKey(cand);
                raw = cand;
                break;
            }
            catch {
                if (cand === storedKey(forRid))
                    storeKey(forRid, null);
            }
            if (my !== epoch)
                return;
        }
        if (my !== epoch)
            return;
        if (hashInfo && hashInfo.rid === forRid) {
            // drop the key from the address bar once it is imported
            hashInfo = null;
            history.replaceState(null, "", `#room=${forRid}`);
        }
        keyReady = true;
        if (key) {
            storeKey(forRid, raw);
            applyKey(key);
            await showIncoming();
            void flushPending();
        }
        else {
            await seekKey();
        }
    }
    // alone: make a key. Not alone: ask the others for it.
    async function seekKey() {
        if (confirming)
            return;
        const plan = decide({ hasKey: roomKey !== null, keyLoaded: keyReady, peersKnown, peers, requesting: requesting !== null, linked });
        if (plan === "none")
            return;
        if (plan === "wait") {
            if (keyReady && peersKnown && linked && roomKey === null) {
                waiting.hidden = false;
                waiting.textContent = "Waiting for a device that has the key. Open this room on one of your devices, or scan its QR link.";
            }
            return;
        }
        const my = epoch;
        if (plan === "generate") {
            const key = await generateRoomKey();
            if (my !== epoch || roomKey)
                return;
            await adopt(key);
            return;
        }
        const req = await makeRequest();
        const commit = await commitment(req.pub);
        if (my !== epoch || roomKey || requesting)
            return;
        const timer = window.setTimeout(() => {
            // a new request uses a fresh key pair
            requesting = null;
            void seekKey();
        }, REQUEST_TTL_MS);
        requesting = { req, timer, offerer: "", offerPub: "", queue: new OfferQueue(5), advance: undefined };
        waiting.hidden = false;
        waiting.textContent = "Waiting for approval. Approve this device on one that is already in.";
        socket.send({ type: "key-request", from: "", data: commit });
    }
    async function adopt(key) {
        const my = epoch;
        const forRid = rid;
        const raw = await exportRoomKey(key);
        if (my !== epoch || rid !== forRid)
            return;
        storeKey(forRid, raw);
        clearRequest();
        applyKey(key);
        await showIncoming();
        void flushPending();
    }
    // removes the approval box for a sender together with its timer
    function dropBox(from) {
        const old = approvalBoxes.get(from);
        if (!old)
            return;
        window.clearTimeout(old.timer);
        old.box.remove();
        approvalBoxes.delete(from);
    }
    // holder: answer one request at a time. While an offer is outstanding,
    // further requests are ignored, so a hostile server cannot collect many
    // offers and look for one whose code matches.
    async function onKeyRequest(from, commit) {
        if (!roomKey || !from)
            return;
        const my = epoch;
        try {
            if (b64uDecode(commit).length !== 32)
                return;
        }
        catch {
            return;
        }
        if (!gate.tryStart(from))
            return;
        let mine;
        try {
            mine = await makeRequest();
        }
        catch {
            gate.deny();
            return;
        }
        if (my !== epoch || !roomKey)
            return;
        dropBox(from);
        offer = { from, mine, commit };
        socket.send({ type: "key-offer", from: "", to: from, data: mine.pub });
    }
    // requester: tries one offer at a time; the others wait in a short queue
    async function onKeyOffer(from, pubA) {
        if (roomKey || !requesting || !from)
            return;
        const cur = requesting;
        try {
            if (b64uDecode(pubA).length !== 65)
                return;
        }
        catch {
            return;
        }
        if (!cur.queue.push(from, pubA))
            return;
        if (!cur.offerer)
            await tryNextOffer(cur);
    }
    // reveals our key to the next queued offerer and shows its code
    async function tryNextOffer(cur) {
        const o = cur.queue.next();
        if (!o) {
            waiting.textContent = "Waiting for approval. Approve this device on one that is already in.";
            return;
        }
        cur.offerer = o.from;
        cur.offerPub = "";
        const my = epoch;
        let code;
        try {
            code = await confirmCode(o.pub, cur.req.pub);
        }
        catch {
            cur.offerer = "";
            await tryNextOffer(cur);
            return;
        }
        if (my !== epoch || roomKey || requesting !== cur || confirming)
            return;
        cur.offerPub = o.pub;
        waiting.hidden = false;
        waiting.textContent = `Waiting for approval - code ${code}`;
        socket.send({ type: "key-reveal", from: "", to: o.from, data: cur.req.pub });
        window.clearTimeout(cur.advance);
        cur.advance = window.setTimeout(() => {
            if (requesting !== cur || confirming || roomKey)
                return;
            cur.offerer = "";
            cur.offerPub = "";
            void tryNextOffer(cur);
        }, OFFER_WAIT_MS);
    }
    // holder: check the reveal against the commitment, then ask the user
    async function onKeyReveal(from, pubR) {
        const o = offer;
        if (!roomKey || !o || o.from !== from || !gate.reveal(from))
            return;
        const my = epoch;
        let code;
        try {
            if (b64uDecode(pubR).length !== 65 || !(await checkCommitment(pubR, o.commit))) {
                gate.deny();
                return;
            }
            code = await confirmCode(o.mine.pub, pubR);
        }
        catch {
            gate.deny();
            return;
        }
        if (my !== epoch || !roomKey)
            return;
        dropBox(from);
        const key = roomKey;
        // only removes its own box and its own map entry
        const done = () => {
            window.clearTimeout(timer);
            box.remove();
            if (approvalBoxes.get(from)?.box === box)
                approvalBoxes.delete(from);
        };
        const box = promptBox(`A device wants to join - code ${code}`, [
            [
                "Approve",
                async () => {
                    done();
                    try {
                        const g = await makeGrant(key, rid, pubR, o.mine);
                        socket.send({ type: "key-grant", from: "", to: from, data: g.data });
                        gate.approve();
                    }
                    catch {
                        gate.deny();
                        say("could not approve that device");
                    }
                },
            ],
            [
                "Deny",
                () => {
                    done();
                    gate.deny();
                },
            ],
        ]);
        const timer = window.setTimeout(() => {
            done();
            gate.deny();
        }, REQUEST_TTL_MS);
        approvalBoxes.set(from, { box, timer });
        approvals.append(box);
    }
    // only the device we revealed to may grant; the user compares the code
    async function onKeyGrant(from, data) {
        if (roomKey || !requesting || confirming || !requesting.offerPub || from !== requesting.offerer)
            return;
        const my = epoch;
        const cur = requesting;
        const forRid = rid;
        // the request must still be the active one after every await
        const active = () => my === epoch && !roomKey && requesting === cur && rid === forRid;
        let owned = false;
        let shown = false;
        try {
            const opened = await openGrant(cur.req, forRid, cur.offerPub, data);
            if (!active() || confirming)
                return;
            confirming = true;
            owned = true;
            window.clearTimeout(cur.timer);
            window.clearTimeout(cur.advance);
            const retry = () => {
                confirming = false;
                window.clearTimeout(cur.advance);
                requesting = null;
                waiting.hidden = true;
                waiting.replaceChildren();
                void seekKey();
            };
            const join = async () => {
                // the user may click late: room or request can have changed
                if (!active()) {
                    if (my === epoch && !roomKey)
                        confirming = false;
                    return;
                }
                try {
                    await adopt(opened.key);
                }
                catch {
                    say("could not save the room key, try again");
                    if (active())
                        retry();
                }
            };
            waiting.hidden = false;
            waiting.replaceChildren(promptBox(`Same code on the other screen? ${opened.code}`, [
                ["Yes, join", () => void join()],
                ["No", retry],
            ]));
            shown = true;
        }
        catch {
            // a grant that does not open is dropped; the request stays as it was
        }
        finally {
            if (owned && !shown)
                confirming = false;
        }
    }
    function stopCountdown() {
        codeToken.cancel();
        window.clearInterval(countdown);
        countdown = undefined;
    }
    async function showCode(code) {
        stopCountdown();
        const token = codeToken.next();
        codeEl.textContent = formatCode(code);
        const k = roomKey ? `&k=${await exportRoomKey(roomKey)}` : "";
        // a newer reply or a closed panel makes this one stale
        if (!codeToken.valid(token))
            return;
        drawQR(qrCanvas, `${location.origin}/#room=${rid}${k}`);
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
        storeKey(rid, null);
        epoch++;
        keyReady = false;
        clearRequest();
        applyKey(null);
        incoming = null;
        pending = null;
        lastTs = 0;
        setText(clip, "");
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
    applyKey(null);
    if (hashInfo) {
        linked = true;
        rid = hashInfo.rid;
        socket.query = `room=${hashInfo.rid}`;
    }
    refreshStatus(false);
    status.textContent = "connecting...";
    // sends the newest unsent edit; keeps it when the socket or key is not ready
    async function flushPending() {
        const key = roomKey;
        const forRid = rid;
        const p = pendingFor(pending, forRid);
        if (!p || !key || !keyReady)
            return;
        const my = epoch;
        let data;
        try {
            data = await encrypt(key, forRid, p.text, p.ts);
        }
        catch {
            say("could not encrypt the text");
            return;
        }
        if (my !== epoch || pending !== p || roomKey !== key)
            return;
        if (!socket.send({ type: "text", from: "", data }))
            return;
        pending = null;
        lastTs = Math.max(lastTs, p.ts);
    }
    const sendText = debounce(() => {
        void flushPending();
    }, 300);
    const onInput = () => {
        if (!roomKey)
            return;
        if (new TextEncoder().encode(clip.value).length > MAX_TEXT_BYTES) {
            pending = null;
            say("text is over 64 KiB and was not sent");
            return;
        }
        say("");
        pending = { rid, text: clip.value, ts: nextTs(Date.now(), Math.max(lastTs, pending ? pending.ts : 0)) };
        sendText();
    };
    clip.addEventListener("input", onInput);
    socket.connect();
}
