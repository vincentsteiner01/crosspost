// Small helpers the server modules share.

/** code: a word the site can act on, e.g. "blocked" (the person was blocked). */
export class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

export const DAY = 86_400_000;
export const now = () => Date.now();
export const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 20);
export const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
