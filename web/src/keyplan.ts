export interface KeyState {
  hasKey: boolean;
  keyLoaded: boolean; // stored-key check for this hello is done
  peersKnown: boolean; // first peers message after this hello has arrived
  peers: number;
  requesting: boolean;
}

export type KeyPlan = "wait" | "generate" | "request" | "none";

// a device may only decide alone-vs-request once it knows the peer count
export function decide(s: KeyState): KeyPlan {
  if (s.hasKey || s.requesting) return "none";
  if (!s.keyLoaded || !s.peersKnown) return "wait";
  return s.peers <= 1 ? "generate" : "request";
}
