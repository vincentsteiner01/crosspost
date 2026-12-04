// Who is signed in to Crosspost in this browser: the Google sign-in (server/users.js).
// The key opens this person's area on the server – their accounts, workflows and videos.
export interface Me { id: string; email: string | null; name: string | null; role: 'owner' | 'member'; google: boolean }
export interface Session { key: string; user: Me }

const KEY = 'crosspost:session';
/** Server keys from before the Google sign-in, one per local profile. */
const LEGACY_PREFIX = 'crosspost:server:';

export function session(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null') as Session | null;
    return s && /^[0-9a-f]{64}$/.test(s.key) && s.user?.id ? s : null;
  } catch {
    return null;
  }
}

export const sessionKey = () => session()?.key ?? null;
export const isOwner = () => session()?.user.role === 'owner';

export function setSession(s: Session | null) {
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s)); else localStorage.removeItem(KEY);
  } catch { /* private mode: the session lasts as long as the page */ }
}

/** The local profile of a person: named after their Crosspost id (stays when the Google e-mail changes). */
export const profileKey = (u: Me) => `${u.id}@crosspost.user`.toLowerCase();

type OutListener = (reason: string | undefined, byUser: boolean) => void;
const outListeners = new Set<OutListener>();
export const onSignedOut = (fn: OutListener) => { outListeners.add(fn); return () => outListeners.delete(fn); };
/** The session ended – signed out (byUser), expired or blocked: back to the sign-in. */
export function signedOut(reason?: string, byUser = false) {
  setSession(null);
  outListeners.forEach((l) => l(reason, byUser));
}

/** The key this browser had before Crosspost had a sign-in – the area it opens becomes the Google account's. */
export function legacyKey(preferEmail?: string): string | null {
  try {
    const own = preferEmail ? localStorage.getItem(LEGACY_PREFIX + preferEmail.toLowerCase()) : null;
    if (own) return own;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const v = k?.startsWith(LEGACY_PREFIX) ? localStorage.getItem(k) : null;
      if (v && /^[0-9a-f]{64}$/.test(v)) return v;
    }
  } catch { /* nothing stored */ }
  return null;
}

export function forgetLegacyKeys() {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k?.startsWith(LEGACY_PREFIX)) keys.push(k); }
    keys.forEach((k) => localStorage.removeItem(k));
  } catch { /* nothing stored */ }
}
