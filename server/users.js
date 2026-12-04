// Who may use Crosspost. Everyone signs in with Google and has an area of their own:
// connected accounts, workflows, videos, statistics. New people need an invitation
// from the owner. Connected social accounts never decide who someone is – two people
// may connect the same Instagram account and still keep everything apart.
//
// API:
//   POST   /api/login        { code, code_verifier, redirect_uri, invite? } → { key, user, same }
//                            Google sign-in with the code from the site's callback page.
//                            "Authorization": this browser's session from before the Google
//                            sign-in (label "legacy") – that area becomes this Google account's (once).
//                            same: that session belonged to the person who just signed in.
//   GET    /api/me           the signed-in person
//   POST   /api/logout       end this session
//   DELETE /api/me           delete this person and everything Crosspost keeps for them
//   Owner only:
//   GET    /api/invites      POST /api/invites { note } → { invite, url }      DELETE /api/invites/:id
//   GET    /api/users        POST /api/users/:id/block      POST /api/users/:id/unblock
//   POST   /api/session, POST /api/link   gone – only Google signs anyone in
// The iPhone Shortcut's key (label "shortcut") may only send videos to the inbox.

import { DAY, HttpError, hex, newId, now, sha256 } from './util.js';

const INVITE_DAYS = 14;
const MAX_OPEN_INVITES = 20;
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const form = (values) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(values) });

/** The claims of a JSON Web Token (its middle part). */
function jwtClaims(token) {
  const part = String(token || '').split('.')[1];
  if (!part) throw new HttpError(401, 'Google hat keine Anmeldedaten geliefert.');
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
  const bytes = Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

export function usersEngine({ call, db }) {
  const bearer = (request) => /^Bearer\s+([0-9a-f]{64})$/.exec(request.headers.get('Authorization') || '')?.[1] || null;

  /** The session behind the request, with its person – or null. */
  async function sessionOf(request, env) {
    const key = bearer(request);
    if (!key) return null;
    return db(env).prepare(`SELECT s.label, u.id, u.role, u.google_sub, u.disabled_at
      FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.key_hash = ?`).bind(await sha256(key)).first();
  }

  /** shortcut: the iPhone Shortcut's key is enough (only for sending videos to the inbox). */
  async function requireSession(request, env, { shortcut = false } = {}) {
    if (!bearer(request)) throw new HttpError(401, 'Du bist nicht bei Crosspost angemeldet.');
    const s = await sessionOf(request, env);
    if (!s) throw new HttpError(401, 'Deine Anmeldung ist abgelaufen – melde dich neu an.');
    if (s.disabled_at) throw new HttpError(403, 'Dein Zugang zu Crosspost ist gesperrt.', 'blocked');
    if (s.label === 'shortcut' && !shortcut) throw new HttpError(403, 'Dieser Schlüssel ist nur für den iPhone-Kurzbefehl.');
    return s;
  }
  const requireUser = async (request, env, opts) => (await requireSession(request, env, opts)).id;

  async function newSession(env, userId, label) {
    const key = hex(crypto.getRandomValues(new Uint8Array(32)));
    await db(env).prepare('INSERT INTO sessions (key_hash, user_id, created_at, label) VALUES (?, ?, ?, ?)').bind(await sha256(key), userId, now(), label).run();
    return key;
  }

  async function profile(env, userId) {
    const u = await db(env).prepare('SELECT id, email, name, role, google_sub IS NOT NULL AS google FROM users WHERE id = ?').bind(userId).first();
    if (!u) throw new HttpError(401, 'Dieses Crosspost-Konto gibt es nicht mehr.');
    return { id: u.id, email: u.email || null, name: u.name || null, role: u.role, google: !!u.google };
  }

  // ---------- signing in ----------
  /** Swap Google's code for the person's Google account (id, verified e-mail, name). */
  async function googleAccount(body, env) {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) throw new Error('Server-Einstellung GOOGLE_CLIENT_ID oder GOOGLE_CLIENT_SECRET fehlt');
    const code = typeof body?.code === 'string' ? body.code : '';
    const redirect = typeof body?.redirect_uri === 'string' ? body.redirect_uri : '';
    if (!code || !redirect) throw new HttpError(400, 'Die Anmeldung ist unvollständig – versuch es noch einmal.');
    const values = { client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, code, grant_type: 'authorization_code', redirect_uri: redirect };
    if (typeof body.code_verifier === 'string' && body.code_verifier) values.code_verifier = body.code_verifier;
    const t = await call('https://oauth2.googleapis.com/token', form(values));
    // The ID token comes straight from Google over TLS: its claims are checked, not its
    // signature (OpenID Connect Core 1.0, 3.1.3.7).
    const c = jwtClaims(t.id_token);
    const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (!GOOGLE_ISSUERS.includes(c.iss) || !aud.includes(env.GOOGLE_CLIENT_ID) || !(Number(c.exp) * 1000 > now()) || !c.sub) {
      throw new HttpError(401, 'Google hat die Anmeldung nicht bestätigt – versuch es noch einmal.');
    }
    if (!c.email || !(c.email_verified === true || c.email_verified === 'true')) throw new HttpError(403, 'Dieses Google-Konto hat keine bestätigte E-Mail-Adresse.');
    const email = String(c.email).toLowerCase().slice(0, 200);
    return { sub: String(c.sub), email, name: String(c.name || c.given_name || email.split('@')[0]).slice(0, 80) };
  }

  /** Someone new: with an invitation – or, in a Crosspost that has no owner yet, as its owner. */
  async function join(D, g, invite) {
    const t = now();
    const id = newId();
    if (typeof invite === 'string' && /^[0-9a-f]{48}$/.test(invite)) {
      const hash = await sha256(invite);
      // Using up the invitation and creating the person happen together, or not at all.
      await D.batch([
        D.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?').bind(id, t, hash, t),
        D.prepare(`INSERT INTO users (id, created_at, google_sub, email, name, role, invited_by, last_login)
          SELECT ?, ?, ?, ?, ?, 'member', created_by, ? FROM invites WHERE code_hash = ? AND used_by = ?`).bind(id, t, g.sub, g.email, g.name, t, hash, id),
      ]);
      const u = await D.prepare('SELECT id, disabled_at FROM users WHERE id = ?').bind(id).first();
      if (u) return u;
      throw new HttpError(403, 'Diese Einladung ist abgelaufen oder wurde schon benutzt. Bitte um einen neuen Einladungslink.');
    }
    const r = await D.prepare(`INSERT INTO users (id, created_at, google_sub, email, name, role, last_login)
      SELECT ?, ?, ?, ?, ?, 'owner', ? WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'owner')`).bind(id, t, g.sub, g.email, g.name, t).run();
    if (r.meta?.changes) return { id, disabled_at: null };
    throw new HttpError(403, 'Crosspost ist nur mit Einladung nutzbar. Bitte die Person, die dir Crosspost gezeigt hat, um einen Einladungslink.');
  }

  async function login(request, body, env) {
    const D = db(env);
    const g = await googleAccount(body, env);
    const byGoogle = () => D.prepare('SELECT id, disabled_at FROM users WHERE google_sub = ?').bind(g.sub).first();
    let user = await byGoogle();
    const before = await sessionOf(request, env);
    // Only a browser session from before the Google sign-in existed (migration 0005).
    if (!user && before && before.label === 'legacy' && !before.google_sub && !before.disabled_at) {
      // The area this browser used before Crosspost had a sign-in becomes this Google account's – once.
      try {
        const r = await D.prepare('UPDATE users SET google_sub = ? WHERE id = ? AND google_sub IS NULL').bind(g.sub, before.id).run();
        if (r.meta?.changes) user = { id: before.id, disabled_at: null };
      } catch {
        user = await byGoogle(); // the same Google account was taken over elsewhere at this moment
      }
    }
    user ??= await join(D, g, body?.invite);
    if (user.disabled_at) throw new HttpError(403, 'Dein Zugang zu Crosspost ist gesperrt.', 'blocked');
    const same = !!before && before.id === user.id;
    const stmts = [D.prepare('UPDATE users SET email = ?, name = ?, last_login = ? WHERE id = ?').bind(g.email, g.name, now(), user.id)];
    // The browser forgets its old key now (it has the new session): so does the server.
    if (same && before.label === 'legacy') stmts.push(D.prepare('DELETE FROM sessions WHERE key_hash = ?').bind(await sha256(bearer(request))));
    await D.batch(stmts);
    return { key: await newSession(env, user.id, 'web'), user: await profile(env, user.id), same };
  }

  async function shortcutKey(userId, env) {
    // One Shortcut key at a time: a new one ends the old one.
    await db(env).prepare("DELETE FROM sessions WHERE user_id = ? AND label = 'shortcut'").bind(userId).run();
    return { key: await newSession(env, userId, 'shortcut') };
  }

  async function logout(request, env) {
    const key = bearer(request);
    if (key) await db(env).prepare('DELETE FROM sessions WHERE key_hash = ?').bind(await sha256(key)).run();
    return { ok: true };
  }

  /** Everything Crosspost keeps for this person goes: sign-ins, workflows, posts, numbers, videos. */
  async function deleteMe(s, env) {
    if (s.role === 'owner') throw new HttpError(400, 'Als Besitzer von Crosspost kannst du dein Konto nicht löschen.');
    const D = db(env);
    const id = s.id;
    const files = new Set((await D.prepare('SELECT r2_key FROM items WHERE user_id = ? AND r2_key IS NOT NULL UNION SELECT r2_key FROM inbox WHERE user_id = ?').bind(id, id).all()).results.map((r) => r.r2_key));
    if (env.MEDIA) {
      // A few pages per folder (Workers allow 50 requests per call); R2's lifecycle rules take whatever is left.
      for (const p of ['sched', 'tmp', 'inbox']) {
        let cursor;
        for (let page = 0; page < 5; page++) {
          const l = await env.MEDIA.list({ prefix: `${p}/${id}/`, limit: 1000, cursor }).catch(() => null);
          for (const o of l?.objects || []) files.add(o.key);
          if (!l?.truncated) break;
          cursor = l.cursor;
        }
      }
    }
    const tables = ['stat_history', 'stats', 'jobs', 'items', 'inbox', 'workflows', 'accounts', 'identities', 'link_codes', 'sessions'];
    await D.batch([
      ...tables.map((t) => D.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(id)),
      D.prepare('DELETE FROM invites WHERE created_by = ? AND used_at IS NULL').bind(id),
      D.prepare('DELETE FROM users WHERE id = ?').bind(id),
    ]);
    // R2 deletes up to 1000 keys at a time.
    const all = [...files];
    for (let i = 0; env.MEDIA && i < all.length; i += 1000) await env.MEDIA.delete(all.slice(i, i + 1000)).catch(() => {});
    return { deleted: true };
  }

  // ---------- the owner: invitations and people ----------
  async function createInvite(s, body, env) {
    if (!env.SITE_URL) throw new Error('Server-Einstellung SITE_URL fehlt');
    const D = db(env);
    const t = now();
    const open = await D.prepare('SELECT COUNT(*) AS n FROM invites WHERE used_at IS NULL AND expires_at > ?').bind(t).first();
    if ((open?.n || 0) >= MAX_OPEN_INVITES) throw new HttpError(400, `Es gibt schon ${MAX_OPEN_INVITES} offene Einladungen. Zieh erst welche zurück.`);
    const code = hex(crypto.getRandomValues(new Uint8Array(24)));
    const invite = { id: newId(), note: String(body?.note || '').trim().slice(0, 80) || null, created_at: t, expires_at: t + INVITE_DAYS * DAY, used_at: null };
    await D.prepare('INSERT INTO invites (id, code_hash, created_by, note, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(invite.id, await sha256(code), s.id, invite.note, t, invite.expires_at).run();
    return { invite, url: `${env.SITE_URL.replace(/\/?$/, '/')}#/join?invite=${code}` };
  }

  async function listInvites(env) {
    const rows = (await db(env).prepare(`SELECT i.id, i.note, i.created_at, i.expires_at, i.used_at, u.name AS used_by_name, u.email AS used_by_email
      FROM invites i LEFT JOIN users u ON u.id = i.used_by ORDER BY i.created_at DESC LIMIT 100`).all()).results;
    return { invites: rows };
  }

  async function revokeInvite(id, env) {
    const r = await db(env).prepare('DELETE FROM invites WHERE id = ? AND used_at IS NULL').bind(id).run();
    if (!r.meta?.changes) throw new HttpError(404, 'Diese Einladung gibt es nicht mehr, oder sie wurde schon benutzt.');
    return { deleted: true };
  }

  /** Who uses Crosspost – names and counts only, never their accounts or videos. */
  async function listUsers(env) {
    const rows = (await db(env).prepare(`SELECT u.id, u.name, u.email, u.role, u.created_at, u.last_login, u.disabled_at, u.google_sub IS NOT NULL AS google,
        (SELECT COUNT(*) FROM accounts a WHERE a.user_id = u.id) AS accounts, (SELECT COUNT(*) FROM items i WHERE i.user_id = u.id) AS posts
      FROM users u ORDER BY u.role = 'owner' DESC, u.created_at`).all()).results;
    return { users: rows.map((u) => ({ ...u, google: !!u.google })) };
  }

  async function setBlocked(id, blocked, env) {
    const D = db(env);
    const u = await D.prepare('SELECT role FROM users WHERE id = ?').bind(id).first();
    if (!u) throw new HttpError(404, 'Diese Person gibt es nicht.');
    if (u.role === 'owner') throw new HttpError(400, 'Den Besitzer von Crosspost kann man nicht sperren.');
    if (!blocked) {
      await D.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').bind(id).run();
      return { blocked: false };
    }
    // Blocked: signed out everywhere (the iPhone Shortcut too); workflows and posts pause.
    await D.batch([
      D.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(now(), id),
      D.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id),
      D.prepare('DELETE FROM link_codes WHERE user_id = ?').bind(id),
    ]);
    return { blocked: true };
  }

  /** Routes of this file; undefined for any other path. */
  async function handle(request, env, url) {
    const p = url.pathname;
    const m = request.method;
    if (m === 'POST' && p === '/api/login') return login(request, await request.json(), env);
    if (m === 'POST' && p === '/api/logout') return logout(request, env);
    if (p === '/api/session' || p === '/api/link') throw new HttpError(410, 'Crosspost hat jetzt eine eigene Anmeldung – lade die Seite neu und melde dich mit Google an.');
    if (!/^\/api\/(me|invites|users)(\/|$)/.test(p)) return undefined;
    const s = await requireSession(request, env);
    if (p === '/api/me' && m === 'GET') return profile(env, s.id);
    if (p === '/api/me' && m === 'DELETE') return deleteMe(s, env);
    // Owner rights only once the owner is bound to their Google account.
    if (s.role !== 'owner' || !s.google_sub) throw new HttpError(403, 'Das darf nur der Besitzer von Crosspost.');
    if (p === '/api/invites' && m === 'GET') return listInvites(env);
    if (p === '/api/invites' && m === 'POST') return createInvite(s, await request.json().catch(() => ({})), env);
    if (p === '/api/users' && m === 'GET') return listUsers(env);
    let r = /^\/api\/invites\/([\w-]{1,64})$/.exec(p);
    if (r && m === 'DELETE') return revokeInvite(r[1], env);
    r = /^\/api\/users\/([\w-]{1,64})\/(block|unblock)$/.exec(p);
    if (r && m === 'POST') return setBlocked(r[1], r[2] === 'block', env);
    throw new HttpError(404, 'Nicht gefunden');
  }

  return { handle, requireUser, shortcutKey };
}
