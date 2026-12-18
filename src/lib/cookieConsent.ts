export const COOKIE_CONSENT_KEY = 'globoox_cookie_consent';
export const COOKIE_CONSENT_TTL_MS = 24 * 60 * 60 * 1000;

export type CookieConsentChoice = 'accepted' | 'necessary';

type StoredCookieConsent = {
  choice: CookieConsentChoice;
  decidedAt: number;
};

export function readCookieConsent(): CookieConsentChoice | null {
  const fromCookie = readConsentCookie()
  try {
    const rawConsent = localStorage.getItem(COOKIE_CONSENT_KEY);
    if (!rawConsent) return fromCookie;

    const storedConsent = JSON.parse(rawConsent) as Partial<StoredCookieConsent>;
    const choice = storedConsent.choice;
    const isKnownChoice = choice === 'accepted' || choice === 'necessary';
    const age = Date.now() - Number(storedConsent.decidedAt);

    if (!isKnownChoice || !Number.isFinite(age) || age < 0 || age >= COOKIE_CONSENT_TTL_MS) {
      return fromCookie;
    }

    return choice;
  } catch {
    return fromCookie;
  }
}

function readConsentCookie(): CookieConsentChoice | null {
  if (typeof document === 'undefined') return null;
  const pair = document.cookie.split(';').map(value => value.trim()).find(value => value.startsWith(`${COOKIE_CONSENT_KEY}=`));
  const value = pair?.slice(COOKIE_CONSENT_KEY.length + 1);
  return value === 'accepted' || value === 'necessary' ? value : null;
}

export function saveCookieConsent(choice: CookieConsentChoice) {
  const consent: StoredCookieConsent = {
    choice,
    decidedAt: Date.now(),
  };

  // The first-party cookie lets the API proxy carry an explicit refusal to the
  // backend, and still works when localStorage is unavailable.
  if (typeof document !== 'undefined') {
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${COOKIE_CONSENT_KEY}=${choice}; Path=/; Max-Age=${COOKIE_CONSENT_TTL_MS / 1000}; SameSite=Lax${secure}`;
  }
  try {
    localStorage.setItem(COOKIE_CONSENT_KEY, JSON.stringify(consent));
  } catch {
    // Cookie storage is the server-readable source of the explicit choice.
  }
}

export function hasFreshAnalyticsConsent() {
  return readCookieConsent() === 'accepted';
}

/** Product analytics is on by default; only an explicit "necessary only" choice opts out. */
export function hasExplicitAnalyticsOptOut() {
  return readCookieConsent() === 'necessary';
}
