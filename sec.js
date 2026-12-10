'use strict';
// Shared hardening helpers — zero dependencies.
//
//   node sec.js hash '<passphrase>'   -> prints a scrypt string to put in the *_PASSWORD env var
//   node sec.js key                   -> prints a random 256-bit key for the *_STORE_KEY env var
const crypto = require('crypto');
const fs = require('fs');

const sha = s => crypto.createHash('sha256').update(s).digest('hex');

// Constant-time compare of two strings of any length (both sides are hashed to a fixed size first).
function safeEq(a, b) {
  const x = crypto.createHash('sha256').update(String(a == null ? '' : a)).digest();
  const y = crypto.createHash('sha256').update(String(b == null ? '' : b)).digest();
  return crypto.timingSafeEqual(x, y);
}

// ---------- passwords ----------
// The configured value may be a plain password (legacy) or 'scrypt$<salt hex>$<hash hex>'.
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
function checkPassword(given, configured) {
  if (typeof given !== 'string' || !given || given.length > 256 || !configured) return false;
  if (configured.startsWith('scrypt$')) {
    const parts = configured.split('$');
    const want = Buffer.from(parts[2] || '', 'hex');
    const got = crypto.scryptSync(given, Buffer.from(parts[1] || '', 'hex'), 32);
    return want.length === got.length && crypto.timingSafeEqual(got, want);
  }
  return safeEq(given, configured);
}

// ---------- atomic write ----------
// Write to a temp file, then rename over the target, so a crash mid-write can't leave a truncated file.
// Keeps one rolling '.prev' copy (refreshed at most hourly) as a cheap undo.
function writeAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  try {
    const st = fs.statSync(file + '.prev').mtimeMs;
    if (Date.now() - st > 3600e3) fs.copyFileSync(file, file + '.prev');
  } catch (e) { try { fs.copyFileSync(file, file + '.prev'); } catch (e2) { } }
  fs.renameSync(tmp, file);
}

// ---------- encryption at rest (AES-256-GCM) ----------
const PREFIX = 'enc1:';
function parseKey(hex) {
  if (!hex) return null;
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('store key must be 64 hex chars (run: node sec.js key)');
  return Buffer.from(hex, 'hex');
}
function seal(plain, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function unseal(text, key) {
  if (!text.startsWith(PREFIX)) return text;               // legacy plaintext file — migrates on next save
  if (!key) throw new Error('store is encrypted but no store key is configured');
  const raw = Buffer.from(text.slice(PREFIX.length), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

// Binary variant (photos): 'ENC1' magic + iv + tag + ciphertext. Files without the magic are legacy plaintext.
const MAGIC = Buffer.from('ENC1');
function sealBuf(buf, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), ct]);
}
function unsealBuf(buf, key) {
  if (buf.length < 32 || !buf.subarray(0, 4).equals(MAGIC)) return buf;
  if (!key) throw new Error('file is encrypted but no store key is configured');
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(4, 16));
  d.setAuthTag(buf.subarray(16, 32));
  return Buffer.concat([d.update(buf.subarray(32)), d.final()]);
}

// ---------- client address ----------
// Behind a reverse proxy every request arrives from the proxy's address. Set TRUST_PROXY_HEADER to the header YOUR proxy sets with the real
// client address (e.g. x-forwarded-for) to throttle per client; leave it unset when the app is reached directly. The LAST value in the header
// is used (the one your own proxy appended); earlier values are client-supplied and can be forged.
const PROXY_HDR = String(process.env.TRUST_PROXY_HEADER || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
const clientIp = req => String((PROXY_HDR && String(req.headers[PROXY_HDR] || '').split(',').pop().trim()) || req.socket.remoteAddress || '?');

// Generic failure throttle: `max` failures inside `windowMs` lock that key for `windowMs`.
function createThrottle(max, windowMs) {
  const m = new Map();
  return {
    locked(k) { const f = m.get(k); if (!f) return 0; const now = Date.now(); if (f.until > now) return f.until - now; if (now - f.first > windowMs) m.delete(k); return 0; },
    fail(k) { const now = Date.now(); let f = m.get(k); if (!f || now - f.first > windowMs) f = { n: 0, first: now, until: 0 }; f.n++; if (f.n >= max) f.until = now + windowMs; m.set(k, f); if (m.size > 2000) for (const [kk, v] of m) if (now - v.first > windowMs) m.delete(kk); },
    clear(k) { m.delete(k); }
  };
}

// ---------- sessions + login throttle ----------
// Random per-login tokens; only their SHA-256 is stored, so a copy of sessions.json can't be replayed.
function createAuth(o) {
  // A shell that expands the $ signs turns a pasted hash into something like "scrypt"; refuse it rather than use it as the password.
  if (/^scrypt(\$|$)/.test(String(o.password)) && !/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/i.test(o.password)) {
    console.error('FATAL: the password looks like a damaged scrypt hash. Paste it again, in single quotes.'); process.exit(1);
  }
  const TTL = (o.ttlDays || 30) * 864e5;
  const MAX_SESSIONS = 20;
  let sessions = {};
  try { sessions = JSON.parse(fs.readFileSync(o.file, 'utf8')); } catch (e) { }
  const save = () => { try { writeAtomic(o.file, JSON.stringify(sessions)); } catch (e) { console.error('sessions save failed:', e.message); } };
  function prune() {
    const now = Date.now();
    for (const k of Object.keys(sessions)) if (now - sessions[k].last > TTL) delete sessions[k];
    const ks = Object.keys(sessions).sort((a, b) => sessions[a].last - sessions[b].last);
    while (ks.length > MAX_SESSIONS) delete sessions[ks.shift()];
  }
  prune();

  function cookieToken(req) {
    const m = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(o.cookie + '='));
    return m ? m.slice(o.cookie.length + 1) : '';
  }
  function authed(req) {
    const t = cookieToken(req); if (!t) return false;
    const s = sessions[sha(t)]; if (!s) return false;
    const now = Date.now();
    if (now - s.last > TTL) { delete sessions[sha(t)]; save(); return false; }
    if (now - s.last > 864e5) { s.last = now; save(); }     // rolling expiry, at most one write a day
    return true;
  }
  function cookieHeader(value, maxAgeSec) {
    return o.cookie + '=' + value + '; Path=' + (o.base || '/') + '; Max-Age=' + maxAgeSec +
      '; HttpOnly; SameSite=Lax' + (o.secure === false ? '' : '; Secure');
  }

  // per-client throttle: 5 failures in 15 min -> locked for 15 min
  const fails = new Map();
  function locked(ip) {
    const f = fails.get(ip); if (!f) return 0;
    const now = Date.now();
    if (f.until && f.until > now) return f.until - now;
    if (now - f.first > 900e3) fails.delete(ip);
    return 0;
  }
  function noteFail(ip) {
    const now = Date.now(); let f = fails.get(ip);
    if (!f || now - f.first > 900e3) f = { n: 0, first: now, until: 0 };
    f.n++; if (f.n >= 5) f.until = now + 900e3;
    fails.set(ip, f);
    if (fails.size > 500) for (const [k, v] of fails) if (now - v.first > 900e3) fails.delete(k);
  }

  // Returns { status, body, headers }. Caller writes the response.
  async function login(req, given) {
    const ip = clientIp(req);
    const wait = locked(ip);
    if (wait) return { status: 429, body: { error: 'too many attempts — try again in ' + Math.ceil(wait / 60000) + ' min' } };
    if (checkPassword(given, o.password)) {
      fails.delete(ip);
      const tok = crypto.randomBytes(32).toString('hex');
      sessions[sha(tok)] = { created: Date.now(), last: Date.now() };
      prune(); save();
      return { status: 200, body: { ok: true }, headers: { 'Set-Cookie': cookieHeader(tok, Math.floor(TTL / 1000)) } };
    }
    noteFail(ip);
    console.error('login failed from ' + ip);
    await new Promise(r => setTimeout(r, 600));              // slow guessing even before the lockout
    return { status: 401, body: { error: 'wrong password' } };
  }
  function logout(req) {
    const t = cookieToken(req); if (t) { delete sessions[sha(t)]; save(); }
    return { 'Set-Cookie': cookieHeader('', 0) };
  }
  function logoutAll() { sessions = {}; save(); return { 'Set-Cookie': cookieHeader('', 0) }; }
  return { authed, login, logout, logoutAll, count: () => Object.keys(sessions).length };
}

// ---------- response headers ----------
// CSP is limited to directives that cannot break existing pages (no script/style/img rules).
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'Strict-Transport-Security': 'max-age=31536000'
};

// ---------- request-body hygiene ----------
// JSON.parse for request bodies: drops keys that can turn a stored record into a landmine (a "toString" / "valueOf" that is not a
// function makes later string handling throw for good) or confuse object lookups ("__proto__", "constructor", "prototype").
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'toJSON']);
// A reviver (or an unbounded element count) lets one large request exhaust memory, so count first and strip with a plain loop.
const MAX_ELEMENTS = 2e6;   // a real 25 MB health export has about half of this
const parseBody = s => {
  let n = 0;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c === 44 || c === 91 || c === 123) n++; }   // , [ {
  if (n > MAX_ELEMENTS) throw new Error('request body has too many elements');
  const out = JSON.parse(s);
  const stack = [out];
  while (stack.length) {
    const o = stack.pop();
    if (!o || typeof o !== 'object') continue;
    if (Array.isArray(o)) { for (const x of o) if (x && typeof x === 'object') stack.push(x); continue; }
    for (const k of Object.keys(o)) { if (BAD_KEYS.has(k)) delete o[k]; else if (o[k] && typeof o[k] === 'object') stack.push(o[k]); }
  }
  return out;
};
// a string field: strings and finite numbers only, length-capped
const text = (v, max) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '').slice(0, max);
// a real calendar day as YYYY-MM-DD
const isDay = s => { if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false; const t = Date.parse(s + 'T00:00:00Z'); return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s; };
// a web-push subscription reduced to the fields the push library needs, or null
const pushSub = s => {
  if (!s || typeof s !== 'object' || typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || s.endpoint.length > 1000) return null;
  const k = s.keys && typeof s.keys === 'object' ? s.keys : {};
  return { endpoint: s.endpoint, expirationTime: null, keys: { p256dh: text(k.p256dh, 200), auth: text(k.auth, 200) } };
};

module.exports = {
  parseBody, text, isDay, pushSub, clientIp, createThrottle, safeEq, hashPassword, checkPassword, writeAtomic, parseKey, seal, unseal, sealBuf, unsealBuf, createAuth, SECURITY_HEADERS };

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'hash' && arg) console.log(hashPassword(arg));
  else if (cmd === 'key') console.log(crypto.randomBytes(32).toString('hex'));
  else console.log("usage: node sec.js hash '<passphrase>' | node sec.js key");
}
