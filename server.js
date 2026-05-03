import express from 'express';
import QRCode from 'qrcode';
import Database from 'better-sqlite3';
import { randomUUID, randomBytes, createHmac, timingSafeEqual } from 'crypto';
import fs from 'fs';

const app = express();
const PORT = 5105;
const HOST = '0.0.0.0';
const MAX_LEN = 140;
const RECENT_LIMIT = 200;

const db = new Database('messages.db');
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    author TEXT,
    ts INTEGER NOT NULL,
    parent_id TEXT,
    root_id TEXT,
    short_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts);
`);
try { db.exec('ALTER TABLE messages ADD COLUMN parent_id TEXT'); } catch {}
try { db.exec('ALTER TABLE messages ADD COLUMN root_id TEXT'); } catch {}
try { db.exec('ALTER TABLE messages ADD COLUMN short_id TEXT'); } catch {}
db.exec('CREATE INDEX IF NOT EXISTS idx_messages_root ON messages(root_id)');

const stmtInsert = db.prepare(
  'INSERT INTO messages (id, text, author, ts, parent_id, root_id, short_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
);
const stmtRecent = db.prepare(
  'SELECT id, text, author, ts, parent_id, root_id, short_id FROM messages ORDER BY ts DESC LIMIT ?'
);
const stmtById = db.prepare(
  'SELECT id, text, author, ts, parent_id, root_id, short_id FROM messages WHERE id = ?'
);
const stmtByShortId = db.prepare('SELECT id FROM messages WHERE short_id = ?');
const stmtByRoot = db.prepare(
  'SELECT id, text, author, ts, parent_id, root_id, short_id FROM messages WHERE root_id = ? ORDER BY ts ASC'
);
const stmtUpdateRoot = db.prepare('UPDATE messages SET root_id = ? WHERE id = ?');
const stmtUpdateShortId = db.prepare('UPDATE messages SET short_id = ? WHERE id = ?');

const BASE62 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
function makeShortId(len = 8) {
  const buf = randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += BASE62[buf[i] % 62];
  return s;
}
function uniqueShortId() {
  for (let i = 0; i < 6; i++) {
    const s = makeShortId(8);
    if (!stmtByShortId.get(s)) return s;
  }
  return makeShortId(10);
}

const clients = new Set();
const qrCache = new Map();

const RL_SHORT_WINDOW_MS = 5 * 1000;
const RL_SHORT_LIMIT = 1;
const RL_LONG_WINDOW_MS = 60 * 60 * 1000;
const RL_LONG_LIMIT = 30;
const rateLimits = new Map();
function checkRateLimit(ip) {
  const now = Date.now();
  let arr = rateLimits.get(ip) || [];
  arr = arr.filter(ts => now - ts < RL_LONG_WINDOW_MS);
  if (arr.length >= RL_LONG_LIMIT) {
    return { ok: false, retryAfter: Math.ceil((RL_LONG_WINDOW_MS - (now - arr[0])) / 1000) };
  }
  const inShort = arr.filter(ts => now - ts < RL_SHORT_WINDOW_MS);
  if (inShort.length >= RL_SHORT_LIMIT) {
    return { ok: false, retryAfter: Math.ceil((RL_SHORT_WINDOW_MS - (now - inShort[0])) / 1000) };
  }
  arr.push(now);
  rateLimits.set(ip, arr);
  return { ok: true };
}
setInterval(() => {
  const cutoff = Date.now() - RL_LONG_WINDOW_MS;
  for (const [ip, arr] of rateLimits) {
    const kept = arr.filter(ts => ts > cutoff);
    if (kept.length === 0) rateLimits.delete(ip);
    else rateLimits.set(ip, kept);
  }
}, 5 * 60 * 1000).unref();

let ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim();
if (!ADMIN_TOKEN) {
  const tokenFile = '.admin-token';
  if (fs.existsSync(tokenFile)) {
    ADMIN_TOKEN = fs.readFileSync(tokenFile, 'utf-8').trim();
  } else {
    ADMIN_TOKEN = randomBytes(24).toString('hex');
    fs.writeFileSync(tokenFile, ADMIN_TOKEN + '\n', { mode: 0o600 });
    console.log(`generated admin token, saved to ${tokenFile} (chmod 600)`);
  }
}
console.log(`admin token loaded (${ADMIN_TOKEN.slice(0, 6)}…); see .admin-token for full value`);

function requireAdmin(req, res, next) {
  const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const tok = auth || (req.query.token || '').toString().trim();
  if (!tok || tok !== ADMIN_TOKEN) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

let WALL_SECRET = (process.env.WALL_SECRET || '').trim();
if (!WALL_SECRET) {
  const f = '.wall-secret';
  if (fs.existsSync(f)) {
    WALL_SECRET = fs.readFileSync(f, 'utf-8').trim();
  } else {
    WALL_SECRET = randomBytes(24).toString('hex');
    fs.writeFileSync(f, WALL_SECRET + '\n', { mode: 0o600 });
    console.log(`generated wall secret, saved to ${f} (chmod 600)`);
  }
}
console.log(`wall secret loaded (${WALL_SECRET.slice(0, 6)}…); see .wall-secret for full value`);

const TOKEN_TTL_MS = 3 * 60 * 1000;

const usedTokens = new Map();
function isTokenUsedByIp(token, ip) {
  const e = usedTokens.get(token);
  return !!(e && e.has(ip));
}
function markTokenUsed(token, ip) {
  let e = usedTokens.get(token);
  if (!e) {
    e = new Set();
    usedTokens.set(token, e);
  }
  e.add(ip);
}
setInterval(() => {
  const cutoff = Date.now() - TOKEN_TTL_MS - 60 * 1000;
  for (const tok of usedTokens.keys()) {
    const dot = tok.indexOf('.');
    const ts = dot > 0 ? parseInt(tok.slice(0, dot), 10) : 0;
    if (!Number.isFinite(ts) || ts < cutoff) usedTokens.delete(tok);
  }
}, 60 * 1000).unref();

function signToken(ts = Date.now()) {
  const sig = createHmac('sha256', WALL_SECRET).update(String(ts)).digest('base64url').slice(0, 22);
  return `${ts}.${sig}`;
}
function verifyToken(token) {
  if (typeof token !== 'string' || !token) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const tsStr = token.slice(0, dot), sig = token.slice(dot + 1);
  const ts = parseInt(tsStr, 10);
  if (!Number.isFinite(ts)) return false;
  const now = Date.now();
  if (now - ts > TOKEN_TTL_MS || ts > now + 5000) return false;
  const expected = createHmac('sha256', WALL_SECRET).update(String(ts)).digest('base64url').slice(0, 22);
  if (expected.length !== sig.length) return false;
  try {
    return timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
  } catch {
    return false;
  }
}

function requireWall(req, res, next) {
  const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (auth !== WALL_SECRET) return res.status(401).json({ error: 'unauthorized' });
  next();
}

app.set('trust proxy', true);
app.use(express.json({ limit: '16kb' }));
app.use(express.urlencoded({ extended: false, limit: '16kb' }));

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function originOf(req) {
  const host = req.get('host');
  const proto = req.get('x-forwarded-proto') || req.protocol;
  return `${proto}://${host}`;
}

function walkRootId(row) {
  let cur = row;
  const seen = new Set();
  while (cur && cur.parent_id && !seen.has(cur.id)) {
    seen.add(cur.id);
    const p = stmtById.get(cur.parent_id);
    if (!p) break;
    cur = p;
  }
  return cur ? cur.id : null;
}

function rootIdOf(row) {
  if (row.root_id) return row.root_id;
  return walkRootId(row);
}

(function backfillRootIds() {
  const rows = db.prepare('SELECT id, parent_id, root_id FROM messages WHERE root_id IS NULL').all();
  if (!rows.length) return;
  const tx = db.transaction((items) => {
    for (const r of items) {
      const full = stmtById.get(r.id);
      const rid = walkRootId(full);
      stmtUpdateRoot.run(rid, r.id);
    }
  });
  tx(rows);
  console.log(`backfilled root_id for ${rows.length} messages`);
})();

(function backfillShortIds() {
  const rows = db.prepare('SELECT id FROM messages WHERE short_id IS NULL').all();
  if (rows.length) {
    const tx = db.transaction((items) => {
      for (const r of items) stmtUpdateShortId.run(uniqueShortId(), r.id);
    });
    tx(rows);
    console.log(`backfilled short_id for ${rows.length} messages`);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_short ON messages(short_id)');
})();

function decorate(row) {
  if (!row) return row;
  return { ...row };
}

function broadcast(msg) {
  const payload = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of clients) res.write(payload);
}

function broadcastDelete(ids) {
  if (!ids || !ids.length) return;
  const payload = `event: delete\ndata: ${JSON.stringify({ ids })}\n\n`;
  for (const res of clients) res.write(payload);
}

async function qrSvg(url) {
  const cacheable = !/[?&]t=/.test(url);
  if (cacheable && qrCache.has(url)) return qrCache.get(url);
  const svg = await QRCode.toString(url, {
    type: 'svg',
    margin: 2,
    errorCorrectionLevel: 'M',
    color: { dark: '#000000', light: '#ffffff' },
  });
  if (cacheable) qrCache.set(url, svg);
  return svg;
}

function tokenFromQuery(req) {
  const t = (req.query.t || '').toString();
  return /^[0-9]+\.[A-Za-z0-9_-]+$/.test(t) ? t : '';
}

app.get('/api/token', requireWall, (req, res) => {
  res.json({ token: signToken(), ttl: TOKEN_TTL_MS });
});

app.get('/api/qr', async (req, res) => {
  const t = tokenFromQuery(req);
  let path = '/submit';
  if (t) path += '?t=' + encodeURIComponent(t);
  const url = `${originOf(req)}${path}`;
  const png = await QRCode.toDataURL(url, { width: 320, margin: 1 });
  res.set('Cache-Control', t ? 'no-store' : 'public, max-age=300');
  res.json({ url, dataUrl: png });
});

app.get('/api/qr/:id', async (req, res) => {
  const id = req.params.id;
  if (!/^[0-9a-fA-F-]{8,}$/.test(id)) return res.sendStatus(400);
  const row = stmtById.get(id);
  if (!row) return res.sendStatus(404);
  const t = tokenFromQuery(req);
  let path = row.short_id ? `/r/${row.short_id}` : `/reply/${id}`;
  if (t) path += '?t=' + encodeURIComponent(t);
  const url = `${originOf(req)}${path}`;
  const svg = await qrSvg(url);
  res.set({
    'Content-Type': 'image/svg+xml; charset=utf-8',
    'Cache-Control': t ? 'no-store' : 'public, max-age=86400, immutable',
  });
  res.send(svg);
});

app.get('/r/:shortId', (req, res) => {
  const shortId = req.params.shortId;
  if (!/^[A-Za-z0-9]{6,12}$/.test(shortId)) return res.sendStatus(400);
  const row = stmtByShortId.get(shortId);
  if (!row) return res.sendStatus(404);
  const t = tokenFromQuery(req);
  let target = `/reply/${row.id}`;
  if (t) target += '?t=' + encodeURIComponent(t);
  res.redirect(302, target);
});

app.get('/api/messages', (req, res) => {
  const rows = stmtRecent.all(RECENT_LIMIT).reverse().map(decorate);
  res.json(rows);
});

app.get('/api/messages/:id', (req, res) => {
  const row = stmtById.get(req.params.id);
  if (!row) return res.sendStatus(404);
  res.json(decorate(row));
});

app.post('/api/messages', (req, res) => {
  const text = (req.body?.text ?? '').toString().trim();
  const author = (req.body?.author ?? '').toString().trim().slice(0, 40);
  const parentIdRaw = (req.body?.parent_id ?? '').toString().trim();
  if (!text) return res.status(400).json({ error: 'leer' });
  if (text.length > MAX_LEN) return res.status(400).json({ error: 'zu lang' });

  const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const isAdmin = auth && auth === ADMIN_TOKEN;
  let usedTok = null;
  if (!isAdmin) {
    const tok = (req.body?.t ?? '').toString().trim();
    if (!verifyToken(tok)) {
      return res.status(403).json({ error: 'Wall-Token ungültig oder abgelaufen — bitte vom Display scannen' });
    }
    if (isTokenUsedByIp(tok, req.ip)) {
      return res.status(403).json({ error: 'Token bereits verwendet — bitte erneut vom Display scannen' });
    }
    usedTok = tok;
  }

  const limit = checkRateLimit(req.ip);
  if (!limit.ok) {
    res.set('Retry-After', String(limit.retryAfter));
    return res.status(429).json({ error: 'zu viele Anfragen', retry_after: limit.retryAfter });
  }

  const id = randomUUID();
  let parentId = null;
  let rootId = id;
  if (parentIdRaw) {
    const p = stmtById.get(parentIdRaw);
    if (!p) return res.status(400).json({ error: 'unbekannte Originalnachricht' });
    rootId = rootIdOf(p);
    parentId = rootId;
  }
  const row = {
    id,
    text: escapeHtml(text),
    author: author ? escapeHtml(author) : null,
    ts: Date.now(),
    parent_id: parentId,
    root_id: rootId,
    short_id: uniqueShortId(),
  };
  stmtInsert.run(row.id, row.text, row.author, row.ts, row.parent_id, row.root_id, row.short_id);
  if (usedTok) markTokenUsed(usedTok, req.ip);
  broadcast(decorate(row));
  res.json({ ok: true, id: row.id });
});

app.delete('/api/messages/:id', requireAdmin, (req, res) => {
  const id = req.params.id;
  const row = stmtById.get(id);
  if (!row) return res.sendStatus(404);
  const isRoot = !row.parent_id;
  let deletedIds;
  if (isRoot) {
    const all = stmtByRoot.all(id);
    deletedIds = all.map(m => m.id);
    db.prepare('DELETE FROM messages WHERE root_id = ?').run(id);
  } else {
    deletedIds = [id];
    db.prepare('DELETE FROM messages WHERE id = ?').run(id);
  }
  broadcastDelete(deletedIds);
  res.json({ ok: true, deleted: deletedIds.length });
});

app.post('/api/admin/clear', requireAdmin, (req, res) => {
  const all = db.prepare('SELECT id FROM messages').all().map(r => r.id);
  db.exec('DELETE FROM messages');
  broadcastDelete(all);
  res.json({ ok: true, deleted: all.length });
});

app.get('/api/threads/:rootId', (req, res) => {
  const rootId = req.params.rootId;
  const root = stmtById.get(rootId);
  if (!root) return res.sendStatus(404);
  const all = stmtByRoot.all(rootId);
  const replies = all.filter(m => m.id !== root.id);
  res.json({ root: decorate(root), replies: replies.map(decorate) });
});

app.get('/reply/:id', (req, res) => {
  res.sendFile('reply.html', { root: 'public' });
});

app.use(express.static('public', { extensions: ['html'] }));

app.get('/api/stream', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(': connected\n\n');
  clients.add(res);
  const ka = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ka);
    clients.delete(res);
  });
});

app.listen(PORT, HOST, () => {
  console.log(`listening on http://${HOST}:${PORT}`);
});
