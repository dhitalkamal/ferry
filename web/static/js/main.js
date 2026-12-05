import { Socket } from "./socket.js";
import { debounce, setStatus, setText } from "./ui.js";
const clip = document.getElementById("clip");
const status = document.getElementById("status");
if (clip && status) {
    status.textContent = "connecting...";
    let peers = 1;
    const socket = new Socket({
        onOpen: () => setStatus(status, true, peers),
        onClose: () => setStatus(status, false, peers),
        onMessage: (m) => {
            if (m.type === "text") {
                setText(clip, m.data);
            }
            else if (m.type === "peers") {
                peers = Number(m.data) || 1;
                setStatus(status, true, peers);
            }
        },
    });
    const sendText = debounce(() => socket.send({ type: "text", from: "", data: clip.value }), 300);
    clip.addEventListener("input", sendText);
    socket.connect();
}
