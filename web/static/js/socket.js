const MAX_DELAY_MS = 10000;
// Connects to /ws and reconnects with backoff 1s, 2s, 4s, up to 10s.
export class Socket {
    events;
    ws = null;
    delay = 1000;
    timer;
    constructor(events) {
        this.events = events;
    }
    connect() {
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(`${proto}//${location.host}/ws`);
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
            this.timer = window.setTimeout(() => this.connect(), this.delay);
            this.delay = Math.min(this.delay * 2, MAX_DELAY_MS);
        };
    }
    send(m) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(m));
        }
    }
}
