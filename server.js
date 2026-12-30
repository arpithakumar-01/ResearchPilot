import http from 'node:http';
import { isIP } from 'node:net';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './store.js';
import { createServices } from './services.js';
import { digest as hash, token, validEmail, validPassword, passwordHash, matches, verifyTotp } from './security.js';

const root = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
const origin = new URL(process.env.PUBLIC_ORIGIN || `http://localhost:${port}`).origin;
const secure = origin.startsWith('https://');
if (process.env.NODE_ENV === 'production' && !secure) throw new Error('Production requires an HTTPS PUBLIC_ORIGIN.');
if (process.env.NODE_ENV === 'production' && (!process.env.RESEND_API_KEY || !process.env.MAIL_FROM)) {
  throw new Error('Production requires password recovery email configuration.');
}
const dataDir = process.env.DATA_DIR || join(root, 'data');
const db = await createStore(dataDir);
const services = await createServices();
const now = () => Date.now();
const sessionLife = 7 * 24 * 60 * 60 * 1000;
const cookieName = secure ? '__Host-rp_session' : 'rp_session';
const sessionCookie = (value, maxAge) => cookieName + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAge + (secure ? '; Secure' : '');
function sessionValue(req) {
  const cookie = (req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith(cookieName + '='));
  const value = cookie?.slice(cookieName.length + 1);
  return value && /^[a-f0-9]{64}$/.test(value) ? value : null;
}
async function sessionUser(req) {
  const value = sessionValue(req);
  if (!value) return null;
  const user = await db.one('SELECT users.id, users.email, users.password, users.role, users.memory_enabled, users.email_verified, sessions.mfa AS session_mfa, sessions.password_stamp FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token = ? AND sessions.expires > ?', [hash(value), now()]);
  if (!user || !user.email_verified || user.password_stamp !== hash(user.password) || (user.role === 'admin' && !user.session_mfa)) return null;
  return user;
}
async function startSession(res, userId, mfa, expectedPassword, expectedRole) {
  const value = token();
  const life = mfa ? 12 * 60 * 60 * 1000 : sessionLife;
  const result = await db.run('INSERT INTO sessions (token, user_id, expires, mfa, password_stamp) SELECT ?, id, ?, ?, ? FROM users WHERE id = ? AND password = ? AND role = ? AND email_verified = 1', [hash(value), now() + life, Number(mfa), hash(expectedPassword), userId, expectedPassword, expectedRole]);
  if (!result.changes) throw Object.assign(new Error('Account changed. Please sign in again.'), { status: 401 });
  res.setHeader('Set-Cookie', sessionCookie(value, life / 1000));
}
function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
function fail(res, status, message) { send(res, status, { error: message }); }
async function body(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw Object.assign(new Error('Request is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch { throw Object.assign(new Error('Invalid request.'), { status: 400 }); }
}
const publicUser = (user, mfa = false) => ({ email: user.email, memoryEnabled: Boolean(user.memory_enabled), isAdmin: user.role === 'admin' && Boolean(mfa) });
const trustedProxies = new Set((process.env.TRUSTED_PROXY_IPS || '').split(',').map(x => x.trim()).filter(Boolean));
function clientAddress(req) {
  const remote = req.socket.remoteAddress || 'unknown';
  const forwarded = req.headers['x-forwarded-for'];
  return trustedProxies.has(remote) && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : remote;
}
async function checkRate(key, limit, seconds) {
  if (!(await services.rate(key, limit, seconds))) throw Object.assign(new Error('Too many requests. Try again later.'), { status: 429 });
}
async function cleanup() {
  try {
    await db.run('DELETE FROM sessions WHERE expires <= ?', [now()]);
    await db.run('DELETE FROM resets WHERE expires <= ?', [now()]);
    await db.run('DELETE FROM verifications WHERE expires <= ?', [now()]);
  } catch { console.error('Expired session cleanup failed.'); }
}
setInterval(cleanup, 15 * 60 * 1000).unref();
async function deliverLink(email, value, kind) {
  const link = origin + '/#' + kind + '=' + value;
  const verify = kind === 'verify';
  if (process.env.RESEND_API_KEY && process.env.MAIL_FROM) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(6000),
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.MAIL_FROM, to: email, subject: verify ? 'Verify your ResearchPilot email' : 'Reset your ResearchPilot password', text: (verify ? 'Verify your email within 24 hours:' : 'Reset your password within 30 minutes:') + '\n' + link + '\nIf you did not request this, ignore this email.' })
    });
    if (!response.ok) throw new Error('Password recovery email could not be delivered.');
  } else if (process.env.NODE_ENV !== 'production') {
    console.log('Development ' + kind + ' link for ' + email + ': ' + link);
  } else {
    throw new Error('Password recovery email is not configured.');
  }
}
async function sendVerification(email, userId) {
  const value = token();
  await db.run('DELETE FROM verifications WHERE user_id = ?', [userId]);
  await db.run('INSERT INTO verifications (token, user_id, expires) VALUES (?, ?, ?)', [hash(value), userId, now() + 24 * 60 * 60 * 1000]);
  try { await deliverLink(email, value, 'verify'); } catch { console.error('Verification email delivery failed.'); }
}
function cleanEntry(entry) {
  const work = entry?.work;
  const id = entry?.id;
  if (typeof id !== 'string' || !/^https:\/\/openalex\.org\/W\d+$/.test(id) || !work || work.id !== id) return null;
  const text = (value, length) => typeof value === 'string' ? value.slice(0, length) : '';
  const link = value => {
    try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) ? url.href.slice(0, 2048) : ''; } catch { return ''; }
  };
  const authors = Array.isArray(work.authorships) ? work.authorships.slice(0, 20).map(a => ({ author: { display_name: text(a?.author?.display_name, 200) } })) : [];
  return { id, work: {
    id, title: text(work.title, 1000), doi: link(work.doi), publication_year: Number(work.publication_year) || null,
    authorships: authors, abstract_text: text(work.abstract_text, 5000),
    primary_location: { landing_page_url: link(work.primary_location?.landing_page_url), source: { display_name: text(work.primary_location?.source?.display_name, 300) } },
    open_access: { is_oa: Boolean(work.open_access?.is_oa) }
  } };
}
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/account.js', ['account.js', 'text/javascript; charset=utf-8']]
]);
const assets = new Map([...staticFiles].map(([path, [file, type]]) => {
  const content = readFileSync(join(root, file));
  return [path, { type, content, gzip: gzipSync(content), etag: '"' + hash(content) + '"' }];
}));
let activeApi = 0;
const maxApi = Number(process.env.MAX_INFLIGHT_API || 512);
const server = http.createServer(async (req, res) => {
  let apiCounted = false;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  try {
    if (req.headers.host !== new URL(origin).host || !req.url?.startsWith('/') || req.url.startsWith('//')) return fail(res, 403, 'Invalid host.');
    const url = new URL(req.url, origin);
    const path = url.pathname;
    if (!path.startsWith('/api/')) {
      if (path === '/health/live' && req.method === 'GET') return send(res, 200, { ok: true });
      if (path === '/health/ready' && req.method === 'GET') {
        await db.one('SELECT 1');
        await services.ready();
        return send(res, 200, { ok: true });
      }
      const file = assets.get(path);
      if (!['GET', 'HEAD'].includes(req.method) || !file) return fail(res, 404, 'Not found.');
      res.setHeader('ETag', file.etag);
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Cache-Control', path === '/' || path === '/index.html' ? 'no-cache' : 'public, max-age=300, must-revalidate');
      if (req.headers['if-none-match'] === file.etag) { res.writeHead(304); return res.end(); }
      const compressed = /(?:^|,)\s*gzip(?:\s*;\s*q=(?!0(?:\.0*)?(?:,|$))[^,]*)?(?:,|$)/i.test(req.headers['accept-encoding'] || '');
      if (compressed) res.setHeader('Content-Encoding', 'gzip');
      res.writeHead(200, { 'Content-Type': file.type });
      return res.end(req.method === 'HEAD' ? undefined : compressed ? file.gzip : file.content);
    }
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(req.method)) return fail(res, 405, 'Method not allowed.');
    if (Number(req.headers['content-length'] || 0) > 65536) return fail(res, 413, 'Request is too large.');
    if (activeApi >= maxApi) {
      res.setHeader('Retry-After', '2');
      return fail(res, 503, 'Service is temporarily busy. Please try again.');
    }
    activeApi++;
    apiCounted = true;
    if (req.method !== 'GET' && (req.headers.origin !== origin || req.headers['content-type']?.split(';')[0] !== 'application/json')) {
      return fail(res, 403, 'Invalid request origin.');
    }
    const address = clientAddress(req);
    await checkRate('api:' + address, Number(process.env.API_PER_MINUTE || 300), 60);
    if (path.startsWith('/api/auth/') && req.method === 'POST') await checkRate('auth:' + address, 30, 900);
    if (path === '/api/papers/search' && req.method === 'POST') {
      await checkRate('search:' + address, 60, 60);
      return send(res, 200, await services.search(await body(req)));
    }
    const user = await sessionUser(req);
    if (path === '/api/auth/me' && req.method === 'GET') return send(res, 200, { user: user ? publicUser(user, user.session_mfa) : null });
    if (path === '/api/auth/register' && req.method === 'POST') {
      const input = await body(req);
      const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
      if (!validEmail(email)) return fail(res, 400, 'Enter a valid email.');
      await checkRate('register:' + hash(email), 5, 900);
      const existing = await db.one('SELECT id, email_verified FROM users WHERE email = ?', [email]);
      if (existing) {
        if (!existing.email_verified) await sendVerification(email, existing.id);
        return send(res, 200, { verificationRequired: true });
      }
      const password = await passwordHash(token());
      try {
        const result = await db.one('INSERT INTO users (email, password, created_at) VALUES (?, ?, ?) RETURNING id', [email, password, now()]);
        await sendVerification(email, result.id);
        return send(res, 201, { verificationRequired: true });
      } catch (error) {
        if (error.code === '23505' || String(error.message).includes('UNIQUE')) return send(res, 200, { verificationRequired: true });
        throw error;
      }
    }
    if (path === '/api/auth/resend-verification' && req.method === 'POST') {
      const input = await body(req);
      const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
      if (validEmail(email)) {
        await checkRate('verify:' + hash(email), 5, 900);
        const account = await db.one('SELECT id, email_verified FROM users WHERE email = ?', [email]);
        if (account && !account.email_verified) await sendVerification(email, account.id);
      }
      return send(res, 200, { ok: true });
    }
    if (path === '/api/auth/verify' && req.method === 'POST') {
      const input = await body(req);
      if (!validPassword(input.password) || typeof input.token !== 'string' || !/^[a-f0-9]{64}$/.test(input.token)) return fail(res, 400, 'Enter a valid password and verification link.');
      const item = await db.one('SELECT user_id FROM verifications WHERE token = ? AND expires > ?', [hash(input.token), now()]);
      if (!item) return fail(res, 400, 'This verification link has expired or was already used.');
      const password = await passwordHash(input.password);
      const consumed = await db.run('DELETE FROM verifications WHERE token = ? AND expires > ?', [hash(input.token), now()]);
      if (!consumed.changes) return fail(res, 400, 'This verification link was already used.');
      const verified = await db.run('UPDATE users SET email_verified = 1, password = ? WHERE id = ? AND email_verified = 0', [password, item.user_id]);
      if (!verified.changes) return fail(res, 400, 'This account is already verified.');
      await db.run('DELETE FROM sessions WHERE user_id = ?', [item.user_id]);
      await db.run('DELETE FROM verifications WHERE user_id = ?', [item.user_id]);
      return send(res, 200, { ok: true });
    }
    if (path === '/api/auth/login' && req.method === 'POST') {
      const input = await body(req);
      const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
      if (!validEmail(email) || typeof input.password !== 'string' || input.password.length > 128) return fail(res, 401, 'Email or password is incorrect.');
      await checkRate('login:' + hash(email), 10, 900);
      const account = await db.one('SELECT * FROM users WHERE email = ?', [email]);
      const stored = account?.password || `${'0'.repeat(32)}:${'0'.repeat(128)}`;
      const correct = await matches(input.password, stored);
      if (!account || !correct) return fail(res, 401, 'Email or password is incorrect.');
      if (!account.email_verified) return send(res, 403, { error: 'Verify your email before signing in.', code: 'email_unverified' });
      let mfa = false;
      if (account.role === 'admin') {
        if (!input.code) return send(res, 401, { error: 'Enter your authenticator code.', code: 'mfa_required' });
        const counter = verifyTotp(account.mfa_secret, input.code, account.mfa_counter);
        if (counter === null) return fail(res, 401, 'Authenticator code is invalid or already used.');
        const accepted = await db.run("UPDATE users SET mfa_counter = ? WHERE id = ? AND role = 'admin' AND mfa_counter < ?", [counter, account.id, counter]);
        if (!accepted.changes) return fail(res, 401, 'Authenticator code was already used.');
        mfa = true;
      }
      await startSession(res, account.id, mfa, account.password, account.role);
      return send(res, 200, { user: publicUser(account, mfa) });
    }
    if (path === '/api/auth/logout' && req.method === 'POST') {
      const value = sessionValue(req);
      if (value) await db.run('DELETE FROM sessions WHERE token = ?', [hash(value)]);
      res.setHeader('Set-Cookie', sessionCookie('', 0));
      return send(res, 200, { ok: true });
    }
    if (path === '/api/auth/forgot' && req.method === 'POST') {
      const input = await body(req);
      const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
      if (validEmail(email)) await checkRate('forgot:' + hash(email), 5, 900);
      const account = validEmail(email) && await db.one('SELECT id FROM users WHERE email = ? AND email_verified = 1', [email]);
      if (account) {
        const value = token();
        await db.run('DELETE FROM resets WHERE user_id = ?', [account.id]);
        await db.run('INSERT INTO resets (token, user_id, expires) VALUES (?, ?, ?)', [hash(value), account.id, now() + 30 * 60 * 1000]);
        try { await deliverLink(email, value, 'reset'); } catch { console.error('Password recovery email delivery failed.'); }
      }
      return send(res, 200, { ok: true });
    }
    if (path === '/api/auth/reset' && req.method === 'POST') {
      const input = await body(req);
      if (!validPassword(input.password) || typeof input.token !== 'string' || !/^[a-f0-9]{64}$/.test(input.token)) return fail(res, 400, 'Invalid reset link or password.');
      const reset = await db.one('SELECT resets.user_id, users.password FROM resets JOIN users ON users.id = resets.user_id WHERE resets.token = ? AND resets.expires > ? AND users.email_verified = 1', [hash(input.token), now()]);
      if (!reset) return fail(res, 400, 'This reset link has expired or was already used.');
      const password = await passwordHash(input.password);
      const consumed = await db.run('DELETE FROM resets WHERE token = ? AND expires > ?', [hash(input.token), now()]);
      if (!consumed.changes) return fail(res, 400, 'This reset link was already used.');
      const changed = await db.run('UPDATE users SET password = ? WHERE id = ? AND password = ?', [password, reset.user_id, reset.password]);
      if (!changed.changes) return fail(res, 409, 'Password changed elsewhere. Request a new reset link.');
      await db.run('DELETE FROM sessions WHERE user_id = ?', [reset.user_id]);
      await db.run('DELETE FROM resets WHERE user_id = ?', [reset.user_id]);
      res.setHeader('Set-Cookie', sessionCookie('', 0));
      return send(res, 200, { ok: true });
    }
    if (!user) return fail(res, 401, 'Please sign in to continue.');
    if (path.startsWith('/api/admin/')) {
      if (user.role !== 'admin' || !user.session_mfa) return fail(res, 403, 'Administrator access required.');
      if (path !== '/api/admin/users' || req.method !== 'GET') return fail(res, 404, 'Not found.');
      const after = url.searchParams.get('after') || '0';
      if (!/^\d{1,18}$/.test(after)) return fail(res, 400, 'Invalid page cursor.');
      const rows = await db.all('SELECT id, email, role, created_at, memory_enabled FROM users WHERE id > ? ORDER BY id LIMIT 51', [after]);
      await db.run('INSERT INTO admin_audit (admin_id, action, created_at) VALUES (?, ?, ?)', [user.id, 'read:user_directory', now()]);
      return send(res, 200, {
        users: rows.slice(0, 50).map(row => ({ id: row.id, email: row.email, role: row.role, createdAt: Number(row.created_at), memoryEnabled: Boolean(row.memory_enabled) })),
        next: rows.length > 50 ? String(rows[49].id) : null
      });
    }
    if (path === '/api/auth/change-password' && req.method === 'POST') {
      const input = await body(req);
      if (typeof input.current !== 'string' || input.current.length > 128 || !validPassword(input.password) || !(await matches(input.current, user.password))) return fail(res, 400, 'Current password is incorrect or the new password is too short.');
      const password = await passwordHash(input.password);
      const changed = await db.run('UPDATE users SET password = ? WHERE id = ? AND password = ?', [password, user.id, user.password]);
      if (!changed.changes) return fail(res, 409, 'Password changed elsewhere. Please sign in again.');
      await db.run('DELETE FROM sessions WHERE user_id = ?', [user.id]);
      await db.run('DELETE FROM resets WHERE user_id = ?', [user.id]);
      await startSession(res, user.id, Boolean(user.session_mfa), password, user.role);
      return send(res, 200, { ok: true });
    }
    if (path === '/api/saved' && req.method === 'GET') {
      const entries = (await db.all('SELECT entry FROM saved WHERE user_id = ? ORDER BY created_at DESC LIMIT 500', [user.id])).map(row => JSON.parse(row.entry));
      return send(res, 200, { entries });
    }
    if (path === '/api/saved' && req.method === 'PUT') {
      const entry = cleanEntry(await body(req));
      if (!entry) return fail(res, 400, 'Invalid paper.');
      const count = await db.one('SELECT COUNT(*) AS total FROM saved WHERE user_id = ?', [user.id]);
      const existing = await db.one('SELECT paper_id FROM saved WHERE user_id = ? AND paper_id = ?', [user.id, entry.id]);
      if (!existing && Number(count.total) >= 500) return fail(res, 409, 'Your reading list has reached its limit.');
      await db.run('INSERT INTO saved (user_id, paper_id, entry, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, paper_id) DO UPDATE SET entry = excluded.entry', [user.id, entry.id, JSON.stringify(entry), now()]);
      return send(res, 200, { ok: true });
    }
    if (path === '/api/saved' && req.method === 'DELETE') {
      const input = await body(req);
      if (typeof input.id !== 'string') return fail(res, 400, 'Invalid paper.');
      await db.run('DELETE FROM saved WHERE user_id = ? AND paper_id = ?', [user.id, input.id]);
      return send(res, 200, { ok: true });
    }
    if (path === '/api/memory' && req.method === 'GET') {
      const notes = await db.all('SELECT id, title, content FROM notes WHERE user_id = ? ORDER BY created_at DESC LIMIT 200', [user.id]);
      return send(res, 200, { enabled: Boolean(user.memory_enabled), notes });
    }
    if (path === '/api/memory' && req.method === 'PUT') {
      const input = await body(req);
      if (typeof input.enabled === 'boolean') {
        await db.run('UPDATE users SET memory_enabled = ? WHERE id = ?', [Number(input.enabled), user.id]);
        return send(res, 200, { ok: true });
      }
      const fresh = await db.one('SELECT memory_enabled FROM users WHERE id = ?', [user.id]);
      if (!fresh.memory_enabled) return fail(res, 400, 'Enable research memory to save notes.');
      if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 200 || typeof input.content !== 'string' || !input.content.trim() || input.content.length > 10000) return fail(res, 400, 'Enter a title and note within the size limits.');
      const id = typeof input.id === 'string' && /^[a-f0-9]{32}$/.test(input.id) ? input.id : randomBytes(16).toString('hex');
      const existing = await db.one('SELECT id FROM notes WHERE user_id = ? AND id = ?', [user.id, id]);
      const count = await db.one('SELECT COUNT(*) AS total FROM notes WHERE user_id = ?', [user.id]);
      if (!existing && Number(count.total) >= 200) return fail(res, 409, 'Your research notes have reached their limit.');
      await db.run('INSERT INTO notes (user_id, id, title, content, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, id) DO UPDATE SET title = excluded.title, content = excluded.content', [user.id, id, input.title.trim(), input.content.trim(), now()]);
      return send(res, 200, { ok: true });
    }
    if (path === '/api/memory' && req.method === 'DELETE') {
      const input = await body(req);
      if (input.all === true) await db.run('DELETE FROM notes WHERE user_id = ?', [user.id]);
      else if (typeof input.id === 'string') await db.run('DELETE FROM notes WHERE user_id = ? AND id = ?', [user.id, input.id]);
      else return fail(res, 400, 'Choose a note to delete.');
      return send(res, 200, { ok: true });
    }
    return fail(res, 404, 'Not found.');
  } catch (error) {
    if (error.status === 429 || error.status === 503) res.setHeader('Retry-After', '5');
    if (!error.status || error.status >= 500) console.error('Request failed.', error.status || 500);
    if (!res.headersSent) fail(res, error.status || 500, error.status ? error.message : 'Something went wrong.');
    else res.end();
  } finally { if (apiCounted) activeApi--; }
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;
server.requestTimeout = 15000;
server.maxConnections = Number(process.env.MAX_CONNECTIONS || 20000);
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
  server.close(async () => {
    try { await Promise.all([db.close(), services.close()]); } finally { process.exit(0); }
  });
  setTimeout(() => process.exit(1), 15000).unref();
});
server.listen(port, process.env.BIND_HOST || '127.0.0.1', () => console.log(`ResearchPilot is available at ${origin}`));
