/** Global privacy mode: when enabled, formatted money values are masked. */
const KEY = "wallet_privacy_mode";
const EVENT = "wallet-privacy-toggle";

let cached: boolean | null = null;

export function isPrivacyMode(): boolean {
  if (cached !== null) return cached;
  try {
    cached = typeof window !== "undefined" && localStorage.getItem(KEY) === "1";
  } catch {
    cached = false;
  }
  return cached;
}

export function setPrivacyMode(on: boolean) {
  cached = on;
  try {
    localStorage.setItem(KEY, on ? "1" : "0");
    window.dispatchEvent(new Event(EVENT));
  } catch {
    // ignore in non-browser env
  }
}

export function togglePrivacyMode() {
  setPrivacyMode(!isPrivacyMode());
}

export function subscribePrivacyMode(cb: () => void) {
  window.addEventListener(EVENT, cb);
  return () => window.removeEventListener(EVENT, cb);
}

export const PRIVACY_MASK = "••••";
