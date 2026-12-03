/** Global privacy mode: when enabled, formatted money values are masked. */
const KEY = "wallet_privacy_mode";
const DEFAULT_ON_KEY = "wallet_privacy_default_on";
const EVENT = "wallet-privacy-toggle";

let cached: boolean | null = null;
let cachedDefaultOn: boolean | null = null;

export function isPrivacyDefaultOn(): boolean {
  if (cachedDefaultOn !== null) return cachedDefaultOn;
  try {
    cachedDefaultOn =
      typeof window !== "undefined" && localStorage.getItem(DEFAULT_ON_KEY) === "1";
  } catch {
    cachedDefaultOn = false;
  }
  return cachedDefaultOn;
}

export function setPrivacyDefaultOn(on: boolean) {
  cachedDefaultOn = on;
  try {
    localStorage.setItem(DEFAULT_ON_KEY, on ? "1" : "0");
    if (on) {
      cached = true;
      localStorage.setItem(KEY, "1");
    }
    window.dispatchEvent(new Event(EVENT));
  } catch {
    // ignore in non-browser env
  }
}

export function isPrivacyMode(): boolean {
  if (cached !== null) return cached;
  try {
    if (typeof window === "undefined") {
      cached = false;
    } else if (isPrivacyDefaultOn()) {
      cached = true;
    } else {
      cached = localStorage.getItem(KEY) === "1";
    }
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

/** Resets in-memory cache (used by unit tests simulating a fresh app launch). */
export function resetPrivacyCacheForTests() {
  cached = null;
  cachedDefaultOn = null;
}

export const PRIVACY_MASK = "••••";
