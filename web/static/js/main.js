import { b64uDecode, checkCommitment, commitment, confirmCode, decrypt, decryptPresence, encrypt, encryptPresence, exportRoomKey, generateRoomKey, importRoomKey, makeGrant, makeRequest, openGrant, } from "./crypto.js";
import { FileShare } from "./files.js";
import { LocalShare } from "./localfiles.js";
import { bindLocalSettings } from "./localview.js";
import { RtcManager } from "./rtc.js";
import { pastedFiles } from "./pastefiles.js";
import { decide } from "./keyplan.js";
import { ASK_KEY, AutoJoinLimiter, JoinWatch, acceptAuto, decide as decideJoin, readAsk, writeAsk } from "./autojoin.js";
import { NAME_KEY, buildKeyRequest, defaultName, parseKeyRequest, sanitizeName } from "./names.js";
import { GateLease, Latest, OfferGate, OfferQueue, decideIncoming, keyCandidates, nextTs, pendingFor } from "./races.js";
import { appendShared, joinShared, sharedIdFromSearch, withoutShared } from "./share.js";
import { deleteShared, readShared } from "./sharestore.js";
import { Socket } from "./socket.js";
import { RID_PATTERN, acceptGrant, forgetAll, loadHome, openOnLoad, saveHome } from "./home.js";
import { addHistory, firstLine, loadHistory, saveHistory } from "./history.js";
import { Sheets, Toast, approveSheet, cleanCode, copyText, debounce, formatAgo, formatCode, formatCountdown, hideSheetRoot, renderConfirm, renderNoKey, renderWaiting, setLock, setStatus, setText, } from "./ui.js";
const CODE_TTL_MS = 5 * 60 * 1000;
const DISCOVERY_IDLE_MS = 5 * 60 * 1000; // hidden this long: drop the discovery socket
const REQUEST_TTL_MS = 2 * 60 * 1000;
const OFFER_WAIT_MS = 20 * 1000; // requester: time a grant gets before the next offer is tried
const MAX_TEXT_BYTES = 64 * 1024;
function el(id) {
    return document.getElementById(id);
}
const clip = el("clip");
const status = el("status");
const devicesSheet = el("devices-sheet");
const devSelf = el("devices-self");
const devEdit = el("devices-edit");
const devForm = el("devices-form");
const devInput = el("devices-input");
const devList = el("devices-list");
const devCount = el("devices-count");
const devDone = el("devices-done");
const linkBtn = el("link-btn");
const leaveBtn = el("leave-btn");
const panel = el("link-panel");
const codeEl = el("link-code");
const timerEl = el("link-timer");
const qrCanvas = el("link-qr");
const codeForm = el("code-form");
const codeInput = el("code-input");
const enterBtn = el("enter-btn");
const enterSheet = el("enter-sheet");
const enterCancel = el("enter-cancel");
const codeError = el("code-error");
const otp = el("otp");
const linkDone = el("link-done");
const shareBtn = el("share-btn");
const timerLabel = el("link-timer-label");
const syncLabel = el("sync-label");
const copyBtn = el("copy-btn");
const clearBtn = el("clear-btn");
const dot = el("dot");
const app = el("app");
const toastBox = el("toast");
const notice = el("notice");
const dropOverlay = el("drop-overlay");
const lock = el("lock");
const waiting = el("waiting");
const approvals = el("approvals");
const dropZone = el("drop-zone");
const pickBtn = el("pick-btn");
const fileInput = el("file-input");
const fileList = el("file-list");
const historyBtn = el("history-btn");
const pasteBtn = el("paste-btn");
const historySheet = el("history-sheet");
const historyList = el("history-list");
const historyEmpty = el("history-empty");
const historyClear = el("history-clear");
const historyDone = el("history-done");
const forgetBtn = el("forget-btn");
const askJoinBox = el("ask-join");
const previewSheet = el("preview-sheet");
// #room=<rid>&k=<key>; the fragment never goes to the server
function parseHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    const rid = p.get("room");
    if (!rid || !RID_PATTERN.test(rid))
        return null;
    return { rid, k: p.get("k") ?? "" };
}
// set first thing when the user forgets this device: in-flight work must not
// write anything back to storage after that
let forgotten = false;
function storedKey(rid) {
    try {
        return localStorage.getItem(`ferry:key:${rid}`);
    }
    catch {
        return null;
    }
}
function storeKey(rid, raw) {
    if (forgotten)
        return;
    try {
        if (raw === null)
            localStorage.removeItem(`ferry:key:${rid}`);
        else
            localStorage.setItem(`ferry:key:${rid}`, raw);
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
if (clip && status && linkBtn && leaveBtn && panel && codeEl && timerEl && qrCanvas && codeForm && codeInput && notice && lock && waiting && approvals && dropZone && pickBtn && fileInput && fileList && enterBtn && enterSheet && enterCancel && codeError && otp && linkDone && shareBtn && timerLabel && syncLabel && copyBtn && clearBtn && toastBox && dropOverlay && app) {
    status.textContent = "connecting...";
    let peers = 1;
    let rid = "";
    let linked = false;
    const joinWatch = new JoinWatch();
    const autoAccept = () => acceptAuto({ linked, joiningCode, hasHome: home !== null });
    // set while a code join is in flight; the code is single use, so on hello
    // the socket switches to ?room= for reconnects
    let joiningCode = false;
    let countdown;
    const codeToken = new Latest();
    // key state
    let roomKey = null;
    let roomKeyRid = ""; // the room roomKey belongs to
    let peersKnown = false; // first peers message after the current hello
    let keyReady = false; // false while the stored key for this rid is loading
    // offerer/offerPub name the offer being tried; others wait in the queue
    let requesting = null;
    // device names: ours is stored; the others arrive end-to-end encrypted
    const loadName = () => {
        let saved = "";
        try {
            saved = sanitizeName(localStorage.getItem(NAME_KEY));
        }
        catch {
            // storage blocked: use the default
        }
        return saved || defaultName(navigator.userAgent, navigator.maxTouchPoints);
    };
    let myName = loadName();
    const names = new Map(); // client id -> name
    const rawPresence = new Map(); // sealed, kept until the key is ready
    let lastTs = 0; // newest text timestamp accepted in this room
    let confirming = false; // a grant was opened and awaits the user's check
    let incoming = null; // latest ciphertext seen, kept until a key arrives
    let epoch = 0; // bumped on every hello so stale async work is dropped
    // newest local edit not yet sent (socket closed or key not ready)
    let pending = null;
    let hashInfo = parseHash();
    // the room this device always returns to, and its key
    let home = loadHome(localStorage);
    let connected = false;
    // errors and short notices show as a toast; say("") clears it
    const toast = new Toast(toastBox, notice, toastBox.querySelector("use"));
    const say = (msg) => toast.show(msg, false);
    const ok = (msg) => toast.show(msg, true);
    let lastSync = 0; // when text last went out or came in, ms; 0 = never
    let lastLink = ""; // the link the open Link device sheet shows
    const sheets = new Sheets(app, [panel, enterSheet, devicesSheet, historySheet, previewSheet, waiting, approvals]);
    const paintSync = () => {
        syncLabel.textContent = lastSync ? (Date.now() - lastSync < 60_000 ? "Synced just now" : `Synced ${formatAgo(Date.now() - lastSync)}`) : "Not synced yet";
    };
    const markSynced = () => {
        lastSync = Date.now();
        paintSync();
    };
    window.setInterval(paintSync, 30_000);
    const share = new FileShare({
        zone: dropZone,
        pick: pickBtn,
        input: fileInput,
        list: fileList,
        overlay: dropOverlay,
        say,
        preview: {
            root: previewSheet,
            img: el("preview-img"),
            title: el("preview-title"),
            close: el("preview-close"),
            download: el("preview-download"),
        },
    });
    // same-network transfers: the hub only relays sealed signals
    let selfId = "";
    const rtc = new RtcManager({
        self: () => selfId,
        rid: () => rid,
        key: () => roomKey,
        send: (to, data) => void socket.send({ type: "rtc", from: "", to, data }),
    });
    const local = new LocalShare({
        box: el("local-box"),
        list: el("local-list"),
        rtc,
        key: () => roomKey,
        rid: () => rid,
        self: () => selfId,
        peers: () => peers,
        nameOf: (id) => names.get(id) ?? "",
        send: (type, data) => socket.send({ type, from: "", data }),
        say,
        uploadNow: (f) => share.uploadNow(f),
    }, localStorage);
    share.routeFile = (f) => local.take(f);
    // Cmd/Ctrl+V with an image or file and no text shares it as a file
    document.addEventListener("paste", (ev) => {
        const files = pastedFiles(ev.clipboardData);
        if (files.length === 0)
            return;
        ev.preventDefault();
        if (!roomKey)
            return say("waiting for the room key; files cannot be shared yet");
        share.addFiles(files);
        const one = files[0].type.startsWith("image/") ? "Sharing pasted image" : "Sharing pasted file";
        ok(files.length === 1 ? one : `Sharing ${files.length} pasted files`);
    });
    const localOn = el("local-on");
    const localEnc = el("local-enc");
    if (localOn && localEnc)
        bindLocalSettings(localOn, localEnc, localStorage);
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
    const inHome = () => home !== null && rid === home.rid;
    const refreshStatus = (up) => {
        connected = up;
        setStatus(status, up, peers, linked, dot, inHome());
        leaveBtn.hidden = !linked || inHome();
    };
    const setHome = (h) => {
        home = h;
        if (!forgotten)
            saveHome(localStorage, h);
        refreshStatus(connected);
        syncDiscovery();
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
                const before = peers;
                peers = Number(m.data) || 1;
                peersKnown = true;
                if (peers > before) {
                    sendPresenceSoon();
                    local.peersUp();
                }
                paintDevices();
                refreshStatus(true);
                if (keyReady)
                    void seekKey();
            }
            else if (m.type === "key-request") {
                void mainHolder.onRequest(m.from, m.data, m.via);
            }
            else if (m.type === "presence") {
                void onPresence(m.from, m.data);
            }
            else if (m.type === "rtc") {
                void rtc.onSignal(m.from, m.data);
            }
            else if (m.type === "local-file") {
                void local.onLocalFile(m.from, m.data);
            }
            else if (m.type === "local-gone") {
                void local.onLocalGone(m.from, m.data);
            }
            else if (m.type === "left") {
                rtc.drop(m.from);
                local.dropFrom(m.from);
                names.delete(m.from);
                rawPresence.delete(m.from);
                paintDevices();
            }
            else if (m.type === "key-offer") {
                void onKeyOffer(m.from, m.data);
            }
            else if (m.type === "key-reveal") {
                void mainHolder.onReveal(m.from, m.data);
            }
            else if (m.type === "key-grant") {
                void onKeyGrant(m.from, m.data);
            }
            else if (m.type === "hello") {
                rid = m.data;
                selfId = m.from;
                local.onHello(rid);
                peersKnown = false;
                names.clear();
                rawPresence.clear();
                paintDevices();
                // text typed in another room must never go to this one
                pending = pendingFor(pending, m.data);
                // a ciphertext from the previous room must never meet this room's key
                incoming = null;
                share.setRid(rid);
                clips = loadHistory(localStorage, rid);
                if (!historySheet.hidden)
                    paintHistory();
                void loadKey(rid);
                syncDiscovery();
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
                    codeEl.classList.add("error");
                    setTimerText("", "");
                    lastLink = "";
                    shareBtn.disabled = true;
                }
            }
        },
    });
    function applyKey(key, raw = null) {
        roomKey = key;
        roomKeyRid = key ? rid : "";
        if (key)
            joinWatch.keyed();
        else
            joinWatch.reset();
        share.setKey(key, raw);
        local.setKey(key, raw);
        clip.readOnly = key === null;
        copyBtn.disabled = key === null;
        clearBtn.disabled = key === null;
        pasteBtn.disabled = key === null;
        setLock(lock, key !== null);
        if (key) {
            void sendPresence();
            for (const [from, data] of Array.from(rawPresence))
                void onPresence(from, data);
        }
        else {
            names.clear();
            paintDevices();
        }
        syncDiscovery();
    }
    async function sendPresence() {
        const key = roomKey;
        const my = epoch;
        if (!key || !rid)
            return;
        try {
            const data = await encryptPresence(key, rid, myName);
            if (my !== epoch || key !== roomKey)
                return;
            socket.send({ type: "presence", from: "", data });
        }
        catch {
            // a name is not worth an error
        }
    }
    const sendPresenceSoon = debounce(() => void sendPresence(), 300);
    async function onPresence(from, data) {
        if (!from || typeof data !== "string")
            return;
        if (!roomKey) {
            // the key may arrive later; keep a few
            if (rawPresence.size < 64 || rawPresence.has(from))
                rawPresence.set(from, data);
            return;
        }
        const my = epoch;
        const key = roomKey;
        try {
            const name = await decryptPresence(key, rid, data);
            if (my !== epoch || key !== roomKey || !name)
                return;
            if (peersKnown && joinWatch.isNew(from, name))
                ok(`${name} joined your devices`);
            names.set(from, name);
            rawPresence.delete(from);
            paintDevices();
            local.render();
        }
        catch {
            // wrong room or key: ignore
        }
    }
    function clearRequest() {
        if (requesting) {
            window.clearTimeout(requesting.timer);
            window.clearTimeout(requesting.advance);
        }
        requesting = null;
        confirming = false;
        hideSheetRoot(waiting);
        mainHolder.reset();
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
            addClip(msg.t);
            markSynced();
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
        // a reconnect to the same room keeps its key in place while it reloads, so
        // running transfers do not see a gap
        if (!(roomKey && roomKeyRid === forRid))
            applyKey(null);
        const fromLink = hashInfo && hashInfo.rid === forRid && hashInfo.k ? hashInfo.k : null;
        let key = null;
        let raw = null;
        // a corrupt stored key falls back to the one from the link, same run
        for (const cand of keyCandidates(storedKey(forRid), fromLink, home && home.rid === forRid ? home.key : null)) {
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
            if (fromLink !== null && raw !== null)
                setHome({ rid: forRid, key: raw });
            applyKey(key, raw);
            await showIncoming();
            void flushPending();
            void applyShared();
        }
        else {
            applyKey(null);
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
                renderNoKey(waiting);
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
        renderWaiting(waiting, null, autoAccept());
        socket.send({ type: "key-request", from: "", data: buildKeyRequest(commit, myName) });
    }
    // dest: the room the key belongs to, when a discovery grant named another one
    async function adopt(key, dest = "") {
        const my = epoch;
        const forRid = rid;
        const raw = await exportRoomKey(key);
        if (my !== epoch || rid !== forRid)
            return;
        const target = dest && dest !== forRid ? dest : forRid;
        storeKey(target, raw);
        setHome({ rid: target, key: raw });
        if (target !== forRid) {
            switchRoom(target);
            return;
        }
        clearRequest();
        applyKey(key, raw);
        await showIncoming();
        void flushPending();
        void applyShared();
    }
    // moves this tab to another room whose key is already stored
    function switchRoom(to) {
        epoch++;
        keyReady = false;
        clearRequest();
        applyKey(null);
        incoming = null;
        lastTs = 0;
        linked = true;
        joiningCode = false;
        hashInfo = null;
        socket.query = `room=${to}`;
        history.replaceState(null, "", `#room=${to}`);
        closeLink();
        ok("Joined your devices");
        socket.reconnect();
    }
    // holder side of the key exchange. The main and the discovery connection
    // share one gate, so the device has one outstanding offer in total.
    const offerGate = new OfferGate(Date.now);
    // one limiter for both holders, so the device auto-joins one request per interval
    const autoLimiter = new AutoJoinLimiter();
    function makeHolder(env, tag) {
        const gate = new GateLease(offerGate, tag);
        let offer = null;
        let gen = 0;
        const boxes = new Map();
        const dropBox = (from) => {
            const old = boxes.get(from);
            if (!old)
                return;
            window.clearTimeout(old.timer);
            old.box.remove();
            boxes.delete(from);
        };
        // While an offer is outstanding further requests are ignored, so a hostile
        // server cannot collect many offers and look for one whose code matches.
        async function onRequest(from, data, via) {
            if (!env.key() || !from)
                return;
            const parsed = parseKeyRequest(data);
            if (!parsed)
                return;
            const { commit, label } = parsed;
            const my = gen;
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
            if (my !== gen || !env.key())
                return;
            dropBox(from);
            offer = { from, mine, commit, label, net: via === "net" };
            env.send({ type: "key-offer", from: "", to: from, data: mine.pub });
        }
        // check the reveal against the commitment, then ask the user
        async function onReveal(from, pubR) {
            const o = offer;
            if (!env.key() || !o || o.from !== from || !gate.reveal(from))
                return;
            const my = gen;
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
            const key = env.key();
            if (my !== gen || !key)
                return;
            dropBox(from);
            const forRid = env.rid();
            const homeRid = env.home?.();
            // only removes its own box and its own map entry
            const done = () => {
                window.clearTimeout(timer);
                box.remove();
                if (boxes.get(from)?.box === box)
                    boxes.delete(from);
            };
            const grant = async (auto) => {
                try {
                    const g = await makeGrant(key, forRid, pubR, o.mine, homeRid);
                    if (!env.send({ type: "key-grant", from: "", to: from, data: g.data })) {
                        gate.deny();
                        say(auto ? "Could not add the device - connection lost" : "Could not approve - connection lost");
                        return;
                    }
                    gate.approve();
                    ok(auto ? `${o.label || "A device"} joined your devices` : "Device approved");
                }
                catch {
                    gate.deny();
                    say(auto ? "could not add that device" : "could not approve that device");
                }
            };
            // the server says the requester joined by address and Ask is off: the
            // exchange above already ran, only the click is skipped
            // read now, not at load: another tab may have changed it
            if (decideJoin(o.net, readAsk(localStorage), autoLimiter) === "auto") {
                // this device announces the join itself; its presence must not repeat it
                joinWatch.isNew(from, o.label);
                await grant(true);
                return;
            }
            const box = approveSheet(code, o.label, async () => {
                done();
                await grant(false);
            }, () => {
                done();
                gate.deny();
            }, homeRid !== undefined);
            const timer = window.setTimeout(() => {
                done();
                gate.deny();
            }, REQUEST_TTL_MS);
            boxes.set(from, { box, timer });
            approvals.append(box);
        }
        function reset() {
            gen++;
            boxes.forEach((b) => {
                window.clearTimeout(b.timer);
                b.box.remove();
            });
            boxes.clear();
            offer = null;
            gate.reset();
        }
        return { onRequest, onReveal, reset };
    }
    const mainHolder = makeHolder({
        send: (m) => socket.send(m),
        key: () => roomKey,
        rid: () => rid,
    }, "main");
    // Discovery: while this device sits in its home room it also listens in the
    // network room, only to hand the home key to new devices. It never sends or
    // shows text, files or names there.
    let discRid = "";
    let discSkip = ""; // the home rid that turned out to be the network room itself
    let hiddenLong = false;
    let hiddenTimer;
    const disc = new Socket({
        onOpen: () => undefined,
        onClose: () => {
            discRid = "";
            discHolder.reset();
        },
        onMessage: (m) => {
            if (m.type === "hello") {
                discRid = m.data;
                discHolder.reset();
                if (home && m.data === home.rid) {
                    // the main connection already serves this room
                    discSkip = home.rid;
                    disc.close();
                    discRid = "";
                }
            }
            else if (m.type === "key-request") {
                void discHolder.onRequest(m.from, m.data, m.via);
            }
            else if (m.type === "key-reveal") {
                void discHolder.onReveal(m.from, m.data);
            }
        },
    });
    const discHolder = makeHolder({
        send: (m) => disc.send(m),
        key: () => (home && rid === home.rid && discRid !== "" && discRid !== home.rid ? roomKey : null),
        rid: () => discRid,
        home: () => home?.rid,
    }, "disc");
    function syncDiscovery() {
        // not tied to roomKey: the main socket clears it on every hello and an open approve box must survive that
        const want = !forgotten && home !== null && rid === home.rid && discSkip !== home.rid && !hiddenLong;
        if (want && !disc.running)
            disc.connect();
        else if (!want && disc.running) {
            disc.close();
            discHolder.reset();
            discRid = "";
        }
    }
    document.addEventListener("visibilitychange", () => {
        window.clearTimeout(hiddenTimer);
        hiddenTimer = undefined;
        if (document.hidden) {
            hiddenTimer = window.setTimeout(() => {
                hiddenLong = true;
                syncDiscovery();
            }, DISCOVERY_IDLE_MS);
        }
        else if (hiddenLong) {
            hiddenLong = false;
            discSkip = "";
            syncDiscovery();
        }
    });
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
            renderWaiting(waiting, null, autoAccept());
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
        renderWaiting(waiting, code, autoAccept());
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
    // only the device we revealed to may grant; the user compares the code
    async function onKeyGrant(from, data) {
        if (roomKey || !requesting || confirming || !requesting.offerPub || from !== requesting.offerer)
            return;
        const my = epoch;
        const cur = requesting;
        const forRid = rid;
        // the request must still be the active one after every await
        const active = () => my === epoch && !roomKey && requesting === cur && rid === forRid;
        // a grant may move us to another room only if we asked from the network room
        const fromNetwork = !linked && home === null;
        let owned = false;
        let shown = false;
        try {
            const opened = await openGrant(cur.req, forRid, cur.offerPub, data);
            if (!active() || confirming)
                return;
            const verdict = acceptGrant({ fromNetwork, rid: forRid, grantHome: opened.home });
            if (verdict === "reject") {
                // treated like a failed grant: ask again
                window.clearTimeout(cur.timer);
                window.clearTimeout(cur.advance);
                requesting = null;
                hideSheetRoot(waiting);
                say("that device sent a key for another room, asking again");
                void seekKey();
                return;
            }
            confirming = true;
            owned = true;
            window.clearTimeout(cur.timer);
            window.clearTimeout(cur.advance);
            const retry = () => {
                confirming = false;
                window.clearTimeout(cur.advance);
                requesting = null;
                hideSheetRoot(waiting);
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
                    await adopt(opened.key, verdict === "move" ? opened.home : "");
                }
                catch {
                    say("could not save the room key, try again");
                    if (active())
                        retry();
                }
            };
            if (autoAccept()) {
                // asked from the network room: the holder side decides whether a
                // person approves, so there is no code to compare here
                shown = true;
                await join();
                if (!roomKey && active())
                    confirming = false;
                return;
            }
            renderConfirm(waiting, opened.code, () => void join(), retry, verdict === "move");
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
    function setTimerText(label, value) {
        timerLabel.textContent = label;
        timerEl.textContent = value;
    }
    function closeLink() {
        panel.hidden = true;
        stopCountdown();
    }
    async function showCode(code) {
        stopCountdown();
        const token = codeToken.next();
        codeEl.classList.remove("error");
        codeEl.textContent = formatCode(code);
        const k = roomKey ? `&k=${await exportRoomKey(roomKey)}` : "";
        // a newer reply or a closed panel makes this one stale
        if (!codeToken.valid(token))
            return;
        lastLink = `${location.origin}/#room=${rid}${k}`;
        shareBtn.disabled = false;
        drawQR(qrCanvas, lastLink);
        const end = Date.now() + CODE_TTL_MS;
        const tick = () => {
            const left = end - Date.now();
            if (left <= 0) {
                stopCountdown();
                setTimerText("", "Code expired");
                return;
            }
            setTimerText("Code expires in", formatCountdown(left));
        };
        tick();
        countdown = window.setInterval(tick, 1000);
    }
    function openLink() {
        codeEl.classList.remove("error");
        codeEl.textContent = "...";
        setTimerText("", "");
        lastLink = "";
        shareBtn.disabled = true;
        panel.hidden = false;
        socket.send({ type: "pair-create", from: "", data: "" });
    }
    linkBtn.addEventListener("click", () => {
        if (!panel.hidden)
            closeLink();
        else
            openLink();
    });
    linkDone.addEventListener("click", closeLink);
    sheets.dismissible(panel, { can: () => true, dismiss: closeLink });
    shareBtn.addEventListener("click", async () => {
        if (!lastLink)
            return;
        if (typeof navigator.share === "function") {
            try {
                await navigator.share({ url: lastLink });
                return;
            }
            catch (err) {
                // the user closing the share menu is not an error
                if (err instanceof DOMException && err.name === "AbortError")
                    return;
            }
        }
        if (await copyText(lastLink))
            ok("Link copied");
        else
            say("could not copy the link");
    });
    // ---- devices sheet ----
    function paintDevices() {
        if (devicesSheet.hidden)
            return;
        if (devForm.hidden)
            devSelf.textContent = myName;
        devList.replaceChildren();
        const known = Array.from(names.values());
        const others = Math.max(0, peers - 1);
        for (let i = 0; i < others; i++) {
            const li = document.createElement("li");
            li.textContent = known[i] ?? "Device";
            devList.append(li);
        }
        devCount.textContent = `${peers} ${peers === 1 ? "device" : "devices"}`;
    }
    const closeDevices = () => {
        devicesSheet.hidden = true;
        stopEdit();
    };
    function startEdit() {
        devInput.value = myName;
        devForm.hidden = false;
        devEdit.hidden = true;
        devSelf.hidden = true;
        devInput.focus();
        devInput.select();
    }
    function stopEdit() {
        devForm.hidden = true;
        devEdit.hidden = false;
        devSelf.hidden = false;
    }
    if (askJoinBox) {
        // off by default: devices on the same network join without a prompt
        askJoinBox.checked = readAsk(localStorage);
        askJoinBox.addEventListener("change", () => writeAsk(localStorage, askJoinBox.checked));
        window.addEventListener("storage", (ev) => {
            if (ev.key === ASK_KEY || ev.key === null)
                askJoinBox.checked = readAsk(localStorage);
        });
    }
    forgetBtn.addEventListener("click", () => {
        if (!window.confirm("Forget this device? Its saved room, keys and clip history are deleted from this browser."))
            return;
        forgotten = true;
        recordSoon.cancel();
        socket.close();
        disc.close();
        discHolder.reset();
        forgetAll(localStorage);
        history.replaceState(null, "", location.pathname);
        location.reload();
    });
    status.addEventListener("click", () => {
        forgetBtn.hidden = home === null;
        devicesSheet.hidden = false;
        stopEdit();
        paintDevices();
    });
    devEdit.addEventListener("click", startEdit);
    devDone.addEventListener("click", closeDevices);
    sheets.dismissible(devicesSheet, { can: () => true, dismiss: closeDevices });
    devForm.addEventListener("submit", (ev) => {
        ev.preventDefault();
        const next = sanitizeName(devInput.value);
        if (!next) {
            say("Enter a name of 1 to 32 characters");
            return;
        }
        myName = next;
        try {
            localStorage.setItem(NAME_KEY, next);
        }
        catch {
            // kept for this visit only
        }
        stopEdit();
        paintDevices();
        void sendPresence();
    });
    leaveBtn.addEventListener("click", () => {
        names.clear();
        rawPresence.clear();
        storeKey(rid, null);
        epoch++;
        keyReady = false;
        clearRequest();
        applyKey(null);
        incoming = null;
        pending = null;
        lastTs = 0;
        lastSync = 0;
        paintSync();
        setText(clip, "");
        history.replaceState(null, "", location.pathname + location.search);
        linked = false;
        joiningCode = false;
        socket.query = "";
        closeLink();
        say("");
        socket.reconnect();
    });
    // waiting sheet: Esc or a click outside hides it; the confirm step stays
    sheets.dismissible(waiting, { can: () => !confirming, dismiss: () => hideSheetRoot(waiting) });
    // ---- enter code sheet ----
    const boxes = Array.from(otp.querySelectorAll(".box"));
    const paintBoxes = () => {
        const v = codeInput.value;
        const focused = document.activeElement === codeInput;
        boxes.forEach((b, i) => {
            b.textContent = v[i] ?? "";
            b.classList.toggle("cur", focused && i === Math.min(v.length, boxes.length - 1));
        });
    };
    const setCodeError = (msg) => {
        codeError.textContent = msg;
    };
    const closeEnter = () => {
        enterSheet.hidden = true;
        codeInput.value = "";
        setCodeError("");
        paintBoxes();
    };
    const toEnd = () => codeInput.setSelectionRange(codeInput.value.length, codeInput.value.length);
    codeInput.addEventListener("input", () => {
        const clean = cleanCode(codeInput.value);
        if (clean !== codeInput.value)
            codeInput.value = clean;
        setCodeError("");
        paintBoxes();
    });
    for (const t of ["focus", "blur", "click", "select"])
        codeInput.addEventListener(t, () => {
            if (t !== "blur")
                toEnd();
            paintBoxes();
        });
    enterBtn.addEventListener("click", () => {
        setCodeError("");
        enterSheet.hidden = false;
        paintBoxes();
    });
    enterCancel.addEventListener("click", closeEnter);
    sheets.dismissible(enterSheet, { can: () => true, dismiss: closeEnter });
    let joinBusy = false;
    codeForm.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        if (joinBusy)
            return;
        const clean = cleanCode(codeInput.value);
        if (!clean) {
            setCodeError("Type the 8-character code first.");
            return;
        }
        if (clean.length !== 8) {
            setCodeError("A code has 8 characters.");
            return;
        }
        const code = formatCode(clean);
        if (home && !window.confirm("Switch to this room? Your current devices will need to link again."))
            return;
        say("");
        // a plain request tells us why a code is refused, which a failed
        // WebSocket handshake hides; it does not use up the code
        const q = `code=${encodeURIComponent(code)}`;
        let resp;
        joinBusy = true;
        try {
            resp = await fetch(`/ws?${q}`);
        }
        catch {
            setCodeError("could not reach the server");
            return;
        }
        finally {
            joinBusy = false;
        }
        if (resp.status === 404) {
            setCodeError("code not found or expired");
        }
        else if (resp.status === 429) {
            setCodeError("too many tries, wait a minute");
        }
        else if (resp.status === 204) {
            closeEnter();
            joiningCode = true;
            socket.query = q;
            socket.reconnect();
        }
        else {
            setCodeError("could not join, try again");
        }
    });
    applyKey(null);
    const pageCode = new URLSearchParams(location.search).get("code");
    let plan = openOnLoad({ home, hash: hashInfo, code: pageCode });
    if (plan.kind === "link" && plan.confirm && !window.confirm("Switch to this room? Your current devices will need to link again.")) {
        // keep the home; the link is dropped
        hashInfo = null;
        history.replaceState(null, "", location.pathname + location.search);
        plan = openOnLoad({ home, hash: null, code: pageCode });
    }
    if (plan.kind === "link") {
        linked = true;
        rid = plan.rid;
        socket.query = `room=${plan.rid}`;
    }
    else if (home) {
        // a remembered device goes straight to its room with the stored key
        linked = true;
        rid = home.rid;
        if (storedKey(home.rid) === null)
            storeKey(home.rid, home.key);
        socket.query = `room=${home.rid}`;
    }
    if (plan.kind === "code") {
        codeInput.value = cleanCode(plan.code);
        enterSheet.hidden = false;
        paintBoxes();
    }
    refreshStatus(false);
    status.textContent = "connecting...";
    paintSync();
    // content handed over by the Android share sheet: kept until the key is ready
    let sharedId = sharedIdFromSearch(location.search);
    let sharing = false;
    async function applyShared() {
        const id = sharedId;
        const key = roomKey;
        if (!id || !key || !keyReady || sharing)
            return;
        sharing = true;
        try {
            const item = await readShared(id);
            if (roomKey !== key)
                return; // key changed meanwhile; try again on the next key
            sharedId = null;
            let done = true;
            if (item) {
                const text = joinShared(item.title, item.text, item.url);
                if (text) {
                    clip.value = appendShared(clip.value, text);
                    onInput();
                    if (new TextEncoder().encode(clip.value).length > MAX_TEXT_BYTES)
                        done = false;
                }
                if (item.files.length)
                    share.addFiles(item.files);
            }
            await deleteShared(id).catch(() => undefined);
            history.replaceState(null, "", location.pathname + withoutShared(location.search) + location.hash);
            if (done)
                ok("Shared to Ferry");
        }
        catch {
            sharedId = null;
            say("could not read the shared content");
        }
        finally {
            sharing = false;
        }
    }
    if (sharedId)
        toast.show("Will share once connected", true);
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
        markSynced();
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
        recordFor = rid;
        recordSoon();
        pending = { rid, text: clip.value, ts: nextTs(Date.now(), Math.max(lastTs, pending ? pending.ts : 0)) };
        sendText();
    };
    clip.addEventListener("input", onInput);
    copyBtn.addEventListener("click", async () => {
        if (await copyText(clip.value))
            ok("Copied");
        else
            say("could not copy the text");
    });
    clearBtn.addEventListener("click", () => {
        if (!roomKey)
            return;
        clip.value = "";
        onInput();
        clip.focus();
    });
    // ---- clip history: kept on this device only ----
    // one list per room, so a restore only offers this room's clips
    let clips = loadHistory(localStorage, rid);
    function addClip(text) {
        if (forgotten || !rid)
            return;
        clips = addHistory(clips, text, Date.now());
        saveHistory(localStorage, rid, clips);
    }
    // typing makes many texts; only the one left after a pause is kept
    let recordFor = "";
    const recordSoon = debounce(() => {
        if (recordFor === rid)
            addClip(clip.value);
    }, 2000);
    function paintHistory() {
        historyEmpty.hidden = clips.length > 0;
        historyClear.disabled = clips.length === 0;
        historyList.replaceChildren(...clips.map((c) => {
            const li = document.createElement("li");
            const b = document.createElement("button");
            b.type = "button";
            const t = document.createElement("span");
            t.className = "h-text";
            t.textContent = firstLine(c.t);
            const when = document.createElement("span");
            when.className = "h-time";
            when.textContent = formatAgo(Date.now() - c.at);
            b.append(t, when);
            b.addEventListener("click", () => {
                if (!roomKey) {
                    say("waiting for the room key");
                    return;
                }
                closeHistory();
                clip.value = c.t;
                onInput();
                addClip(c.t);
                ok("Restored");
            });
            li.append(b);
            return li;
        }));
    }
    const closeHistory = () => {
        historySheet.hidden = true;
    };
    historyBtn.addEventListener("click", () => {
        paintHistory();
        historySheet.hidden = false;
    });
    historyDone.addEventListener("click", closeHistory);
    historyClear.addEventListener("click", () => {
        clips = [];
        if (!forgotten)
            saveHistory(localStorage, rid, clips);
        paintHistory();
    });
    sheets.dismissible(historySheet, { can: () => true, dismiss: closeHistory });
    sheets.dismissible(previewSheet, { can: () => true, dismiss: () => share.closePreview() });
    pasteBtn.addEventListener("click", async () => {
        if (!roomKey)
            return;
        try {
            const text = await navigator.clipboard.readText();
            if (text === "") {
                say("The clipboard is empty");
                return;
            }
            clip.value = text;
            onInput();
            addClip(text);
            ok("Pasted");
        }
        catch {
            say("Paste not allowed - long-press the box and paste");
        }
    });
    socket.connect();
}
if ("serviceWorker" in navigator) {
    // network-only worker: makes the app installable and catches shares
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => undefined);
}
