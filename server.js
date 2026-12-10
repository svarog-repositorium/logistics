'use strict';
// Рейси: логіст і водій. Без зовнішніх залежностей (Node 22.13+).
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const SECURE = process.env.COOKIE_SECURE === '1'; // став 1, коли сайт працює через HTTPS
const TZ = process.env.APP_TZ || 'Europe/Kyiv'; // часовий пояс для дат у звітах CSV
const STATUSES = ['load', 'road', 'unload', 'done'];
const LABEL = { load: 'Завантаження', road: 'В дорозі', unload: 'Розвантаження', done: 'Завершене' };
const KINDS = { ttn: 'ТТН', cmr: 'CMR', cargo: 'Вантаж', damage: 'Пошкодження', other: 'Інше' };
fs.mkdirSync(path.join(DATA, 'photos'), { recursive: true });

const db = new DatabaseSync(path.join(DATA, 'app.db'));
const hadStatusLog = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='status_log'").get();
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, login TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN('driver','logist')), pass TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, num TEXT NOT NULL, from_pt TEXT NOT NULL, to_pt TEXT NOT NULL, cargo TEXT, driver_id INTEGER NOT NULL REFERENCES users(id), status TEXT, status_at INTEGER, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS photos(id TEXT PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, user_id INTEGER, user_name TEXT, action TEXT NOT NULL, detail TEXT, ip TEXT);
CREATE TABLE IF NOT EXISTS status_log(id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE, status TEXT, at INTEGER NOT NULL, user_id INTEGER, user_name TEXT);
CREATE TABLE IF NOT EXISTS comments(id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE, user_id INTEGER, user_name TEXT, role TEXT, text TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS odometer(id INTEGER PRIMARY KEY, driver_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL, value INTEGER, photo TEXT, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS i_odo_driver ON odometer(driver_id); CREATE INDEX IF NOT EXISTS i_odo_order ON odometer(order_id);`);

// Міграції: нові стовпці додаються до наявної бази, дані не змінюються.
function addCols(table, defs) {
  const have = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  for (const [c, t] of Object.entries(defs)) if (!have.includes(c)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${c} ${t}`);
}
addCols('orders', { load_phone: 'TEXT', unload_phone: 'TEXT', client: 'TEXT', client_phone: 'TEXT', price: 'REAL', paid: 'INTEGER NOT NULL DEFAULT 0', load_at: 'INTEGER', unload_at: 'INTEGER' });
addCols('photos', { kind: "TEXT NOT NULL DEFAULT 'other'" });
addCols('users', { active: 'INTEGER NOT NULL DEFAULT 1' });
db.exec(`CREATE INDEX IF NOT EXISTS i_orders_driver ON orders(driver_id); CREATE INDEX IF NOT EXISTS i_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS i_photos_order ON photos(order_id); CREATE INDEX IF NOT EXISTS i_slog_order ON status_log(order_id); CREATE INDEX IF NOT EXISTS i_comments_order ON comments(order_id);`);
// Для рейсів, створених до появи історії, записуємо поточний статус як перший запис історії.
if (!hadStatusLog) db.exec("INSERT INTO status_log(order_id,status,at,user_name) SELECT id,status,status_at,'' FROM orders WHERE status IS NOT NULL AND status_at IS NOT NULL");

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
const query = (req) => new URL(req.url, 'http://x').searchParams;
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const fmtDate = (t) => (t ? new Date(t).toLocaleString('uk-UA', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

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
  const r = db.prepare('SELECT u.id,u.login,u.name,u.role,s.expires FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND u.active=1').get(sha(t));
  if (!r || r.expires < Date.now()) return null; return r;
}
const tries = new Map(); // простий захист від підбору пароля
function throttled(ip) { const now = Date.now(), a = (tries.get(ip) || []).filter((t) => now - t < 15 * 60e3); tries.set(ip, a); return a.length >= 8; }

// ---------- Рейси ----------
const Q = {
  photos: db.prepare('SELECT id,at,kind FROM photos WHERE order_id=? ORDER BY at'),
  comments: db.prepare('SELECT id,user_name AS user,role,text,at FROM comments WHERE order_id=? ORDER BY at'),
  history: db.prepare('SELECT status,at,user_name AS user FROM status_log WHERE order_id=? ORDER BY at,id'),
  odo: db.prepare('SELECT id,value,photo,at FROM odometer WHERE order_id=? ORDER BY at,id'),
};
const orderRow = (o) => ({
  id: o.id, num: o.num, from: o.from_pt, to: o.to_pt, cargo: o.cargo, loadPhone: o.load_phone, unloadPhone: o.unload_phone,
  client: o.client, clientPhone: o.client_phone, price: o.price, paid: !!o.paid, loadAt: o.load_at, unloadAt: o.unload_at,
  driverId: o.driver_id, driver: o.driver, status: o.status, statusAt: o.status_at, created: o.created,
  photos: Q.photos.all(o.id), comments: Q.comments.all(o.id), history: Q.history.all(o.id), odo: Q.odo.all(o.id),
});
const SEL = 'SELECT o.*, u.name AS driver FROM orders o JOIN users u ON u.id=o.driver_id';

const phone = (v) => { v = str(v, 25); return /^[+0-9()\-\s]{5,25}$/.test(v) ? v : (v ? null : ''); };
const taken = (num, except) => db.prepare('SELECT 1 FROM orders WHERE num=? AND id<>?').get(num, except || 0);
const nextNum = () => { let n = db.prepare('SELECT COUNT(*) AS n FROM orders').get().n + 4821, num; do { num = 'ZM-' + n++; } while (taken(num)); return num; };
const PHONE_ERR = 'Телефон має містити лише цифри, +, дужки, пробіли або дефіси (від 5 символів).';
const ts = (v) => { if (v === '' || v == null) return null; const n = +v; return Number.isFinite(n) && n > 946684800000 && n < 4102444800000 ? Math.round(n) : undefined; };

// Перевірка полів рейсу (для створення й редагування). keepDriver дозволяє залишити заблокованого водія на старому рейсі.
function orderInput(b, id, keepDriver) {
  const o = { num: str(b.num, 40), from: str(b.from, 120), to: str(b.to, 120), cargo: str(b.cargo, 200), client: str(b.client, 120),
    clientPhone: phone(b.clientPhone), loadPhone: phone(b.loadPhone), unloadPhone: phone(b.unloadPhone), loadAt: ts(b.loadAt), unloadAt: ts(b.unloadAt), paid: b.paid ? 1 : 0 };
  if (!o.from || !o.to) return { error: 'Вкажіть, звідки і куди.' };
  const d = db.prepare("SELECT id,name FROM users WHERE id=? AND role='driver' AND (active=1 OR id=?)").get(+b.driverId || 0, keepDriver || 0);
  if (!d) return { error: 'Оберіть водія.' };
  if ([o.clientPhone, o.loadPhone, o.unloadPhone].includes(null)) return { error: PHONE_ERR };
  if (o.loadAt === undefined || o.unloadAt === undefined) return { error: 'Некоректна дата.' };
  if (o.loadAt && o.unloadAt && o.unloadAt < o.loadAt) return { error: 'Розвантаження не може бути раніше за завантаження.' };
  const p = String(b.price ?? '').replace(/\s/g, '').replace(',', '.');
  o.price = p === '' ? null : +p;
  if (o.price !== null && !(Number.isFinite(o.price) && o.price >= 0 && o.price < 1e9)) return { error: 'Некоректна ставка.' };
  if (o.price !== null) o.price = Math.round(o.price * 100) / 100;
  if (o.num && taken(o.num, id)) return { error: 'Заявка з таким номером уже є.', code: 409 };
  o.driverId = d.id; o.driver = d.name;
  return { o };
}

function setStatus(orderId, status, me) {
  const at = Date.now();
  db.prepare('UPDATE orders SET status=?,status_at=? WHERE id=?').run(status, at, orderId);
  db.prepare('INSERT INTO status_log(order_id,status,at,user_id,user_name) VALUES(?,?,?,?,?)').run(orderId, status, at, me.id, me.name);
}

const routes = [];
const R = (m, re, role, fn) => routes.push({ m, re: new RegExp('^' + re + '$'), role, fn });

R('POST', '/api/login', null, async (req, res) => {
  const ip = ipOf(req), b = await readJson(req);
  if (throttled(ip)) { log(req, null, 'login_blocked', ''); return send(res, 429, { error: 'Забагато спроб. Спробуйте за 15 хвилин.' }); }
  const u = db.prepare('SELECT * FROM users WHERE login=?').get(str(b.login, 60).toLowerCase());
  const ok = u && check(String(b.password || ''), u.pass) && (!b.role || b.role === u.role);
  if (!ok) { tries.get(ip).push(Date.now()); log(req, null, 'login_fail', 'логін: ' + str(b.login, 60)); return send(res, 401, { error: 'Невірний логін, пароль або тип входу.' }); }
  if (!u.active) { log(req, null, 'login_fail', 'заблокований: ' + u.login); return send(res, 403, { error: 'Обліковий запис заблоковано. Зверніться до логіста.' }); }
  const t = crypto.randomBytes(32).toString('hex'), exp = Date.now() + 14 * 864e5;
  db.prepare('DELETE FROM sessions WHERE expires<?').run(Date.now());
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(sha(t), u.id, exp);
  log(req, u, 'login', '');
  send(res, 200, { id: u.id, name: u.name, role: u.role }, { 'Set-Cookie': `sid=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${14 * 86400}${SECURE ? '; Secure' : ''}` });
});
R('POST', '/api/logout', 'any', async (req, res, me) => {
  log(req, me, 'logout', '');
  db.prepare('DELETE FROM sessions WHERE token=?').run(sha(cookie(req, 'sid')));
  send(res, 200, {}, { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
});
// Прийом заявок із Google Форми (через Apps Script). Працює лише якщо задано INTAKE_TOKEN.
R('POST', '/api/intake', null, async (req, res) => {
  const tok = process.env.INTAKE_TOKEN || '', got = String(req.headers['x-intake-token'] || '');
  const A = Buffer.from(tok), B = Buffer.from(got);
  if (!tok || A.length !== B.length || !crypto.timingSafeEqual(A, B)) { log(req, null, 'intake_denied', ''); return send(res, 401, { error: 'Невірний токен' }); }
  const b = await readJson(req), from = str(b.from, 120), to = str(b.to, 120), key = str(b.driver, 80).toLowerCase();
  const d = key && db.prepare("SELECT id,name FROM users WHERE role='driver' AND active=1 AND (login=? OR lower(name)=?)").get(key, key);
  if (!from || !to) return send(res, 400, { error: 'Вкажіть, звідки і куди.' });
  if (!d) return send(res, 400, { error: 'Водія «' + key + '» не знайдено (потрібен логін або ім’я як у системі).' });
  const lp = phone(b.loadPhone), up = phone(b.unloadPhone);
  if (lp === null || up === null) return send(res, 400, { error: PHONE_ERR });
  let num = str(b.num, 40);
  if (num && taken(num)) return send(res, 409, { error: 'Заявка з таким номером уже є.' });
  if (!num) num = nextNum();
  db.prepare('INSERT INTO orders(num,from_pt,to_pt,cargo,driver_id,created,load_phone,unload_phone) VALUES(?,?,?,?,?,?,?,?)').run(num, from, to, str(b.cargo, 200), d.id, Date.now(), lp, up);
  log(req, null, 'intake', `${num}: ${from} → ${to}, водій ${d.name} (Google Форма)`);
  send(res, 201, { num });
});
R('GET', '/api/me', 'any', async (req, res, me) => send(res, 200, { id: me.id, name: me.name, role: me.role }));

// Активні рейси (за замовчуванням) або архів завершених (?archive=1, останні 500).
R('GET', '/api/orders', 'any', async (req, res, me) => {
  const archive = query(req).get('archive') === '1', drv = me.role === 'driver';
  const where = (archive ? "o.status='done'" : "(o.status IS NULL OR o.status<>'done')") + (drv ? ' AND o.driver_id=?' : '');
  const order = archive ? ' ORDER BY o.status_at DESC LIMIT 500' : ' ORDER BY o.created';
  const rows = db.prepare(SEL + ' WHERE ' + where + order).all(...(drv ? [me.id] : []));
  send(res, 200, rows.map(orderRow));
});
R('POST', '/api/orders', 'logist', async (req, res, me) => {
  const { o, error, code } = orderInput(await readJson(req));
  if (error) return send(res, code || 400, { error });
  const num = o.num || nextNum();
  db.prepare('INSERT INTO orders(num,from_pt,to_pt,cargo,driver_id,created,load_phone,unload_phone,client,client_phone,price,paid,load_at,unload_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(num, o.from, o.to, o.cargo, o.driverId, Date.now(), o.loadPhone, o.unloadPhone, o.client, o.clientPhone, o.price, o.paid, o.loadAt, o.unloadAt);
  log(req, me, 'order_create', `${num}: ${o.from} → ${o.to}, водій ${o.driver}`);
  send(res, 201, { num });
});
R('PUT', '/api/orders/(\\d+)', 'logist', async (req, res, me, m) => {
  const b = await readJson(req), old = db.prepare(SEL + ' WHERE o.id=?').get(+m[1]);
  if (!old) return send(res, 404, { error: 'Рейс не знайдено.' });
  if (!str(b.num, 40)) return send(res, 400, { error: 'Номер заявки не може бути порожнім.' });
  const { o, error, code } = orderInput(b, old.id, old.driver_id);
  if (error) return send(res, code || 400, { error });
  db.prepare('UPDATE orders SET num=?,from_pt=?,to_pt=?,cargo=?,driver_id=?,load_phone=?,unload_phone=?,client=?,client_phone=?,price=?,paid=?,load_at=?,unload_at=? WHERE id=?')
    .run(o.num, o.from, o.to, o.cargo, o.driverId, o.loadPhone, o.unloadPhone, o.client, o.clientPhone, o.price, o.paid, o.loadAt, o.unloadAt, old.id);
  // У журнал — лише змінені поля
  const show = (v) => (v === null || v === '' || v === undefined ? '—' : v);
  const diff = [['num', 'номер', o.num], ['from_pt', 'звідки', o.from], ['to_pt', 'куди', o.to], ['cargo', 'вантаж', o.cargo], ['driver', 'водій', o.driver],
    ['load_phone', 'тел. завант.', o.loadPhone], ['unload_phone', 'тел. розвант.', o.unloadPhone], ['client', 'клієнт', o.client], ['client_phone', 'тел. клієнта', o.clientPhone],
    ['price', 'ставка', o.price], ['paid', 'оплачено', o.paid], ['load_at', 'план завант.', o.loadAt], ['unload_at', 'план розвант.', o.unloadAt]]
    .filter(([k, , v]) => show(old[k] ?? (k === 'paid' ? 0 : null)) !== show(v))
    .map(([k, lab, v]) => (k.endsWith('_at') ? `${lab}: ${fmtDate(v) || '—'}` : k === 'paid' ? `${lab}: ${v ? 'так' : 'ні'}` : `${lab}: ${show(v)}`));
  log(req, me, 'order_edit', `${old.num}: ${diff.join('; ') || 'без змін'}`);
  send(res, 200, {});
});
R('DELETE', '/api/orders/(\\d+)', 'logist', async (req, res, me, m) => {
  const o0 = db.prepare('SELECT num FROM orders WHERE id=?').get(+m[1]); if (o0) log(req, me, 'order_delete', o0.num);
  for (const p of db.prepare('SELECT id FROM photos WHERE order_id=?').all(+m[1])) fs.rm(path.join(DATA, 'photos', p.id + '.jpg'), () => {});
  db.prepare('DELETE FROM orders WHERE id=?').run(+m[1]); send(res, 200, {});
});
// Логіст бачить усі рейси, водій — лише свої
const mine = (me, id) => (me.role === 'logist' ? db.prepare('SELECT * FROM orders WHERE id=?').get(id) : db.prepare('SELECT * FROM orders WHERE id=? AND driver_id=?').get(id, me.id));
// Статус міняє водій або логіст (за водія). Логіст також може повернути «Не розпочато» (status: '').
R('POST', '/api/orders/(\\d+)/status', 'any', async (req, res, me, m) => {
  const b = await readJson(req), o = mine(me, +m[1]);
  const reset = b.status === '' && me.role === 'logist';
  if (!o || !(STATUSES.includes(b.status) || reset)) return send(res, 400, { error: 'Некоректний запит.' });
  if ((o.status || '') === (b.status || '')) return send(res, 200, {});
  setStatus(o.id, reset ? null : b.status, me);
  log(req, me, 'status', `${o.num}: ${reset ? 'Не розпочато' : LABEL[b.status]}${me.role === 'logist' ? ' (логіст)' : ''}`);
  send(res, 200, {});
});
R('POST', '/api/orders/(\\d+)/comments', 'any', async (req, res, me, m) => {
  const b = await readJson(req), o = mine(me, +m[1]); if (!o) return send(res, 404, { error: 'Рейс не знайдено.' });
  const text = str(b.text, 1000); if (!text) return send(res, 400, { error: 'Порожній коментар.' });
  db.prepare('INSERT INTO comments(order_id,user_id,user_name,role,text,at) VALUES(?,?,?,?,?,?)').run(o.id, me.id, me.name, me.role, text, Date.now());
  log(req, me, 'comment', `${o.num}: ${text.slice(0, 80)}`);
  send(res, 201, {});
});
R('POST', '/api/orders/(\\d+)/photos', 'driver', async (req, res, me, m) => {
  const o = mine(me, +m[1]); if (!o) return send(res, 404, { error: 'Рейс не знайдено.' });
  const kind = KINDS[query(req).get('kind')] ? query(req).get('kind') : 'other';
  const buf = await readBody(req, 8e6);
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return send(res, 400, { error: 'Потрібне фото у форматі JPEG.' });
  const id = crypto.randomUUID(); fs.writeFileSync(path.join(DATA, 'photos', id + '.jpg'), buf);
  db.prepare('INSERT INTO photos(id,order_id,at,kind) VALUES(?,?,?,?)').run(id, o.id, Date.now(), kind); log(req, me, 'photo_add', `${o.num} (${KINDS[kind]})`); send(res, 201, { id });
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

// ---------- Одометр ----------
// Водій надсилає показник: цифру (?value=), фото (тіло запиту, JPEG) або обидва; ?order= — рейс, до якого він належить.
const km = (v) => Number(v).toLocaleString('uk-UA') + ' км';
R('POST', '/api/odometer', 'driver', async (req, res, me) => {
  const q = query(req), raw = String(q.get('value') || '').replace(/[\s ]/g, '');
  const value = raw === '' ? null : /^\d{1,7}$/.test(raw) ? +raw : NaN;
  if (Number.isNaN(value)) return send(res, 400, { error: 'Показник одометра — ціле число кілометрів (до 7 цифр).' });
  let order = null;
  if (q.get('order')) { order = mine(me, +q.get('order')); if (!order) return send(res, 404, { error: 'Рейс не знайдено.' }); }
  const buf = await readBody(req, 8e6);
  if (buf.length && (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8)) return send(res, 400, { error: 'Потрібне фото у форматі JPEG.' });
  if (value === null && !buf.length) return send(res, 400, { error: 'Вкажіть показник або додайте фото одометра.' });
  const prev = db.prepare('SELECT value FROM odometer WHERE driver_id=? AND value IS NOT NULL ORDER BY id DESC LIMIT 1').get(me.id);
  let photo = null;
  if (buf.length) { photo = crypto.randomUUID(); fs.writeFileSync(path.join(DATA, 'photos', photo + '.jpg'), buf); }
  db.prepare('INSERT INTO odometer(driver_id,order_id,value,photo,at) VALUES(?,?,?,?,?)').run(me.id, order ? order.id : null, value, photo, Date.now());
  log(req, me, 'odometer', [value !== null ? km(value) : 'лише фото', photo && value !== null ? '+ фото' : '', order ? '(' + order.num + ')' : ''].filter(Boolean).join(' '));
  send(res, 201, { warn: prev && value !== null && value < prev.value ? `Показник менший за попередній (${km(prev.value)}). Перевірте, чи немає помилки.` : '' });
});
// Історія показників: логіст — будь-якого водія (?driver=), водій — лише свої.
R('GET', '/api/odometer', 'any', async (req, res, me) => {
  const q = query(req), drv = me.role === 'driver' ? me.id : +q.get('driver') || 0, lim = Math.min(Math.max(+q.get('limit') || 20, 1), 200);
  const rows = db.prepare('SELECT d.id,d.driver_id AS driverId,d.value,d.photo,d.at,o.num FROM odometer d LEFT JOIN orders o ON o.id=d.order_id' + (drv ? ' WHERE d.driver_id=?' : '') + ' ORDER BY d.id DESC LIMIT ?').all(...(drv ? [drv, lim] : [lim]));
  send(res, 200, rows);
});
// Останній показник кожного водія (для колонок логіста): останній запис і останнє число.
R('GET', '/api/odometer/last', 'logist', async (req, res) => {
  const last = db.prepare('SELECT d.driver_id AS driverId,d.value,d.photo,d.at,o.num FROM odometer d LEFT JOIN orders o ON o.id=d.order_id WHERE d.id IN (SELECT MAX(id) FROM odometer GROUP BY driver_id)').all();
  const num = db.prepare('SELECT driver_id AS driverId,value,at FROM odometer WHERE id IN (SELECT MAX(id) FROM odometer WHERE value IS NOT NULL GROUP BY driver_id)').all();
  send(res, 200, last.map((r) => { const n = num.find((x) => x.driverId === r.driverId); return { ...r, lastValue: n ? n.value : null, lastValueAt: n ? n.at : null }; }));
});
R('DELETE', '/api/odometer/(\\d+)', 'any', async (req, res, me, m) => {
  const r = db.prepare('SELECT * FROM odometer WHERE id=?').get(+m[1]);
  if (!r || (me.role === 'driver' && r.driver_id !== me.id)) return send(res, 404, { error: 'Показник не знайдено.' });
  db.prepare('DELETE FROM odometer WHERE id=?').run(r.id);
  if (r.photo) fs.rm(path.join(DATA, 'photos', r.photo + '.jpg'), () => {});
  log(req, me, 'odometer_del', r.value !== null ? km(r.value) : 'фото');
  send(res, 200, {});
});
R('GET', '/odometer/([0-9a-f-]{36})', 'any', async (req, res, me, m) => {
  const r = db.prepare('SELECT * FROM odometer WHERE photo=?').get(m[1]);
  if (!r || (me.role === 'driver' && r.driver_id !== me.id)) return send(res, 404, { error: 'Не знайдено' });
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
  fs.createReadStream(path.join(DATA, 'photos', m[1] + '.jpg')).pipe(res);
});

// ---------- Користувачі ----------
R('GET', '/api/users', 'logist', async (req, res) => send(res, 200, db.prepare('SELECT id,login,name,role,active FROM users ORDER BY role,active DESC,name').all().map((u) => ({ ...u, active: !!u.active }))));
R('POST', '/api/users', 'logist', async (req, res, me) => {
  const b = await readJson(req), login = str(b.login, 60).toLowerCase(), name = str(b.name, 80), role = b.role === 'logist' ? 'logist' : 'driver';
  if (!/^[a-z0-9._-]{3,}$/.test(login) || !name || String(b.password || '').length < 8) return send(res, 400, { error: 'Логін (латиницею, від 3 символів), ім’я та пароль від 8 символів обов’язкові.' });
  if (db.prepare('SELECT 1 FROM users WHERE login=?').get(login)) return send(res, 409, { error: 'Такий логін уже існує.' });
  db.prepare('INSERT INTO users(login,name,role,pass) VALUES(?,?,?,?)').run(login, name, role, hash(String(b.password))); log(req, me, 'user_create', `${login} (${role})`); send(res, 201, {});
});
const lastLogist = (u) => u.role === 'logist' && db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='logist' AND active=1 AND id<>?").get(u.id).n === 0;
// Зміна імені, новий пароль, блокування/розблокування. Новий пароль і блокування завершують усі сесії користувача.
R('PUT', '/api/users/(\\d+)', 'logist', async (req, res, me, m) => {
  const b = await readJson(req), u = db.prepare('SELECT * FROM users WHERE id=?').get(+m[1]);
  if (!u) return send(res, 404, { error: 'Користувача не знайдено.' });
  if ('name' in b) {
    const name = str(b.name, 80); if (!name) return send(res, 400, { error: 'Ім’я не може бути порожнім.' });
    if (name !== u.name) { db.prepare('UPDATE users SET name=? WHERE id=?').run(name, u.id); log(req, me, 'user_edit', `${u.login}: ім’я «${u.name}» → «${name}»`); }
  }
  if ('password' in b) {
    const p = String(b.password || ''); if (p.length < 8) return send(res, 400, { error: 'Пароль від 8 символів.' });
    db.prepare('UPDATE users SET pass=? WHERE id=?').run(hash(p), u.id);
    if (u.id !== me.id) db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    log(req, me, 'user_password', u.login);
  }
  if ('active' in b && !!b.active !== !!u.active) {
    if (!b.active && u.id === me.id) return send(res, 400, { error: 'Не можна заблокувати самого себе.' });
    if (!b.active && lastLogist(u)) return send(res, 400, { error: 'Це останній активний логіст.' });
    db.prepare('UPDATE users SET active=? WHERE id=?').run(b.active ? 1 : 0, u.id);
    if (!b.active) db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    log(req, me, b.active ? 'user_unblock' : 'user_block', u.login);
  }
  send(res, 200, {});
});
R('DELETE', '/api/users/(\\d+)', 'logist', async (req, res, me, m) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(+m[1]);
  if (!u) return send(res, 404, { error: 'Користувача не знайдено.' });
  if (u.id === me.id) return send(res, 400, { error: 'Не можна видалити самого себе.' });
  if (lastLogist(u)) return send(res, 400, { error: 'Це останній активний логіст.' });
  const n = db.prepare('SELECT COUNT(*) AS n FROM orders WHERE driver_id=?').get(u.id).n;
  if (n) return send(res, 409, { error: `У водія є рейси (${n}), тому його не можна видалити — заблокуйте замість цього.` });
  for (const r of db.prepare('SELECT photo FROM odometer WHERE driver_id=? AND photo IS NOT NULL').all(u.id)) fs.rm(path.join(DATA, 'photos', r.photo + '.jpg'), () => {});
  db.prepare('DELETE FROM users WHERE id=?').run(u.id);
  log(req, me, 'user_delete', `${u.login} (${u.name})`);
  send(res, 200, {});
});

// ---------- Звіт ----------
// Рейси за період: дата = план завантаження, а якщо її немає — дата створення.
function reportRows(req) {
  const q = query(req), from = ts(q.get('from')) || 0, to = ts(q.get('to')) || 4102444800000;
  const rows = db.prepare(SEL + ' WHERE COALESCE(o.load_at,o.created) BETWEEN ? AND ? ORDER BY COALESCE(o.load_at,o.created)').all(from, to);
  const first = db.prepare("SELECT MIN(at) AS t FROM status_log WHERE order_id=? AND status IS NOT NULL"), done = db.prepare("SELECT MAX(at) AS t FROM status_log WHERE order_id=? AND status='done'");
  return rows.map((o) => ({ ...o, started: first.get(o.id).t, finished: o.status === 'done' ? done.get(o.id).t || o.status_at : null }));
}
R('GET', '/api/report', 'logist', async (req, res) => {
  const rows = reportRows(req), by = new Map();
  const blank = (id, name) => ({ id, name, total: 0, done: 0, inWork: 0, notStarted: 0, sum: 0, paid: 0, unpaid: 0, hours: [] });
  const total = blank(0, 'Усього');
  for (const o of rows) {
    if (!by.has(o.driver_id)) by.set(o.driver_id, blank(o.driver_id, o.driver));
    for (const r of [by.get(o.driver_id), total]) {
      r.total++; if (o.status === 'done') r.done++; else if (o.status) r.inWork++; else r.notStarted++;
      if (o.price) { r.sum += o.price; if (o.paid) r.paid += o.price; else r.unpaid += o.price; }
      if (o.started && o.finished && o.finished > o.started) r.hours.push((o.finished - o.started) / 36e5);
    }
  }
  const out = (r) => { const { hours, ...x } = r; return { ...x, avgHours: hours.length ? Math.round((hours.reduce((a, b) => a + b, 0) / hours.length) * 10) / 10 : null }; };
  send(res, 200, { drivers: [...by.values()].sort((a, b) => b.total - a.total).map(out), total: out(total) });
});
const csvCell = (v) => { v = String(v ?? ''); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
R('GET', '/api/report\\.csv', 'logist', async (req, res) => {
  const head = ['Номер', 'Дата', 'Клієнт', 'Телефон клієнта', 'Звідки', 'Куди', 'Вантаж', 'Водій', 'Статус', 'План завантаження', 'План розвантаження', 'Почато', 'Завершено', 'Ставка', 'Оплачено'];
  const lines = reportRows(req).map((o) => [o.num, fmtDate(o.load_at || o.created), o.client, o.client_phone, o.from_pt, o.to_pt, o.cargo, o.driver, o.status ? LABEL[o.status] : 'Не розпочато',
    fmtDate(o.load_at), fmtDate(o.unload_at), fmtDate(o.started), fmtDate(o.finished), o.price == null ? '' : String(o.price).replace('.', ','), o.paid ? 'так' : 'ні'].map(csvCell).join(';'));
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="report.csv"' });
  res.end('﻿' + head.map(csvCell).join(';') + '\n' + lines.join('\n'));
});

R('GET', '/api/audit', 'logist', async (req, res) => send(res, 200, db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 300').all()));
R('GET', '/api/audit\\.csv', 'logist', async (req, res) => {
  const rows = db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 20000').all();
  const out = '﻿' + 'Час,Користувач,Дія,Деталі,IP\n' + rows.map((r) => [new Date(r.at).toISOString(), r.user_name, r.action, r.detail, r.ip].map(csvCell).join(',')).join('\n');
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="audit.csv"' }); res.end(out);
});

const PUB = path.join(__dirname, 'public');
const DAY = 'public, max-age=86400';
const STATIC = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml', DAY], '/favicon.ico': ['favicon-32.png', 'image/png', DAY], '/favicon-32.png': ['favicon-32.png', 'image/png', DAY], '/icon-180.png': ['icon-180.png', 'image/png', DAY] };
http.createServer(async (req, res) => {
  res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'");
  try {
    const url = new URL(req.url, 'http://x'), p = url.pathname;
    if (req.method === 'GET' && !p.startsWith('/api/') && !p.startsWith('/photos/') && !p.startsWith('/odometer/')) {
      const f = STATIC[p]; if (!f) return send(res, 404, { error: 'Не знайдено' });
      res.writeHead(200, { 'Content-Type': f[1], 'Cache-Control': f[2] || 'no-cache' }); return res.end(fs.readFileSync(path.join(PUB, f[0])));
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
