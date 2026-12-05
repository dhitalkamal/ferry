const MAX_DELAY_MS = 10000;
// Connects to /ws and reconnects with backoff 1s, 2s, 4s, up to 10s.
// `query` is the part after "?" (empty for the network room).
export class Socket {
    events;
    ws = null;
    delay = 1000;
    timer;
    query = "";
    on = false;
    constructor(events) {
        this.events = events;
    }
    get running() {
        return this.on;
    }
    connect() {
        this.on = true;
        window.clearTimeout(this.timer);
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const q = this.query ? `?${this.query}` : "";
        const ws = new WebSocket(`${proto}//${location.host}/ws${q}`);
        this.ws = ws;
        ws.onopen = () => {
            this.delay = 1000;
            this.events.onOpen();
        };
        ws.onmessage = (ev) => {
            try {
                this.events.onMessage(JSON.parse(String(ev.data)));
            }
            catch {
                // ignore frames that are not valid messages
            }
        };
        ws.onclose = () => {
            if (this.ws !== ws)
                return;
            this.ws = null;
            this.events.onClose();
            if (!this.on)
                return;
            this.timer = window.setTimeout(() => this.connect(), this.delay);
            this.delay = Math.min(this.delay * 2, MAX_DELAY_MS);
        };
    }
    // Stops for good until connect() is called again; onClose does not fire.
    close() {
        this.on = false;
        window.clearTimeout(this.timer);
        const old = this.ws;
        this.ws = null;
        if (old)
            old.close();
    }
    // Drops the current connection and connects again with the current query.
    reconnect() {
        const old = this.ws;
        this.ws = null;
        if (old)
            old.close();
        this.delay = 1000;
        this.connect();
    }
    // false when the socket is not open, so the caller can keep the message
    send(m) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(m));
            return true;
        }
        return false;
    }
}
