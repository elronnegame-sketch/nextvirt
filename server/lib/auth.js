'use strict';
const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const SESSION_TTL = 8 * 3600 * 1000;
const COOKIE = 'pv_session';
const USERNAME_RE = /^[a-z][a-z0-9_.-]{1,31}$/;

const sessions = new Map(); // token -> { user, expires }
const failures = new Map(); // ip -> { count, until }

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(String(password), salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

async function verifyPassword(password, stored) {
  const [kind, salt, hash] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const got = await scrypt(String(password), Buffer.from(salt, 'base64'), expected.length);
  return crypto.timingSafeEqual(got, expected);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    let v = part.slice(i + 1).trim();
    try {
      v = decodeURIComponent(v);
    } catch {
      /* valeur brute */
    }
    out[part.slice(0, i).trim()] = v;
  }
  return out;
}

function createSession(user) {
  const token = crypto.randomBytes(32).toString('base64url');
  sessions.set(token, { user, expires: Date.now() + SESSION_TTL });
  return token;
}

/** Renvoie { token, user } si la requête porte une session valide (expiration glissante). */
function session(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (s.expires < Date.now()) {
    sessions.delete(token);
    return null;
  }
  s.expires = Date.now() + SESSION_TTL;
  return { token, user: s.user };
}

function destroySession(token) {
  sessions.delete(token);
}

function destroyUserSessions(user) {
  for (const [t, s] of sessions) if (s.user === user) sessions.delete(t);
}

function cookieHeader(token, secure) {
  const base = `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`;
  const flags = secure ? '; Secure' : '';
  return token ? `${base}${flags}; Max-Age=${SESSION_TTL / 1000}` : `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/${flags}; Max-Age=0`;
}

/** Anti-bruteforce : 8 échecs par IP => blocage 10 minutes. */
function isBlocked(ip) {
  const f = failures.get(ip);
  return !!(f && f.until > Date.now());
}

const FAIL_WINDOW = 15 * 60 * 1000;

function noteFailure(ip) {
  const now = Date.now();
  let f = failures.get(ip);
  if (!f || (f.until < now && now - f.first > FAIL_WINDOW)) f = { count: 0, until: 0, first: now };
  f.count += 1;
  if (f.count >= 8) {
    f.until = now + 10 * 60 * 1000;
    f.count = 0;
  }
  failures.set(ip, f);
}

function clearFailures(ip) {
  failures.delete(ip);
}

setInterval(() => {
  const now = Date.now();
  for (const [t, s] of sessions) if (s.expires < now) sessions.delete(t);
  for (const [ip, f] of failures) if (f.until < now && now - f.first > FAIL_WINDOW) failures.delete(ip);
}, 60 * 1000).unref();

module.exports = {
  USERNAME_RE,
  hashPassword,
  verifyPassword,
  createSession,
  session,
  destroySession,
  destroyUserSessions,
  cookieHeader,
  isBlocked,
  noteFailure,
  clearFailures,
};
