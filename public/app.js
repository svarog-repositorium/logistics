'use strict';
const L = { load: 'Завантаження', road: 'В дорозі', unload: 'Розвантаження', done: 'Завершене' };
const $ = (i) => document.getElementById(i);
const el = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
let me = null, orders = [], role = 'driver', armed = null, busy = {}, timer = null, mt, editing = null;

function say(t, err) { const m = $('msg'); m.textContent = t || ''; m.className = 'msg' + (err ? ' err' : ''); clearTimeout(mt); if (t) mt = setTimeout(() => { m.textContent = ''; }, 6000); }
async function api(method, url, body, raw) {
  const r = await fetch(url, { method, headers: { 'X-Requested-With': 'fetch', ...(raw ? {} : { 'Content-Type': 'application/json' }) }, body: raw ? body : body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && me) { me = null; show(); }
  if (!r.ok) throw new Error(j.error || 'Помилка запиту');
  return j;
}
const fmt = (t) => new Date(t).toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function show() {
  $('login').hidden = !!me; $('app').hidden = !me; clearInterval(timer);
  if (!me) return;
  const lg = me.role === 'logist';
  $('h1').textContent = lg ? 'Рейси: логіст' : 'Мої рейси';
  $('sub').textContent = lg ? me.name : 'Привіт, ' + me.name + '. Оберіть статус і додайте фото.';
  $('ltabs').hidden = !lg; $('oform').hidden = !lg;
  load(); timer = setInterval(() => { if (!document.hidden && !Object.keys(busy).length && !editing) load(true); }, 10000);
  if (lg) loadUsers();
}
async function load(quiet) { try { orders = await api('GET', '/api/orders'); draw(); } catch (e) { if (!quiet) say(e.message, true); } }

const tel = (label, v) => { if (!v) return null; const d = el('div', 'meta', label + ': '), a = el('a', null, v); a.href = 'tel:' + v.replace(/[^+0-9]/g, ''); a.style.color = 'inherit'; d.append(a); return d; };
function card(o) {
  const dr = me.role === 'driver', c = el('section', 'order'); if (o.status) c.dataset.s = o.status;
  const top = el('div', 'top'); top.append(el('span', 'num', o.num), el('span', 'badge', o.status ? L[o.status] : 'Не розпочато')); c.append(top);
  c.append(el('div', 'route', o.from + ' → ' + o.to), el('div', 'meta', [o.cargo, !dr && 'Водій: ' + o.driver].filter(Boolean).join(' · ')));
  [tel('Завантаження', o.loadPhone), tel('Розвантаження', o.unloadPhone)].forEach((x) => x && c.append(x));
  if (dr) {
    const b = el('div', 'btns');
    for (const k of Object.keys(L)) { const x = el('button', null, L[k]); x.type = 'button'; x.dataset.k = k; x.setAttribute('aria-pressed', o.status === k); x.onclick = async () => { if (o.status === k) return; try { await api('POST', `/api/orders/${o.id}/status`, { status: k }); load(); } catch (e) { say(e.message, true); } }; b.append(x); }
    c.append(b);
  }
  c.append(el('div', 'time', o.statusAt ? 'Оновлено: ' + fmt(o.statusAt) : ''));
  const ph = el('div', 'photos');
  o.photos.forEach((p, i) => {
    const w = el('div', 'th'), im = el('img'); im.src = '/photos/' + p.id; im.alt = `Фото ${i + 1} до ${o.num}`; im.onclick = () => { $('big').src = im.src; $('ov').classList.add('on'); }; w.append(im);
    if (dr) { const x = el('button', 'x', '×'); x.type = 'button'; x.setAttribute('aria-label', 'Видалити фото'); x.onclick = async () => { try { await api('DELETE', '/api/photos/' + p.id); load(); } catch (e) { say(e.message, true); } }; w.append(x); }
    ph.append(w);
  });
  if (dr) {
    if (busy[o.id]) ph.append(el('span', 'meta', 'Завантаження фото…'));
    else { const a = el('label', 'add', '+ Фото'), i = el('input'); i.type = 'file'; i.accept = 'image/*'; i.multiple = true; i.onchange = () => upload(o.id, i.files); a.append(i); ph.append(a); }
  } else if (!o.photos.length) ph.append(el('span', 'meta', 'Фото ще немає'));
  c.append(ph);
  if (!dr) {
    if (editing === o.id) {
      const f = el('div', 'panel'), mk = (lab, val) => { const l = el('label', null, lab), i = el('input'); i.value = val || ''; l.append(i); f.append(l); return i; };
      const n = mk('Номер заявки', o.num), lp = mk('Телефон завантаження', o.loadPhone), up = mk('Телефон розвантаження', o.unloadPhone);
      const ok = el('button', 'go', 'Зберегти'); ok.type = 'button';
      ok.onclick = async () => { try { await api('PUT', '/api/orders/' + o.id, { num: n.value, loadPhone: lp.value, unloadPhone: up.value }); editing = null; say('Збережено.'); load(); } catch (e) { say(e.message, true); } };
      const no = el('button', 'del', 'Скасувати'); no.type = 'button'; no.onclick = () => { editing = null; draw(); };
      f.append(ok, no); c.append(f);
    } else { const ed = el('button', 'del', 'Змінити номер і телефони'); ed.type = 'button'; ed.style.marginRight = '8px'; ed.onclick = () => { editing = o.id; armed = null; draw(); }; c.append(ed); }
    const d = el('button', 'del', armed === o.id ? 'Точно видалити?' : 'Видалити рейс'); d.type = 'button'; if (armed === o.id) d.dataset.a = 1; d.onclick = async () => { if (armed !== o.id) { armed = o.id; draw(); return; } armed = null; try { await api('DELETE', '/api/orders/' + o.id); load(); } catch (e) { say(e.message, true); } }; c.append(d); }
  return c;
}
function draw() {
  const box = $('list'); box.innerHTML = '';
  const act = orders.filter((o) => o.status !== 'done'), fin = orders.filter((o) => o.status === 'done');
  if (!orders.length) box.append(el('p', 'meta', me.role === 'driver' ? 'Для вас поки немає рейсів.' : 'Рейсів ще немає. Додайте перший вище.'));
  act.forEach((o) => box.append(card(o)));
  if (fin.length) { box.append(el('h2', 'sep', 'Завершені')); fin.forEach((o) => box.append(card(o))); }
}
function shrink(f) {
  return new Promise((ok) => { const u = URL.createObjectURL(f), im = new Image(); im.onerror = () => ok(null); im.onload = () => { const k = Math.min(1, 1600 / Math.max(im.width, im.height)), c = document.createElement('canvas'); c.width = Math.round(im.width * k); c.height = Math.round(im.height * k); c.getContext('2d').drawImage(im, 0, 0, c.width, c.height); URL.revokeObjectURL(u); c.toBlob(ok, 'image/jpeg', 0.8); }; im.src = u; });
}
async function upload(id, files) {
  busy[id] = 1; draw();
  for (const f of files) { const b = await shrink(f); if (!b) { say('Не вдалося прочитати фото.', true); continue; } try { await api('POST', `/api/orders/${id}/photos`, b, true); } catch (e) { say(e.message, true); } }
  delete busy[id]; load();
}
async function loadUsers() {
  try {
    const us = await api('GET', '/api/users'), s = $('f-driver'); s.innerHTML = '';
    us.filter((u) => u.role === 'driver').forEach((u) => { const o = el('option', null, u.name); o.value = u.id; s.append(o); });
    const b = $('ulist'); b.innerHTML = ''; us.forEach((u) => { const p = el('div', 'panel'); p.append(el('strong', null, u.name), el('div', 'meta', (u.role === 'driver' ? 'Водій' : 'Логіст') + ' · ' + u.login)); b.append(p); });
  } catch (e) { say(e.message, true); }
}

$('rtabs').onclick = (e) => { if (!e.target.dataset.r) return; role = e.target.dataset.r; [...$('rtabs').children].forEach((b) => b.setAttribute('aria-pressed', b.dataset.r === role)); };
const AUD = { login: 'Вхід', logout: 'Вихід', login_fail: 'Невдалий вхід', login_blocked: 'Вхід заблоковано (забагато спроб)', status: 'Зміна статусу', photo_add: 'Додано фото', photo_del: 'Видалено фото', order_create: 'Видано рейс', order_delete: 'Видалено рейс', order_edit: 'Змінено рейс', intake: 'Заявка з Google Форми', intake_denied: 'Відхилено запит форми (невірний токен)', user_create: 'Створено користувача' };
async function loadAudit() {
  try {
    const rows = await api('GET', '/api/audit'), b = $('alist'); b.innerHTML = '';
    if (!rows.length) b.append(el('p', 'meta', 'Подій ще немає.'));
    rows.forEach((r) => { const p = el('div', 'panel'); p.append(el('strong', null, AUD[r.action] || r.action), el('div', 'meta', [fmt(r.at), r.user_name || 'невідомо', r.detail, r.ip].filter(Boolean).join(' · '))); b.append(p); });
  } catch (e) { say(e.message, true); }
}
$('ltabs').onclick = (e) => { const t = e.target.dataset.t; if (!t) return; [...$('ltabs').children].forEach((b) => b.setAttribute('aria-pressed', b.dataset.t === t)); $('p-orders').hidden = t !== 'orders'; $('p-users').hidden = t !== 'users'; $('p-audit').hidden = t !== 'audit'; if (t === 'audit') loadAudit(); };
async function doLogin() { try { me = await api('POST', '/api/login', { login: $('l-login').value, password: $('l-pass').value, role }); $('l-pass').value = ''; say(''); show(); } catch (e) { say(e.message, true); } }
$('l-go').onclick = doLogin; $('l-pass').onkeydown = (e) => { if (e.key === 'Enter') doLogin(); };
$('out').onclick = async () => { try { await api('POST', '/api/logout'); } catch (e) {} me = null; orders = []; show(); };
$('f-go').onclick = async () => { try { await api('POST', '/api/orders', { num: $('f-num').value, from: $('f-from').value, to: $('f-to').value, cargo: $('f-cargo').value, loadPhone: $('f-lph').value, unloadPhone: $('f-uph').value, driverId: $('f-driver').value }); ['f-num', 'f-from', 'f-to', 'f-cargo', 'f-lph', 'f-uph'].forEach((i) => { $(i).value = ''; }); say('Рейс видано.'); load(); } catch (e) { say(e.message, true); } };
$('u-go').onclick = async () => { try { await api('POST', '/api/users', { name: $('u-name').value, login: $('u-login').value, role: $('u-role').value, password: $('u-pass').value }); ['u-name', 'u-login', 'u-pass'].forEach((i) => { $(i).value = ''; }); say('Користувача створено.'); loadUsers(); } catch (e) { say(e.message, true); } };
$('ovx').onclick = () => $('ov').classList.remove('on'); $('ov').onclick = (e) => { if (e.target.id === 'ov') e.target.classList.remove('on'); };
api('GET', '/api/me').then((u) => { me = u; show(); }).catch(() => { me = null; show(); });
