export interface KeyState {
  hasKey: boolean;
  keyLoaded: boolean; // stored-key check for this hello is done
  peersKnown: boolean; // first peers message after this hello has arrived
  peers: number;
  requesting: boolean;
  linked: boolean; // joined by code or ?room= link, so this room may already have a key
}

export type KeyPlan = "wait" | "generate" | "request" | "none";

// a device may only decide alone-vs-request once it knows the peer count
export function decide(s: KeyState): KeyPlan {
  if (s.hasKey || s.requesting) return "none";
  if (!s.keyLoaded || !s.peersKnown) return "wait";
  if (s.peers > 1) return "request";
  // a linked room must never get a second key; wait for a holder
  return s.linked ? "wait" : "generate";
}
