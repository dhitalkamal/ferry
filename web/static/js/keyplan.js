// a device may only decide alone-vs-request once it knows the peer count
export function decide(s) {
    if (s.hasKey || s.requesting)
        return "none";
    if (!s.keyLoaded || !s.peersKnown)
        return "wait";
    if (s.peers > 1)
        return "request";
    // a linked room must never get a second key; wait for a holder
    return s.linked ? "wait" : "generate";
}
