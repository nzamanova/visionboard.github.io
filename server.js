// Vision board server: serves the page and stores each user's board.
// No external dependencies. Node.js 20 or newer.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || '/data';
const PAGE = process.env.PAGE || path.join(__dirname, 'public', 'index.html');
const ALLOW_SIGNUP = process.env.ALLOW_SIGNUP !== 'false';
const SESSION_DAYS = 90;
const MAX_BODY = 2 * 1024 * 1024;
const USER_RE = /^[a-z0-9_.-]{3,32}$/;

const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const BOARDS_DIR = path.join(DATA_DIR, 'boards');

function log(level, msg, extra) {
  const line = { t: new Date().toISOString(), level, msg, ...extra };
  (level === 'error' ? console.error : console.log)(JSON.stringify(line));
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

// Write to a temporary file first, then rename, so a crash never leaves half a file.
async function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await fsp.rename(tmp, file);
}

// One write at a time for the shared files, so two requests cannot overwrite each other.
let queue = Promise.resolve();
function serial(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

function hashPassword(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key.toString('hex'))));
  });
}

async function newSession(username) {
  const token = crypto.randomBytes(32).toString('hex');
  await serial(async () => {
    const sessions = await readJson(SESSIONS_FILE, {});
    const now = Date.now();
    for (const [k, s] of Object.entries(sessions)) if (s.exp < now) delete sessions[k];
    sessions[sha256(token)] = { u: username, exp: now + SESSION_DAYS * 864e5 };
    await writeJson(SESSIONS_FILE, sessions);
  });
  return token;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

async function userFromRequest(req) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const sessions = await readJson(SESSIONS_FILE, {});
  const s = sessions[sha256(m[1])];
  if (!s || s.exp < Date.now()) return null;
  return s.u;
}

// Simple limit for login and sign-up attempts: 10 per IP address in 15 minutes.
const attempts = new Map();
function tooManyAttempts(ip) {
  const now = Date.now();
  const list = (attempts.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  list.push(now);
  attempts.set(ip, list);
  return list.length > 10;
}

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'",
};

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

async function handleApi(req, res, url) {
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /api/health') return send(res, 200, { ok: true, signup: ALLOW_SIGNUP });

  if (route === 'POST /api/register' || route === 'POST /api/login') {
    if (tooManyAttempts(clientIp(req))) return send(res, 429, { error: 'too_many_attempts' });
    const body = await readBody(req);
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!USER_RE.test(username)) return send(res, 400, { error: 'bad_username' });
    if (password.length < 8 || password.length > 200) return send(res, 400, { error: 'bad_password' });

    if (route === 'POST /api/register') {
      if (!ALLOW_SIGNUP) return send(res, 403, { error: 'signup_closed' });
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = await hashPassword(password, salt);
      const created = await serial(async () => {
        const users = await readJson(USERS_FILE, {});
        if (users[username]) return false;
        users[username] = { salt, hash, created: new Date().toISOString() };
        await writeJson(USERS_FILE, users);
        return true;
      });
      if (!created) return send(res, 409, { error: 'user_exists' });
      log('info', 'user registered', { username });
      return send(res, 200, { token: await newSession(username), username });
    }

    const users = await readJson(USERS_FILE, {});
    const user = users[username];
    // Hash even for an unknown user, so the response time does not reveal which names exist.
    const hash = await hashPassword(password, user ? user.salt : 'unknown-user-salt');
    const ok = user && crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.hash, 'hex'));
    if (!ok) return send(res, 401, { error: 'wrong_login' });
    return send(res, 200, { token: await newSession(username), username });
  }

  const username = await userFromRequest(req);
  if (!username) return send(res, 401, { error: 'not_logged_in' });
  const boardFile = path.join(BOARDS_DIR, `${username}.json`);

  if (route === 'GET /api/me') return send(res, 200, { username });

  if (route === 'POST /api/logout') {
    const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')[1];
    await serial(async () => {
      const sessions = await readJson(SESSIONS_FILE, {});
      delete sessions[sha256(token)];
      await writeJson(SESSIONS_FILE, sessions);
    });
    return send(res, 200, { ok: true });
  }

  if (route === 'GET /api/data') {
    const saved = await readJson(boardFile, null);
    return send(res, 200, saved || { data: null, updated: 0 });
  }

  if (route === 'PUT /api/data') {
    const body = await readBody(req);
    if (!body.data || typeof body.data !== 'object' || !Array.isArray(body.data.cats)) {
      return send(res, 400, { error: 'bad_data' });
    }
    const updated = Date.now();
    await writeJson(boardFile, { data: body.data, updated });
    return send(res, 200, { ok: true, updated });
  }

  return send(res, 404, { error: 'not_found' });
}

async function start() {
  await fsp.mkdir(BOARDS_DIR, { recursive: true, mode: 0o700 });
  const page = fs.readFileSync(PAGE);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        return send(res, 200, page);
      }
      return send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) log('error', 'request failed', { route: `${req.method} ${url.pathname}`, error: err.message });
      if (!res.headersSent) send(res, status, { error: status === 500 ? 'server_error' : err.message });
    }
  });

  server.listen(PORT, () => log('info', 'server started', { port: PORT, signup: ALLOW_SIGNUP }));
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

start().catch((err) => {
  log('error', 'server could not start', { error: err.message });
  process.exit(1);
});
