'use strict';
// Рейси: логіст і водій. Без зовнішніх залежностей (Node 22.13+).
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const SECURE = process.env.COOKIE_SECURE === '1'; // став 1, коли сайт працює через HTTPS
const STATUSES = ['load', 'road', 'unload', 'done'];
const LABEL = { load: 'Завантаження', road: 'В дорозі', unload: 'Розвантаження', done: 'Завершене' };
fs.mkdirSync(path.join(DATA, 'photos'), { recursive: true });

const db = new DatabaseSync(path.join(DATA, 'app.db'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, login TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN('driver','logist')), pass TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, num TEXT NOT NULL, from_pt TEXT NOT NULL, to_pt TEXT NOT NULL, cargo TEXT, driver_id INTEGER NOT NULL REFERENCES users(id), status TEXT, status_at INTEGER, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS photos(id TEXT PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, user_id INTEGER, user_name TEXT, action TEXT NOT NULL, detail TEXT, ip TEXT);`);

const cols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
for (const c of ['load_phone', 'unload_phone']) if (!cols.includes(c)) db.exec(`ALTER TABLE orders ADD COLUMN ${c} TEXT`);
const hash = (p) => { const s = crypto.randomBytes(16).toString('hex'); return s + ':' + crypto.scryptSync(p, s, 64).toString('hex'); };
const check = (p, h) => { const [s, k] = h.split(':'); const a = crypto.scryptSync(p, s, 64), b = Buffer.from(k, 'hex'); return a.length === b.length && crypto.timingSafeEqual(a, b); };

if (!db.prepare('SELECT 1 FROM users WHERE role=?').get('logist')) {
  const login = process.env.ADMIN_LOGIN || 'admin';
  const pass = process.env.ADMIN_PASSWORD || crypto.randomBytes(6).toString('hex');
  db.prepare('INSERT INTO users(login,name,role,pass) VALUES(?,?,?,?)').run(login, 'Логіст', 'logist', hash(pass));
  console.log(`\nСтворено першого логіста. Логін: ${login}  Пароль: ${pass}\nЗмініть/збережіть пароль і створіть водіїв у кабінеті логіста.\n`);
}

const send = (res, code, obj, headers = {}) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(b); };
const readBody = (req, max) => new Promise((ok, no) => { const c = []; let n = 0; req.on('data', (d) => { n += d.length; if (n > max) { no(Object.assign(new Error('big'), { code: 413 })); req.destroy(); } else c.push(d); }); req.on('end', () => ok(Buffer.concat(c))); req.on('error', no); });
const readJson = async (req) => { try { return JSON.parse((await readBody(req, 50e3)).toString() || '{}'); } catch (e) { if (e.code === 413) throw e; throw Object.assign(new Error('bad json'), { code: 400 }); } };
const cookie = (req, k) => (req.headers.cookie || '').split(';').map((s) => s.trim().split('=')).find(([n]) => n === k)?.[1];
const str = (v, n) => String(v ?? '').trim().slice(0, n);
const ipOf = (req) => { const xf = (req.headers['x-forwarded-for'] || '').split(',').pop().trim(); return (process.env.TRUST_PROXY === '1' && xf) || req.socket.remoteAddress; };
// Журнал дій: таблиця audit у базі + окремий файл data/audit.log (лише дописується)
function log(req, me, action, detail) {
  const row = { at: Date.now(), user_id: me ? me.id : null, user_name: me ? me.name : null, action, detail: detail || '', ip: ipOf(req) };
  try {
    db.prepare('INSERT INTO audit(at,user_id,user_name,action,detail,ip) VALUES(?,?,?,?,?,?)').run(row.at, row.user_id, row.user_name, row.action, row.detail, row.ip);
    fs.appendFile(path.join(DATA, 'audit.log'), JSON.stringify(row) + '\n', () => {});
  } catch (e) { console.error('audit', e); }
}

function auth(req) {
  const t = cookie(req, 'sid'); if (!t) return null;
  const h = crypto.createHash('sha256').update(t).digest('hex');
  const r = db.prepare('SELECT u.id,u.login,u.name,u.role,s.expires FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?').get(h);
  if (!r || r.expires < Date.now()) return null; return r;
}
const tries = new Map(); // простий захист від підбору пароля
function throttled(ip) { const now = Date.now(), a = (tries.get(ip) || []).filter((t) => now - t < 15 * 60e3); tries.set(ip, a); return a.length >= 8; }

const orderRow = (o) => ({ id: o.id, num: o.num, from: o.from_pt, to: o.to_pt, cargo: o.cargo, loadPhone: o.load_phone, unloadPhone: o.unload_phone, driverId: o.driver_id, driver: o.driver, status: o.status, statusAt: o.status_at, created: o.created,
  photos: db.prepare('SELECT id,at FROM photos WHERE order_id=? ORDER BY at').all(o.id) });
const SEL = 'SELECT o.*, u.name AS driver FROM orders o JOIN users u ON u.id=o.driver_id';

const phone = (v) => { v = str(v, 25); return /^[+0-9()\-\s]{5,25}$/.test(v) ? v : (v ? null : ''); };
const taken = (num, except) => db.prepare('SELECT 1 FROM orders WHERE num=? AND id<>?').get(num, except || 0);
const PHONE_ERR = 'Телефон має містити лише цифри, +, дужки, пробіли або дефіси (від 5 символів).';
const routes = [];
const R = (m, re, role, fn) => routes.push({ m, re: new RegExp('^' + re + '$'), role, fn });

R('POST', '/api/login', null, async (req, res) => {
  const ip = ipOf(req), b = await readJson(req);
  if (throttled(ip)) { log(req, null, 'login_blocked', ''); return send(res, 429, { error: 'Забагато спроб. Спробуйте за 15 хвилин.' }); }
  const u = db.prepare('SELECT * FROM users WHERE login=?').get(str(b.login, 60).toLowerCase());
  const ok = u && check(String(b.password || ''), u.pass) && (!b.role || b.role === u.role);
  if (!ok) { tries.get(ip).push(Date.now()); log(req, null, 'login_fail', 'логін: ' + str(b.login, 60)); return send(res, 401, { error: 'Невірний логін, пароль або тип входу.' }); }
  const t = crypto.randomBytes(32).toString('hex'), exp = Date.now() + 14 * 864e5;
  db.prepare('DELETE FROM sessions WHERE expires<?').run(Date.now());
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(crypto.createHash('sha256').update(t).digest('hex'), u.id, exp);
  log(req, u, 'login', '');
  send(res, 200, { id: u.id, name: u.name, role: u.role }, { 'Set-Cookie': `sid=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${14 * 86400}${SECURE ? '; Secure' : ''}` });
});
R('POST', '/api/logout', 'any', async (req, res, me) => {
  log(req, me, 'logout', '');
  db.prepare('DELETE FROM sessions WHERE token=?').run(crypto.createHash('sha256').update(cookie(req, 'sid')).digest('hex'));
  send(res, 200, {}, { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
});
// Прийом заявок із Google Форми (через Apps Script). Працює лише якщо задано INTAKE_TOKEN.
R('POST', '/api/intake', null, async (req, res) => {
  const tok = process.env.INTAKE_TOKEN || '', got = String(req.headers['x-intake-token'] || '');
  const A = Buffer.from(tok), B = Buffer.from(got);
  if (!tok || A.length !== B.length || !crypto.timingSafeEqual(A, B)) { log(req, null, 'intake_denied', ''); return send(res, 401, { error: 'Невірний токен' }); }
  const b = await readJson(req), from = str(b.from, 120), to = str(b.to, 120), key = str(b.driver, 80).toLowerCase();
  const d = key && db.prepare("SELECT id,name FROM users WHERE role='driver' AND (login=? OR lower(name)=?)").get(key, key);
  if (!from || !to) return send(res, 400, { error: 'Вкажіть, звідки і куди.' });
  if (!d) return send(res, 400, { error: 'Водія «' + key + '» не знайдено (потрібен логін або ім’я як у системі).' });
  const lp = phone(b.loadPhone), up = phone(b.unloadPhone);
  if (lp === null || up === null) return send(res, 400, { error: PHONE_ERR });
  let num = str(b.num, 40);
  if (num && taken(num)) return send(res, 409, { error: 'Заявка з таким номером уже є.' });
  if (!num) { let n = db.prepare('SELECT COUNT(*) AS n FROM orders').get().n + 4821; do { num = 'ZM-' + n++; } while (taken(num)); }
  db.prepare('INSERT INTO orders(num,from_pt,to_pt,cargo,driver_id,created,load_phone,unload_phone) VALUES(?,?,?,?,?,?,?,?)').run(num, from, to, str(b.cargo, 200), d.id, Date.now(), lp, up);
  log(req, null, 'intake', `${num}: ${from} → ${to}, водій ${d.name} (Google Форма)`);
  send(res, 201, { num });
});
R('GET', '/api/me', 'any', async (req, res, me) => send(res, 200, { id: me.id, name: me.name, role: me.role }));

R('GET', '/api/orders', 'any', async (req, res, me) => {
  const rows = me.role === 'logist' ? db.prepare(SEL + ' ORDER BY o.created').all() : db.prepare(SEL + ' WHERE o.driver_id=? ORDER BY o.created').all(me.id);
  send(res, 200, rows.map(orderRow));
});
R('POST', '/api/orders', 'logist', async (req, res, me) => {
  const b = await readJson(req), from = str(b.from, 120), to = str(b.to, 120), d = db.prepare("SELECT id FROM users WHERE id=? AND role='driver'").get(+b.driverId);
  if (!from || !to || !d) return send(res, 400, { error: 'Вкажіть маршрут і водія.' });
  const lp = phone(b.loadPhone), up = phone(b.unloadPhone);
  if (lp === null || up === null) return send(res, 400, { error: PHONE_ERR });
  let num = str(b.num, 40);
  if (num && taken(num)) return send(res, 409, { error: 'Заявка з таким номером уже є.' });
  if (!num) { let n = db.prepare('SELECT COUNT(*) AS n FROM orders').get().n + 4821; do { num = 'ZM-' + n++; } while (taken(num)); }
  db.prepare('INSERT INTO orders(num,from_pt,to_pt,cargo,driver_id,created,load_phone,unload_phone) VALUES(?,?,?,?,?,?,?,?)').run(num, from, to, str(b.cargo, 200), d.id, Date.now(), lp, up);
  log(req, me, 'order_create', `${num}: ${from} → ${to}`);
  send(res, 201, {});
});
R('PUT', '/api/orders/(\\d+)', 'logist', async (req, res, me, m) => {
  const b = await readJson(req), o = db.prepare('SELECT * FROM orders WHERE id=?').get(+m[1]);
  if (!o) return send(res, 404, { error: 'Рейс не знайдено.' });
  const num = str(b.num, 40), lp = phone(b.loadPhone), up = phone(b.unloadPhone);
  if (!num) return send(res, 400, { error: 'Номер заявки не може бути порожнім.' });
  if (lp === null || up === null) return send(res, 400, { error: PHONE_ERR });
  if (taken(num, o.id)) return send(res, 409, { error: 'Заявка з таким номером уже є.' });
  db.prepare('UPDATE orders SET num=?,load_phone=?,unload_phone=? WHERE id=?').run(num, lp, up, o.id);
  log(req, me, 'order_edit', `${o.num} → ${num}; тел.: ${lp || '—'} / ${up || '—'}`);
  send(res, 200, {});
});
R('DELETE', '/api/orders/(\\d+)', 'logist', async (req, res, me, m) => {
  const o0 = db.prepare('SELECT num FROM orders WHERE id=?').get(+m[1]); if (o0) log(req, me, 'order_delete', o0.num);
  for (const p of db.prepare('SELECT id FROM photos WHERE order_id=?').all(+m[1])) fs.rm(path.join(DATA, 'photos', p.id + '.jpg'), () => {});
  db.prepare('DELETE FROM orders WHERE id=?').run(+m[1]); send(res, 200, {});
});
const mine = (me, id) => db.prepare('SELECT * FROM orders WHERE id=?').get(id) && (me.role === 'logist' ? db.prepare('SELECT * FROM orders WHERE id=?').get(id) : db.prepare('SELECT * FROM orders WHERE id=? AND driver_id=?').get(id, me.id));
R('POST', '/api/orders/(\\d+)/status', 'driver', async (req, res, me, m) => {
  const b = await readJson(req), o = mine(me, +m[1]); if (!o || !STATUSES.includes(b.status)) return send(res, 400, { error: 'Некоректний запит.' });
  db.prepare('UPDATE orders SET status=?,status_at=? WHERE id=?').run(b.status, Date.now(), +m[1]); log(req, me, 'status', `${o.num}: ${LABEL[b.status]}`); send(res, 200, {});
});
R('POST', '/api/orders/(\\d+)/photos', 'driver', async (req, res, me, m) => {
  const o = mine(me, +m[1]); if (!o) return send(res, 404, { error: 'Рейс не знайдено.' });
  const buf = await readBody(req, 8e6);
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return send(res, 400, { error: 'Потрібне фото у форматі JPEG.' });
  const id = crypto.randomUUID(); fs.writeFileSync(path.join(DATA, 'photos', id + '.jpg'), buf);
  db.prepare('INSERT INTO photos VALUES(?,?,?)').run(id, +m[1], Date.now()); log(req, me, 'photo_add', o.num); send(res, 201, { id });
});
R('DELETE', '/api/photos/([0-9a-f-]{36})', 'driver', async (req, res, me, m) => {
  const p = db.prepare('SELECT * FROM photos WHERE id=?').get(m[1]);
  const o = p && mine(me, p.order_id); if (!o) return send(res, 404, { error: 'Фото не знайдено.' });
  log(req, me, 'photo_del', o.num);
  db.prepare('DELETE FROM photos WHERE id=?').run(m[1]); fs.rm(path.join(DATA, 'photos', m[1] + '.jpg'), () => {}); send(res, 200, {});
});
R('GET', '/photos/([0-9a-f-]{36})', 'any', async (req, res, me, m) => {
  const p = db.prepare('SELECT * FROM photos WHERE id=?').get(m[1]);
  if (!p || !mine(me, p.order_id)) return send(res, 404, { error: 'Не знайдено' });
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
  fs.createReadStream(path.join(DATA, 'photos', m[1] + '.jpg')).pipe(res);
});

R('GET', '/api/users', 'logist', async (req, res) => send(res, 200, db.prepare('SELECT id,login,name,role FROM users ORDER BY role,name').all()));
R('POST', '/api/users', 'logist', async (req, res, me) => {
  const b = await readJson(req), login = str(b.login, 60).toLowerCase(), name = str(b.name, 80), role = b.role === 'logist' ? 'logist' : 'driver';
  if (!/^[a-z0-9._-]{3,}$/.test(login) || !name || String(b.password || '').length < 8) return send(res, 400, { error: 'Логін (латиницею, від 3 символів), ім’я та пароль від 8 символів обов’язкові.' });
  if (db.prepare('SELECT 1 FROM users WHERE login=?').get(login)) return send(res, 409, { error: 'Такий логін уже існує.' });
  db.prepare('INSERT INTO users(login,name,role,pass) VALUES(?,?,?,?)').run(login, name, role, hash(String(b.password))); log(req, me, 'user_create', `${login} (${role})`); send(res, 201, {});
});

const csvCell = (v) => { v = String(v ?? ''); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
R('GET', '/api/audit', 'logist', async (req, res) => send(res, 200, db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 300').all()));
R('GET', '/api/audit\\.csv', 'logist', async (req, res) => {
  const rows = db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 20000').all();
  const out = '\ufeff' + 'Час,Користувач,Дія,Деталі,IP\n' + rows.map((r) => [new Date(r.at).toISOString(), r.user_name, r.action, r.detail, r.ip].map(csvCell).join(',')).join('\n');
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="audit.csv"' }); res.end(out);
});

const PUB = path.join(__dirname, 'public');
http.createServer(async (req, res) => {
  res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'");
  try {
    const url = new URL(req.url, 'http://x'), p = url.pathname;
    if (req.method === 'GET' && !p.startsWith('/api/') && !p.startsWith('/photos/')) {
      const f = { '/': 'index.html', '/app.js': 'app.js' }[p]; if (!f) return send(res, 404, { error: 'Не знайдено' });
      res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(PUB, f)));
    }
    for (const r of routes) {
      const m = r.m === req.method && p.match(r.re); if (!m) continue;
      if (req.method !== 'GET' && p !== '/api/intake' && req.headers['x-requested-with'] !== 'fetch') return send(res, 403, { error: 'Заборонено' });
      let me = null;
      if (r.role) { me = auth(req); if (!me) return send(res, 401, { error: 'Потрібен вхід' }); if (r.role !== 'any' && r.role !== me.role) return send(res, 403, { error: 'Немає доступу' }); }
      return await r.fn(req, res, me, m);
    }
    send(res, 404, { error: 'Не знайдено' });
  } catch (e) { if (e.code === 400 || e.code === 413) return send(res, e.code, { error: e.code === 413 ? 'Завеликий файл' : 'Некоректні дані' }); console.error(e); send(res, 500, { error: 'Помилка сервера' }); }
}).listen(PORT, () => console.log('Працює на http://localhost:' + PORT));
