'use strict';
const L = { load: 'Завантаження', road: 'В дорозі', unload: 'Розвантаження', done: 'Завершене' };
const KINDS = { ttn: 'ТТН', cmr: 'CMR', cargo: 'Вантаж', damage: 'Пошкодження', other: 'Інше' };
const $ = (i) => document.getElementById(i);
const el = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
const btn = (cls, text, onclick) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = onclick; return b; };

let me = null, role = 'driver', timer = null, mt;
let orders = [], archive = null, users = [], view = 'active', tab = 'orders';
let editing = null, armed = null, creating = null; // creating — початкові значення форми нового рейсу або null
const busy = {}, drafts = {}, kindSel = {}, openHist = new Set();
let uEdit = null; // { id, field } — відкрите поле редагування користувача
let odoLast = {}, odoMine = [], odoOpen = false, odoFile = null, odoBusy = false; // одометр
const store = { get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} } };
let layout = store.get('layout') === 'list' ? 'list' : 'cols'; // вигляд активних рейсів у логіста: колонки по водіях або список

function say(t, err) { const m = $('msg'); m.textContent = t || ''; m.className = 'msg' + (err ? ' err' : ''); clearTimeout(mt); if (t) mt = setTimeout(() => { m.textContent = ''; }, 6000); }
async function api(method, url, body, raw) {
  const r = await fetch(url, { method, headers: { 'X-Requested-With': 'fetch', ...(raw ? {} : { 'Content-Type': 'application/json' }) }, body: raw ? body : body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && me) { me = null; show(); }
  if (!r.ok) throw new Error(j.error || 'Помилка запиту');
  return j;
}
const act = (fn) => async () => { try { await fn(); } catch (e) { say(e.message, true); } };
const fmt = (t) => new Date(t).toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const kmf = (v) => Number(v).toLocaleString('uk-UA') + ' км';
const money = (v) => Number(v).toLocaleString('uk-UA', { maximumFractionDigits: 2 }) + ' грн';
const pad = (n) => String(n).padStart(2, '0');
const toLocal = (t) => { if (!t) return ''; const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const toDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromLocal = (v) => (v ? new Date(v).getTime() : '');
const isLg = () => me && me.role === 'logist';
const typing = () => { const a = document.activeElement; return a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.closest('#list,#oform,#ulist,#odo'); };

// ---------- Запізнення ----------
function lateText(o, now = Date.now()) {
  if (o.status === 'done') return '';
  if (o.loadAt && !o.status && now > o.loadAt) return 'Запізнюється на завантаження (план ' + fmt(o.loadAt) + ')';
  if (o.unloadAt && o.status !== 'unload' && now > o.unloadAt) return 'Запізнюється на розвантаження (план ' + fmt(o.unloadAt) + ')';
  return '';
}

// ---------- Завантаження даних ----------
function show() {
  $('login').hidden = !!me; $('app').hidden = !me; clearInterval(timer);
  document.body.classList.toggle('wide', isLg());
  if (!me) return;
  const lg = isLg();
  $('h1').textContent = lg ? 'Рейси: логіст' : 'Мої рейси';
  $('sub').textContent = lg ? me.name : 'Привіт, ' + me.name + '. Оберіть статус і додайте фото.';
  $('ltabs').hidden = !lg; $('new').hidden = !lg; $('filters').hidden = !lg; $('ltog').hidden = !lg; $('odo').hidden = lg;
  odoOpen = false; odoFile = null; if (!lg) loadOdo(); setLayout(layout, true);
  view = 'active'; archive = null; setTab('orders'); setView('active');
  if (lg) loadUsers();
  timer = setInterval(() => { if (document.hidden || view === 'archive' || Object.keys(busy).length || editing || creating || typing()) return; load(true); }, 10000);
}
async function load(quiet) {
  try {
    if (view === 'archive') archive = await api('GET', '/api/orders?archive=1');
    else if (isLg()) { const [o, d] = await Promise.all([api('GET', '/api/orders'), api('GET', '/api/odometer/last')]); orders = o; odoLast = Object.fromEntries(d.map((x) => [x.driverId, x])); }
    else orders = await api('GET', '/api/orders');
    if (tab === 'orders') draw(); if (tab === 'drivers') drawDrivers();
  } catch (e) { if (!quiet) say(e.message, true); }
}
async function loadUsers() {
  try {
    users = await api('GET', '/api/users');
    const fd = $('fd'), cur = fd.value; fd.innerHTML = ''; fd.append(new Option('Усі', ''));
    users.filter((u) => u.role === 'driver').forEach((u) => fd.append(new Option(u.name + (u.active ? '' : ' (заблок.)'), u.id)));
    fd.value = cur;
    drawUsers(); if (tab === 'drivers') drawDrivers();
  } catch (e) { say(e.message, true); }
}

// ---------- Форма рейсу (нового й редагування) ----------
function orderForm(o, submitText, onSubmit, onCancel) {
  const f = el('div', 'panel'), F = {};
  const field = (key, label, val, type, attrs = {}) => { const l = el('label', null, label), i = el('input'); i.value = val ?? ''; if (type) i.type = type; Object.assign(i, attrs); l.append(i); F[key] = i; return l; };
  const row = (...xs) => { const r = el('div', 'row'); r.append(...xs); return r; };
  f.append(field('num', 'Номер заявки' + (o.id ? '' : ' (порожньо — присвоїться автоматично)'), o.num, null, { autocomplete: 'off' }));
  f.append(row(field('client', 'Клієнт / замовник', o.client), field('clientPhone', 'Телефон клієнта', o.clientPhone, 'tel', { inputMode: 'tel', autocomplete: 'off' })));
  f.append(row(field('from', 'Звідки', o.from), field('to', 'Куди', o.to)));
  f.append(field('cargo', 'Вантаж', o.cargo));
  f.append(row(field('loadAt', 'План завантаження', toLocal(o.loadAt), 'datetime-local'), field('unloadAt', 'План розвантаження', toLocal(o.unloadAt), 'datetime-local')));
  f.append(row(field('loadPhone', 'Телефон завантаження', o.loadPhone, 'tel', { inputMode: 'tel', autocomplete: 'off' }), field('unloadPhone', 'Телефон розвантаження', o.unloadPhone, 'tel', { inputMode: 'tel', autocomplete: 'off' })));
  const dl = el('label', null, 'Водій'), ds = el('select'); dl.append(ds); F.driverId = ds;
  const drivers = users.filter((u) => u.role === 'driver' && (u.active || u.id === o.driverId));
  if (!drivers.length) ds.append(new Option('Спочатку створіть водія у вкладці «Користувачі»', ''));
  drivers.forEach((u) => ds.append(new Option(u.name + (u.active ? '' : ' (заблоковано)'), u.id)));
  if (o.driverId) ds.value = o.driverId;
  f.append(row(dl, field('price', 'Ставка, грн', o.price ?? '', null, { inputMode: 'decimal', autocomplete: 'off' })));
  const pl = el('label', 'check'), pc = el('input'); pc.type = 'checkbox'; pc.checked = !!o.paid; pl.append(pc, 'Оплачено'); F.paid = pc; f.append(pl);
  const go = btn('go', submitText, act(async () => {
    const v = {}; for (const [k, i] of Object.entries(F)) v[k] = i.type === 'checkbox' ? i.checked : i.value;
    v.loadAt = fromLocal(v.loadAt); v.unloadAt = fromLocal(v.unloadAt);
    await onSubmit(v);
  }));
  const acts = el('div', 'acts'); acts.append(btn('del', 'Скасувати', onCancel)); f.append(go, acts);
  return f;
}
function drawForm() {
  const box = $('oform'); box.innerHTML = '';
  if (!creating) return;
  const f = orderForm(creating, 'Видати рейс', async (v) => {
    const r = await api('POST', '/api/orders', v); creating = null; drawForm(); say('Рейс ' + r.num + ' видано.'); load();
  }, () => { creating = null; drawForm(); });
  f.prepend(el('h2', null, creating.copyOf ? 'Новий рейс (копія ' + creating.copyOf + ')' : 'Новий рейс'));
  box.append(f);
}

// ---------- Картка рейсу ----------
function statusButtons(o, small) {
  const b = el('div', 'btns' + (small ? ' small' : '')), keys = small ? ['', ...Object.keys(L)] : Object.keys(L);
  for (const k of keys) {
    const x = btn(null, k ? L[k] : 'Не розпочато', act(async () => { if ((o.status || '') === k) return; await api('POST', `/api/orders/${o.id}/status`, { status: k }); load(); }));
    x.dataset.k = k; x.setAttribute('aria-pressed', (o.status || '') === k); b.append(x);
  }
  return b;
}
function card(o) {
  const dr = !isLg(), c = el('section', 'order'); if (o.status) c.dataset.s = o.status;
  const late = lateText(o); if (late) c.dataset.late = 1;
  const top = el('div', 'top'); top.append(el('span', 'num', o.num), el('span', 'badge', o.status ? L[o.status] : 'Не розпочато')); c.append(top);
  if (late) c.append(el('span', 'late', late));
  c.append(el('div', 'route', o.from + ' → ' + o.to));
  const meta = [o.cargo, o.client && 'Клієнт: ' + o.client, !dr && !boardOn() && 'Водій: ' + o.driver].filter(Boolean).join(' · '); if (meta) c.append(el('div', 'meta', meta));
  const plan = [o.loadAt && 'завантаження ' + fmt(o.loadAt), o.unloadAt && 'розвантаження ' + fmt(o.unloadAt)].filter(Boolean);
  if (plan.length) c.append(el('div', 'meta', 'План: ' + plan.join(' · ')));
  if (!dr && (o.price != null || o.paid)) {
    const mn = el('div', 'money'); mn.append(o.price != null ? 'Ставка: ' + money(o.price) + ' · ' : '', el('span', o.paid ? 'paid' : 'unpaid', o.paid ? 'оплачено' : 'не оплачено')); c.append(mn);
  }
  // Кнопки дзвінка
  const calls = el('div', 'calls');
  const call = (label, v) => { if (!v) return; const a = el('a', null, '☎ ' + label); a.href = 'tel:' + v.replace(/[^+0-9]/g, ''); a.title = v; calls.append(a); };
  call('Завантаження', o.loadPhone); call('Розвантаження', o.unloadPhone); if (!dr) call('Клієнт', o.clientPhone);
  if (calls.children.length) c.append(calls);
  if (dr) c.append(statusButtons(o));
  c.append(el('div', 'time', o.statusAt ? 'Оновлено: ' + fmt(o.statusAt) : ''));
  // Фото з типами
  const ph = el('div', 'photos');
  o.photos.forEach((p, i) => {
    const w = el('div', 'th'), im = el('img'); im.src = '/photos/' + p.id; im.alt = `${KINDS[p.kind] || 'Фото'} ${i + 1} до ${o.num}`; im.onclick = () => { $('big').src = im.src; $('ov').classList.add('on'); }; w.append(im, el('div', 'k', KINDS[p.kind] || 'Інше'));
    if (dr && view === 'active') w.append(Object.assign(btn('x', '×', act(async () => { await api('DELETE', '/api/photos/' + p.id); load(); })), { ariaLabel: 'Видалити фото' }));
    ph.append(w);
  });
  if (dr && view === 'active') {
    if (busy[o.id]) ph.append(el('span', 'meta', 'Завантаження фото…'));
    else {
      const wrap = el('div'), ks = el('select', 'kind'); ks.setAttribute('aria-label', 'Тип фото');
      Object.entries(KINDS).forEach(([k, v]) => ks.append(new Option(v, k))); ks.value = kindSel[o.id] || 'ttn'; ks.onchange = () => { kindSel[o.id] = ks.value; };
      const a = el('label', 'add', '+ Фото'), i = el('input'); i.type = 'file'; i.accept = 'image/*'; i.multiple = true; i.onchange = () => upload(o.id, i.files, ks.value); a.append(i);
      wrap.append(ks, a); ph.append(wrap);
    }
  } else if (!o.photos.length) ph.append(el('span', 'meta', 'Фото ще немає'));
  c.append(ph);
  const has = new Set(o.photos.map((p) => p.kind));
  if (!dr && (o.status === 'unload' || o.status === 'done')) {
    const d = el('div', 'docs'); if (has.has('ttn') || has.has('cmr')) d.append('Документи: ' + ['ttn', 'cmr'].filter((k) => has.has(k)).map((k) => KINDS[k]).join(', '));
    else d.append(el('span', 'miss', 'Немає фото документів (ТТН/CMR)'));
    c.append(d);
  }
  // Одометр по рейсу
  if (o.odo && o.odo.length) {
    const vals = o.odo.filter((r) => r.value != null), od = el('div', 'odo-line');
    let t = 'Одометр: ' + (vals.length ? vals.map((r) => Number(r.value).toLocaleString('uk-UA')).join(' → ') + ' км' : 'лише фото');
    if (vals.length > 1 && vals[vals.length - 1].value >= vals[0].value) t += ' · пробіг ' + kmf(vals[vals.length - 1].value - vals[0].value);
    od.append(t);
    o.odo.filter((r) => r.photo).forEach((r) => { const im = el('img'); im.src = '/odometer/' + r.photo; im.alt = 'Фото одометра ' + fmt(r.at); im.title = fmt(r.at) + (r.value != null ? ' · ' + kmf(r.value) : ''); im.onclick = () => { $('big').src = im.src; $('ov').classList.add('on'); }; od.append(im); });
    c.append(od);
  }
  // Коментарі
  const cd = el('details'); cd.open = o.comments.length > 0 || !!drafts[o.id];
  cd.append(el('summary', null, 'Коментарі' + (o.comments.length ? ' (' + o.comments.length + ')' : '')));
  o.comments.forEach((m) => { const x = el('div', 'cm' + (m.role === 'logist' ? ' lg' : '')); x.append(el('div', 'who', (m.role === 'logist' ? 'Логіст' : 'Водій') + ' ' + m.user + ' · ' + fmt(m.at)), el('div', null, m.text)); cd.append(x); });
  const cf = el('div', 'cmform'), ta = el('textarea'); ta.rows = 1; ta.placeholder = dr ? 'Написати логісту…' : 'Написати водію…'; ta.maxLength = 1000; ta.value = drafts[o.id] || '';
  ta.oninput = () => { drafts[o.id] = ta.value; };
  const sendC = btn('sm', 'Надіслати', act(async () => { if (!ta.value.trim()) return; await api('POST', `/api/orders/${o.id}/comments`, { text: ta.value }); delete drafts[o.id]; load(); }));
  ta.onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) sendC.click(); };
  cf.append(ta, sendC); cd.append(cf); c.append(cd);
  // Історія статусів
  if (o.history.length) {
    const hd = el('details'); hd.open = openHist.has(o.id); hd.ontoggle = () => { if (hd.open) openHist.add(o.id); else openHist.delete(o.id); };
    hd.append(el('summary', null, 'Історія статусів'));
    const ul = el('ul', 'hist'); o.history.forEach((h) => ul.append(el('li', null, fmt(h.at) + ' — ' + (h.status ? L[h.status] : 'Не розпочато') + (h.user ? ' (' + h.user + ')' : '')))); hd.append(ul); c.append(hd);
  }
  if (!dr) {
    const sd = el('details'); sd.append(el('summary', null, 'Змінити статус за водія'), statusButtons(o, true)); c.append(sd);
    if (editing === o.id) {
      const f = orderForm(o, 'Зберегти', async (v) => { await api('PUT', '/api/orders/' + o.id, v); editing = null; say('Збережено.'); load(); }, () => { editing = null; draw(); });
      f.style.marginTop = '12px'; f.prepend(el('h2', null, 'Редагування ' + o.num)); c.append(f);
    } else {
      const acts = el('div', 'acts');
      acts.append(btn('del', 'Редагувати', () => { editing = o.id; armed = null; draw(); }));
      acts.append(btn('del', 'Копіювати', () => {
        creating = { ...o, id: null, num: '', loadAt: null, unloadAt: null, paid: false, copyOf: o.num }; if (!users.some((u) => u.id === o.driverId && u.active)) creating.driverId = null;
        drawForm(); window.scrollTo({ top: $('oform').offsetTop - 10, behavior: 'smooth' });
      }));
      const d = btn('del', armed === o.id ? 'Точно видалити?' : 'Видалити', act(async () => { if (armed !== o.id) { armed = o.id; draw(); return; } armed = null; await api('DELETE', '/api/orders/' + o.id); load(); }));
      if (armed === o.id) d.dataset.a = 1; acts.append(d); c.append(acts);
    }
  }
  return c;
}

// ---------- Список з фільтрами ----------
function filtered(list) {
  if (!isLg()) return list;
  const q = $('q').value.trim().toLowerCase(), d = +$('fd').value, s = $('fs').value;
  const from = $('ff').value ? new Date($('ff').value + 'T00:00').getTime() : 0, to = $('ft').value ? new Date($('ft').value + 'T23:59:59').getTime() : Infinity;
  return list.filter((o) => {
    if (q && ![o.num, o.from, o.to, o.cargo, o.client, o.driver].some((x) => x && x.toLowerCase().includes(q))) return false;
    if (d && o.driverId !== d) return false;
    if (s === 'new' && o.status) return false; if (s === 'late' && !lateText(o)) return false; if (s && s !== 'new' && s !== 'late' && o.status !== s) return false;
    const t = o.loadAt || o.created; return t >= from && t <= to;
  });
}
function draw() {
  const box = $('list'); box.innerHTML = '';
  const src = view === 'archive' ? archive || [] : orders;
  let list = filtered(src);
  if (view === 'active') { const now = Date.now(); list = [...list].sort((a, b) => (!!lateText(b, now) - !!lateText(a, now)) || ((a.loadAt || a.created) - (b.loadAt || b.created))); }
  const lateN = view === 'active' ? src.filter((o) => lateText(o)).length : 0;
  $('count').textContent = src.length ? (list.length === src.length ? `Рейсів: ${src.length}` : `Показано ${list.length} з ${src.length}`) + (lateN ? ` · запізнюються: ${lateN}` : '') : '';
  if (view === 'archive' && !archive) box.append(el('p', 'meta', 'Завантаження…'));
  else if (!src.length) box.append(el('p', 'meta', view === 'archive' ? 'Завершених рейсів ще немає.' : !isLg() ? 'Для вас поки немає рейсів.' : 'Активних рейсів немає. Натисніть «+ Новий рейс».'));
  else if (!list.length && !boardOn()) box.append(el('p', 'meta', 'Нічого не знайдено за цими фільтрами.'));
  document.body.classList.toggle('full', boardOn());
  if (boardOn()) return drawBoard(box, list);
  list.forEach((o) => box.append(card(o)));
}
// ---------- Колонки: одна колонка — один водій ----------
const boardOn = () => isLg() && view === 'active' && layout === 'cols' && tab === 'orders';
function odoText(d) {
  const r = odoLast[d]; if (!r) return null;
  const s = el('div', 'col-odo');
  s.append(r.lastValue != null ? 'Одометр: ' + kmf(r.lastValue) + ' · ' + fmt(r.lastValueAt) : 'Одометр: лише фото · ' + fmt(r.at));
  if (r.photo) { const a = btn('linkbtn', 'фото', () => { $('big').src = '/odometer/' + r.photo; $('ov').classList.add('on'); }); s.append(' · ', a); }
  return s;
}
function drawBoard(box, list) {
  const fd = +$('fd').value;
  // Колонки: активні водії + заблоковані, у яких ще є активні рейси
  let drs = users.filter((u) => u.role === 'driver' && (u.active || orders.some((o) => o.driverId === u.id)));
  if (fd) drs = drs.filter((u) => u.id === fd);
  const board = el('div', 'board');
  if (!drs.length) { box.append(el('p', 'meta', 'Водіїв ще немає. Створіть їх у вкладці «Користувачі».')); return; }
  for (const u of drs) {
    const mine = list.filter((o) => o.driverId === u.id), all = orders.filter((o) => o.driverId === u.id), late = all.filter((o) => lateText(o)).length;
    const col = el('section', 'col'), h = el('div', 'col-head'), t = el('div', 'col-title');
    t.append(el('strong', null, u.name));
    if (!u.active) t.append(el('span', 'chip', 'заблоковано'));
    h.append(t);
    const st = el('div', 'col-stat');
    st.append(el('span', all.length ? 'busy' : 'free', all.length ? 'Рейсів: ' + all.length : 'Вільний'));
    if (late) st.append(el('span', 'chip', 'запізнюються: ' + late));
    h.append(st);
    const od = odoText(u.id); if (od) h.append(od);
    if (u.active) h.append(btn('sm col-add', '+ Рейс', () => { creating = { driverId: u.id }; drawForm(); window.scrollTo({ top: $('oform').offsetTop - 10, behavior: 'smooth' }); }));
    col.append(h);
    if (!mine.length) col.append(el('p', 'meta col-empty', all.length ? 'Немає рейсів за фільтрами' : 'Немає активних рейсів'));
    mine.forEach((o) => col.append(card(o)));
    board.append(col);
  }
  box.append(board);
}
function setLayout(v, silent) {
  layout = v; store.set('layout', v);
  [...$('ltog').children].forEach((b) => b.setAttribute('aria-pressed', b.dataset.l === v));
  if (!silent) draw();
}
function shrink(f) {
  return new Promise((ok) => { const u = URL.createObjectURL(f), im = new Image(); im.onerror = () => ok(null); im.onload = () => { const k = Math.min(1, 1600 / Math.max(im.width, im.height)), c = document.createElement('canvas'); c.width = Math.round(im.width * k); c.height = Math.round(im.height * k); c.getContext('2d').drawImage(im, 0, 0, c.width, c.height); URL.revokeObjectURL(u); c.toBlob(ok, 'image/jpeg', 0.8); }; im.src = u; });
}
async function upload(id, files, kind) {
  busy[id] = 1; draw();
  for (const f of files) { const b = await shrink(f); if (!b) { say('Не вдалося прочитати фото.', true); continue; } try { await api('POST', `/api/orders/${id}/photos?kind=${encodeURIComponent(kind)}`, b, true); } catch (e) { say(e.message, true); } }
  delete busy[id]; load();
}

// ---------- Одометр водія ----------
async function loadOdo() { try { odoMine = await api('GET', '/api/odometer?limit=5'); drawOdo(); } catch (e) { say(e.message, true); } }
function drawOdo() {
  const box = $('odo'); box.innerHTML = '';
  const top = el('div', 'bar'); top.append(el('h2', null, 'Одометр')); box.append(top);
  const last = odoMine[0], lastNum = odoMine.find((r) => r.value != null);
  box.append(el('div', 'meta', lastNum ? 'Останній показник: ' + kmf(lastNum.value) + ' · ' + fmt(lastNum.at) + (lastNum.num ? ' · ' + lastNum.num : '') : last ? 'Останнє фото: ' + fmt(last.at) : 'Показників ще немає.'));
  if (!odoOpen) { const b = btn('go', 'Оновити одометр', () => { odoOpen = true; odoFile = null; drawOdo(); }); b.style.marginTop = '10px'; box.append(b); }
  else {
    const f = el('div', 'odo-form');
    const vl = el('label', null, 'Показник, км'), vi = el('input'); vi.inputMode = 'numeric'; vi.autocomplete = 'off'; vi.placeholder = 'Наприклад, 245310'; vi.maxLength = 9; vl.append(vi);
    const pl = el('label', 'add wide', odoFile ? '✓ Фото: ' + odoFile.name : '📷 Сфотографувати одометр'), pi = el('input'); pi.type = 'file'; pi.accept = 'image/*'; pi.setAttribute('capture', 'environment');
    pi.onchange = () => { odoFile = pi.files[0] || null; pl.firstChild.textContent = odoFile ? '✓ Фото: ' + odoFile.name : '📷 Сфотографувати одометр'; }; pl.append(pi);
    // Рейс: за замовчуванням той, що зараз виконується
    const ol = el('label', null, 'Рейс'), os = el('select'); ol.append(os); os.append(new Option('Без рейсу', ''));
    orders.forEach((o) => os.append(new Option(o.num + ': ' + o.from + ' → ' + o.to, o.id)));
    const cur = [...orders].filter((o) => o.status && o.status !== 'done').sort((a, b) => b.statusAt - a.statusAt)[0] || (orders.length === 1 ? orders[0] : null); if (cur) os.value = cur.id;
    f.append(vl, pl, ol, el('p', 'meta', 'Можна вказати цифру, додати фото або і те, і інше.'));
    const save = btn('go', odoBusy ? 'Збереження…' : 'Зберегти', act(async () => {
      if (odoBusy) return;
      const v = vi.value.replace(/[\s ]/g, '');
      if (!v && !odoFile) throw new Error('Вкажіть показник або додайте фото.');
      if (v && !/^\d{1,7}$/.test(v)) throw new Error('Показник — лише цифри, до 7 знаків.');
      odoBusy = true; save.textContent = 'Збереження…';
      try {
        let blob = null; if (odoFile) { blob = await shrink(odoFile); if (!blob) throw new Error('Не вдалося прочитати фото.'); }
        const r = await api('POST', `/api/odometer?value=${encodeURIComponent(v)}&order=${encodeURIComponent(os.value)}`, blob, true);
        odoOpen = false; odoFile = null; say(r.warn || 'Одометр оновлено.', !!r.warn); await loadOdo(); load(true);
      } finally { odoBusy = false; if (odoOpen) save.textContent = 'Зберегти'; }
    }));
    vi.onkeydown = (e) => { if (e.key === 'Enter') save.click(); };
    const acts = el('div', 'acts'); acts.append(btn('del', 'Скасувати', () => { odoOpen = false; odoFile = null; drawOdo(); }));
    f.append(save, acts); box.append(f); setTimeout(() => vi.focus());
  }
  if (odoMine.length) {
    const d = el('details'); d.append(el('summary', null, 'Останні показники'));
    const ul = el('ul', 'hist');
    odoMine.forEach((r) => {
      const li = el('li', null, fmt(r.at) + ' — ' + (r.value != null ? kmf(r.value) : 'фото') + (r.num ? ' (' + r.num + ')' : ''));
      if (r.photo) li.append(' · ', btn('linkbtn', 'фото', () => { $('big').src = '/odometer/' + r.photo; $('ov').classList.add('on'); }));
      li.append(' · ', btn('linkbtn', 'видалити', act(async () => { await api('DELETE', '/api/odometer/' + r.id); say('Показник видалено.'); loadOdo(); load(true); })));
      ul.append(li);
    });
    d.append(ul); box.append(d);
  }
}

// ---------- Водії: хто вільний, хто зайнятий ----------
function drawDrivers() {
  const box = $('dlist'); box.innerHTML = '';
  const drs = users.filter((u) => u.role === 'driver' && u.active);
  if (!drs.length) { box.append(el('p', 'meta', 'Водіїв ще немає. Створіть їх у вкладці «Користувачі».')); return; }
  const by = (id) => orders.filter((o) => o.driverId === id);
  drs.sort((a, b) => by(a.id).length - by(b.id).length || a.name.localeCompare(b.name, 'uk'));
  box.append(el('p', 'count', `Вільних: ${drs.filter((u) => !by(u.id).length).length} з ${drs.length}`));
  for (const u of drs) {
    const os = by(u.id), p = el('div', 'panel'), h = el('div', 'drv');
    h.append(el('strong', null, u.name), el('span', os.length ? 'busy' : 'free', os.length ? 'Активних рейсів: ' + os.length : 'Вільний')); p.append(h);
    const od = odoText(u.id); if (od) p.append(od);
    if (os.length) {
      const ul = el('ul', 'drv-orders');
      os.forEach((o) => { const li = el('li', null, `${o.num}: ${o.from} → ${o.to} · ${o.status ? L[o.status] : 'Не розпочато'}${o.loadAt ? ' · план ' + fmt(o.loadAt) : ''}`); if (lateText(o)) { li.className = 'bad'; li.append(' · запізнюється'); } ul.append(li); });
      p.append(ul, btn('del', 'Показати рейси', () => { $('fd').value = u.id; setTab('orders'); setView('active'); }));
    }
    box.append(p);
  }
}

// ---------- Звіт ----------
function setMonth(shift) { const n = new Date(), a = new Date(n.getFullYear(), n.getMonth() + shift, 1), b = new Date(n.getFullYear(), n.getMonth() + shift + 1, 0); $('rf').value = toDay(a); $('rt').value = toDay(b); loadReport(); }
async function loadReport() {
  const from = $('rf').value ? new Date($('rf').value + 'T00:00').getTime() : '', to = $('rt').value ? new Date($('rt').value + 'T23:59:59.999').getTime() : '';
  const qs = `?from=${from}&to=${to}`; $('rcsv').href = '/api/report.csv' + qs;
  try {
    const r = await api('GET', '/api/report' + qs), box = $('rtable'); box.innerHTML = '';
    if (!r.total.total) { box.append(el('p', 'meta', 'За цей період рейсів немає.')); return; }
    const t = el('table'), head = el('tr');
    ['Водій', 'Рейсів', 'Завершено', 'В роботі', 'Не розпоч.', 'Сума', 'Оплачено', 'Не оплачено', 'Сер. час, год'].forEach((h) => head.append(el('th', null, h)));
    t.append(head);
    const line = (x, cls) => { const tr = el('tr', cls); [x.name, x.total, x.done, x.inWork, x.notStarted, x.sum ? money(x.sum) : '—', x.paid ? money(x.paid) : '—', x.unpaid ? money(x.unpaid) : '—', x.avgHours ?? '—'].forEach((v) => tr.append(el('td', null, String(v)))); t.append(tr); };
    r.drivers.forEach((x) => line(x)); line(r.total, 'tot'); box.append(t);
    box.append(el('p', 'meta', 'Сер. час — від першої зміни статусу до «Завершене», для завершених рейсів.'));
  } catch (e) { say(e.message, true); }
}

// ---------- Користувачі ----------
function drawUsers() {
  const b = $('ulist'); b.innerHTML = '';
  users.forEach((u) => {
    const p = el('div', 'panel'), h = el('strong', null, u.name); if (!u.active) h.append(el('span', 'chip', 'заблоковано'));
    p.append(h, el('div', 'meta', (u.role === 'driver' ? 'Водій' : 'Логіст') + ' · ' + u.login + (u.id === me.id ? ' · це ви' : '')));
    if (uEdit && uEdit.id === u.id) {
      const f = el('div', 'inline'), i = el('input'); i.type = 'text'; i.autocomplete = 'off';
      i.placeholder = uEdit.field === 'name' ? 'Нове ім’я' : 'Новий пароль (від 8 символів)'; if (uEdit.field === 'name') i.value = u.name;
      const save = btn('sm', 'Зберегти', act(async () => {
        await api('PUT', '/api/users/' + u.id, { [uEdit.field]: i.value });
        say(uEdit.field === 'name' ? 'Ім’я змінено.' : 'Пароль змінено. Користувачу потрібно увійти знову з новим паролем.'); uEdit = null; loadUsers(); load(true);
      }));
      i.onkeydown = (e) => { if (e.key === 'Enter') save.click(); };
      f.append(i, save, btn('sm', 'Скасувати', () => { uEdit = null; drawUsers(); })); p.append(f); setTimeout(() => i.focus());
    } else {
      const a = el('div', 'acts');
      a.append(btn('del', 'Змінити ім’я', () => { uEdit = { id: u.id, field: 'name' }; armed = null; drawUsers(); }));
      a.append(btn('del', 'Новий пароль', () => { uEdit = { id: u.id, field: 'password' }; armed = null; drawUsers(); }));
      if (u.id !== me.id) {
        a.append(btn('del', u.active ? 'Заблокувати' : 'Розблокувати', act(async () => { await api('PUT', '/api/users/' + u.id, { active: !u.active }); say(u.active ? u.name + ' заблоковано: вхід закрито.' : u.name + ' розблоковано.'); loadUsers(); })));
        const key = 'u' + u.id, d = btn('del', armed === key ? 'Точно видалити?' : 'Видалити', act(async () => { if (armed !== key) { armed = key; drawUsers(); return; } armed = null; await api('DELETE', '/api/users/' + u.id); say('Користувача видалено.'); loadUsers(); }));
        if (armed === key) d.dataset.a = 1; a.append(d);
      }
      p.append(a);
    }
    b.append(p);
  });
}

// ---------- Журнал ----------
const AUD = { login: 'Вхід', logout: 'Вихід', login_fail: 'Невдалий вхід', login_blocked: 'Вхід заблоковано (забагато спроб)', status: 'Зміна статусу', photo_add: 'Додано фото', photo_del: 'Видалено фото', order_create: 'Видано рейс', order_delete: 'Видалено рейс', order_edit: 'Змінено рейс', intake: 'Заявка з Google Форми', intake_denied: 'Відхилено запит форми (невірний токен)', user_create: 'Створено користувача', user_edit: 'Змінено користувача', user_password: 'Змінено пароль', user_block: 'Заблоковано користувача', user_unblock: 'Розблоковано користувача', user_delete: 'Видалено користувача', comment: 'Коментар', odometer: 'Одометр', odometer_del: 'Видалено показник одометра' };
async function loadAudit() {
  try {
    const rows = await api('GET', '/api/audit'), b = $('alist'); b.innerHTML = '';
    if (!rows.length) b.append(el('p', 'meta', 'Подій ще немає.'));
    rows.forEach((r) => { const p = el('div', 'panel'); p.append(el('strong', null, AUD[r.action] || r.action), el('div', 'meta', [fmt(r.at), r.user_name || 'невідомо', r.detail, r.ip].filter(Boolean).join(' · '))); b.append(p); });
  } catch (e) { say(e.message, true); }
}

// ---------- Вкладки та події ----------
function setTab(t) {
  tab = t; armed = null;
  [...$('ltabs').children].forEach((b) => b.setAttribute('aria-pressed', b.dataset.t === t));
  for (const k of ['orders', 'drivers', 'report', 'users', 'audit']) $('p-' + k).hidden = k !== t;
  document.body.classList.toggle('full', boardOn());
  if (t === 'orders') draw(); if (t === 'drivers') { drawDrivers(); api('GET', '/api/orders').then((x) => { orders = x; drawDrivers(); }).catch(() => {}); } if (t === 'users') loadUsers(); if (t === 'audit') loadAudit();
  if (t === 'report') { if (!$('rf').value) setMonth(0); else loadReport(); }
}
function setView(v) {
  view = v; editing = null; armed = null;
  [...$('vtabs').children].forEach((b) => b.setAttribute('aria-pressed', b.dataset.v === v));
  draw(); load();
}
$('ltabs').onclick = (e) => { if (e.target.dataset.t) setTab(e.target.dataset.t); };
$('ltog').onclick = (e) => { if (e.target.dataset.l) setLayout(e.target.dataset.l); };
$('vtabs').onclick = (e) => { if (e.target.dataset.v && e.target.dataset.v !== view) setView(e.target.dataset.v); };
['q', 'fd', 'fs', 'ff', 'ft'].forEach((i) => { $(i).oninput = draw; $(i).onchange = draw; });
$('fx').onclick = () => { ['q', 'fd', 'fs', 'ff', 'ft'].forEach((i) => { $(i).value = ''; }); draw(); };
$('new').onclick = act(async () => { if (!creating && !users.length) await loadUsers(); creating = creating ? null : {}; drawForm(); });
$('rgo').onclick = loadReport; $('rm0').onclick = () => setMonth(0); $('rm1').onclick = () => setMonth(-1);
$('rtabs').onclick = (e) => { if (!e.target.dataset.r) return; role = e.target.dataset.r; [...$('rtabs').children].forEach((b) => b.setAttribute('aria-pressed', b.dataset.r === role)); };
async function doLogin() { try { me = await api('POST', '/api/login', { login: $('l-login').value, password: $('l-pass').value, role }); $('l-pass').value = ''; say(''); show(); } catch (e) { say(e.message, true); } }
$('l-go').onclick = doLogin; $('l-pass').onkeydown = (e) => { if (e.key === 'Enter') doLogin(); };
$('out').onclick = async () => { try { await api('POST', '/api/logout'); } catch (e) {} me = null; orders = []; archive = null; users = []; odoLast = {}; odoMine = []; creating = null; editing = null; drawForm(); show(); };
$('u-go').onclick = act(async () => { await api('POST', '/api/users', { name: $('u-name').value, login: $('u-login').value, role: $('u-role').value, password: $('u-pass').value }); ['u-name', 'u-login', 'u-pass'].forEach((i) => { $(i).value = ''; }); say('Користувача створено.'); loadUsers(); });
$('ovx').onclick = () => $('ov').classList.remove('on'); $('ov').onclick = (e) => { if (e.target.id === 'ov') e.target.classList.remove('on'); };
api('GET', '/api/me').then((u) => { me = u; show(); }).catch(() => { me = null; show(); });
