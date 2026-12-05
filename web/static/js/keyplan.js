// a device may only decide alone-vs-request once it knows the peer count
export function decide(s) {
    if (s.hasKey || s.requesting)
        return "none";
    if (!s.keyLoaded || !s.peersKnown)
        return "wait";
    return s.peers <= 1 ? "generate" : "request";
}
