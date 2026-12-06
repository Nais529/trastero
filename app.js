import Anthropic from './vendor/anthropic.mjs';

const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = s => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/* ---------- Almacenamiento local (IndexedDB): cosas, sitios y fotos ---------- */
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('dondeesta', 3);
  r.onupgradeneeded = () => {
    const d = r.result;
    for (const [n, o] of [['items', { keyPath: 'id' }], ['fotos'], ['sitios', { keyPath: 'id' }], ['categorias', { keyPath: 'id' }]]) if (!d.objectStoreNames.contains(n)) d.createObjectStore(n, o);
  };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
async function tx(store, mode, fn) {
  const db = await dbp;
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode), req = fn(t.objectStore(store));
    t.oncomplete = () => res(req?.result); t.onerror = t.onabort = () => rej(t.error);
  });
}
const getAll = st => tx(st, 'readonly', s => s.getAll());
const put = (st, v) => tx(st, 'readwrite', s => s.put(v));
const del = (st, id) => tx(st, 'readwrite', s => s.delete(id));
const putFoto = (id, b) => tx('fotos', 'readwrite', s => s.put(b, id));
const getFoto = id => tx('fotos', 'readonly', s => s.get(id));
const allFotoIds = () => tx('fotos', 'readonly', s => s.getAllKeys());

let items = [], nodes = [], cats = [];
const urls = new Map();
async function loadUrl(id) {
  if (id && !urls.has(id)) { const b = await getFoto(id); urls.set(id, b ? URL.createObjectURL(b) : ''); }
  return urls.get(id) || '';
}
const refs = () => new Set([...items.map(i => i.foto), ...nodes.map(n => n.foto)].filter(Boolean));
async function gcFotos(ids) { // borra fotos que ya no usa nadie
  const used = refs();
  for (const id of ids) if (id && !used.has(id)) { await del('fotos', id); URL.revokeObjectURL(urls.get(id) || ''); urls.delete(id); }
}

/* ---------- Sitios en árbol: Casa > Piso de arriba > Despacho > Estantería ---------- */
const node = id => id ? nodes.find(n => n.id === id) : null;
const kids = id => nodes.filter(n => (n.padre || null) === (id || null)).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
const chain = id => { const out = []; for (let n = node(id); n && out.length < 50; n = node(n.padre)) out.unshift(n); return out; };
const pathOf = id => chain(id).map(n => n.nombre).join(' › ');
const under = (id, root) => !root || chain(id).some(n => n.id === root);
const countIn = id => items.filter(i => under(i.lugar, id)).length;
async function addNode(nombre, padre) {
  nombre = String(nombre || '').trim(); if (!nombre) return null;
  const dup = kids(padre).find(n => norm(n.nombre) === norm(nombre)); if (dup) return dup;
  const n = { id: uid(), nombre, padre: padre || null, foto: null };
  await put('sitios', n); nodes.push(n); return n;
}

// Cosas guardadas con la v1 ("Garaje > Estantería" en texto) pasan al árbol de sitios.
async function migrar() {
  const viejas = [];
  for (const it of items) {
    const v1 = 'ubicacion' in it || 'sitio' in it, v2 = 'detalle' in it || 'nota' in it;
    if (!v1 && !v2) continue;
    if (v1) {
      let padre = null;
      for (const nombre of String(it.ubicacion || '').split('>').map(s => s.trim()).filter(Boolean)) padre = (await addNode(nombre, padre)).id;
      it.lugar = padre;
      const n = node(padre);
      if (it.sitio?.foto && n) { if (!n.foto) { n.foto = it.sitio.foto; await put('sitios', n); } if (n.foto === it.sitio.foto && it.sitio.x != null) it.punto = { x: it.sitio.x, y: it.sitio.y }; viejas.push(it.sitio.foto); }
      delete it.ubicacion; delete it.sitio;
    }
    // Formulario simplificado: el detalle y la nota pasan a la descripción.
    it.descripcion = [it.descripcion, it.detalle].map(s => String(s || '').trim()).filter(Boolean).join('. ') || String(it.nota || '').trim();
    delete it.detalle; delete it.nota;
    await put('items', it);
  }
  await gcFotos(viejas);
}

/* ---------- Categorías: herramientas, juguetes… (una cosa puede tener varias) ---------- */
const catsSorted = () => cats.slice().sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
const catNames = it => (it.categorias || []).map(id => cats.find(c => c.id === id)?.nombre).filter(Boolean);
async function addCat(nombre) {
  nombre = String(nombre || '').trim(); if (!nombre) return null;
  const dup = cats.find(c => norm(c.nombre) === norm(nombre)); if (dup) return dup;
  const c = { id: uid(), nombre }; await put('categorias', c); cats.push(c); return c;
}

/* ---------- Búsqueda ---------- */
const hay = it => norm([it.nombre, pathOf(it.lugar), catNames(it).join(' '), it.descripcion, (it.etiquetas || []).join(' '), it.prestado ? 'prestado ' + it.prestado.a : ''].join(' '));
const matches = (it, q) => norm(q).split(/\s+/).filter(Boolean).every(w => hay(it).includes(w));

/* ---------- Ajustes ---------- */
const cfg = {
  get key() { return localStorage.getItem('key') || ''; }, set key(v) { localStorage.setItem('key', v); },
  get model() { return localStorage.getItem('model') || 'claude-opus-5-5'; }, set model(v) { localStorage.setItem('model', v); },
  get last() { return localStorage.getItem('lastLugar') || ''; }, set last(v) { localStorage.setItem('lastLugar', v || ''); },
};

/* ---------- IA (Claude, opcional) ---------- */
async function ia(content, schema) {
  if (!cfg.key) throw { mine: 'Conecta la IA en Ajustes ⚙️.' };
  const client = new Anthropic({ apiKey: cfg.key, dangerouslyAllowBrowser: true }); // la clave es del propio usuario y no sale de su móvil
  const big = cfg.model !== 'claude-haiku-5-5';
  const r = await client.beta.messages.create({
    model: cfg.model, max_tokens: 4000,
    ...(big ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
    output_config: { effort: 'low', format: { type: 'json_schema', schema } },
    messages: [{ role: 'user', content }],
  });
  if (r.stop_reason === 'refusal') throw { mine: 'La IA no ha querido responder a eso.' };
  const t = r.content.find(b => b.type === 'text')?.text;
  if (!t) throw { mine: 'La IA no ha devuelto nada. Prueba otra vez.' };
  return JSON.parse(t);
}
function iaError(e) {
  if (e?.mine) return e.mine;
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return 'La clave de la IA no es válida. Revísala en Ajustes.';
  if (e instanceof Anthropic.RateLimitError) return 'Demasiadas peticiones seguidas. Espera un poco.';
  if (e instanceof Anthropic.APIConnectionError) return 'Sin conexión con la IA. ¿Tienes internet?';
  if (e instanceof Anthropic.BadRequestError) return 'La IA ha rechazado la petición: ' + (e.error?.error?.message || e.message);
  if (e instanceof SyntaxError) return 'La IA ha respondido raro. Prueba otra vez.';
  return 'No se ha podido usar la IA. Prueba otra vez.';
}
const str = { type: 'string' };
const FILL = { type: 'object', additionalProperties: false, required: ['nombre', 'lugarId', 'descripcion', 'etiquetas', 'categoriaIds'],
  properties: { nombre: str, lugarId: str, descripcion: str, etiquetas: { type: 'array', items: str }, categoriaIds: { type: 'array', items: str } } };
const FIND = { type: 'object', additionalProperties: false, required: ['ids', 'respuesta'],
  properties: { ids: { type: 'array', items: str }, respuesta: str } };
const b64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(blob); });

/* ---------- Utilidades de UI ---------- */
let here = null, catSel = null, prestSel = false, aiIds = null, current = null, draft = null, toastT;
function toast(t) { const el = $('#toast'); el.textContent = t; el.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => el.hidden = true, 3500); }
function busy(btn, on, label) { btn.disabled = on; if (on) { btn.dataset.l = btn.innerHTML; btn.innerHTML = `<span class="busy"></span>${label}`; } else if (btn.dataset.l) btn.innerHTML = btn.dataset.l; }
const VIEWS = ['home', 'form', 'detail', 'ajustes', 'sitios'];
function show(v) { for (const id of VIEWS) $('#' + id).hidden = id !== v; $('#chooser').hidden = $('#picker').hidden = true; window.scrollTo(0, 0); }
function go(v) { show(v); history.pushState({ v }, ''); }
addEventListener('popstate', e => {
  stopMic(); const v = e.state?.v || 'home';
  if (v === 'detail' && !fillDetail(current)) return history.back();
  show(v); if (v === 'home') render(); if (v === 'sitios') renderTree();
});
$$('.back').forEach(b => b.onclick = () => history.back());
history.replaceState({ v: 'home' }, '');

async function shrink(f, max = 1280) {
  const bmp = await createImageBitmap(f);
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('foto')), 'image/jpeg', .72));
}
const crumbsHtml = (id, root = 'Todo') => [`<button data-n="" ${id ? '' : 'aria-current="true"'}>${root}</button>`,
  ...chain(id).map((n, i, a) => `<span class="sep">›</span><button data-n="${esc(n.id)}" ${i === a.length - 1 ? 'aria-current="true"' : ''}>${esc(n.nombre)}</button>`)].join('');

/* ---------- Voz ----------
   En iPhone el reconocimiento de voz del navegador se queda colgado dentro de una app instalada,
   así que allí usamos siempre el dictado del teclado, que funciona en cualquier campo. */
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const SR = isIOS ? null : (window.SpeechRecognition || window.webkitSpeechRecognition);
let rec = null;
function stopMic() { try { rec?.stop(); } catch { } }
function dictar(target) {
  if (!SR) { target.focus(); toast('Pulsa el 🎙️ del teclado para dictar.'); return; }
  if (rec) { stopMic(); return; }
  const base = target.value.trim();
  rec = new SR(); rec.lang = 'es-ES'; rec.interimResults = true; rec.continuous = true;
  rec.onresult = e => { let t = ''; for (const r of e.results) t += r[0].transcript; target.value = (base + ' ' + t).trim(); target.dispatchEvent(new Event('input')); };
  rec.onend = () => { rec = null; $$('.mic').forEach(m => m.classList.remove('on')); };
  rec.onerror = e => { if (!['aborted', 'no-speech'].includes(e.error)) { target.focus(); toast('No puedo escucharte aquí: usa el micrófono del teclado.'); } };
  $$(`.mic[data-target=${target.id}]`).forEach(m => m.classList.add('on'));
  try { rec.start(); } catch { rec = null; }
}
$$('.mic').forEach(m => { m.hidden = false; m.onclick = () => dictar($('#' + m.dataset.target)); });

/* ---------- Inicio ---------- */
const SUGS = ['🏠 Casa', '📦 Almacén', '🚗 Garaje', '🏢 Oficina', '🧳 Trastero', '🏖️ Segunda residencia'];
function render() {
  if (here && !node(here)) here = null;
  if (catSel && !cats.some(c => c.id === catSel)) catSel = null;
  const q = $('#q').value.trim();
  const enSitio = items.filter(i => under(i.lugar, here)), conCat = c => enSitio.filter(i => (i.categorias || []).includes(c)).length;
  let list;
  if (aiIds) list = aiIds.map(id => items.find(i => i.id === id)).filter(Boolean);
  else list = enSitio.filter(i => (!catSel || (i.categorias || []).includes(catSel)) && (!prestSel || i.prestado) && (!q || matches(i, q))).sort((a, b) => (b.actualizado || 0) - (a.actualizado || 0));
  const n = enSitio.filter(i => (!catSel || (i.categorias || []).includes(catSel)) && (!prestSel || i.prestado)).length, cn = cats.find(c => c.id === catSel)?.nombre;
  $('#count').textContent = `${n === 1 ? '1 cosa' : n + ' cosas'}${prestSel ? (n === 1 ? ' prestada' : ' prestadas') : ''}${cn ? ' de ' + cn : ''}${here ? ' en ' + node(here).nombre : cn || prestSel ? '' : ' guardadas'}`;
  const cs = catsSorted().filter(c => c.id === catSel || conCat(c.id)), np = enSitio.filter(i => i.prestado).length;
  $('#cats').innerHTML = (np || prestSel ? `<button class="chip" data-p="1" aria-pressed="${prestSel}">🤝 Prestados<small>${np}</small></button>` : '')
    + cs.map(c => `<button class="chip" data-c="${esc(c.id)}" aria-pressed="${c.id === catSel}">🏷️ ${esc(c.nombre)}<small>${conCat(c.id)}</small></button>`).join('');
  $('#cats').hidden = !cs.length && !np && !prestSel;
  drawBackupBanner();
  $('#ask').hidden = !q || !cfg.key;
  $('#crumbs').innerHTML = nodes.length ? crumbsHtml(here) : '';
  const ks = kids(here);
  $('#chips').innerHTML = ks.map(k => `<button class="chip" data-n="${esc(k.id)}">${esc(k.nombre)}<small>${countIn(k.id)}</small></button>`).join('');
  $('#chips').hidden = !ks.length;
  const tiene = s => kids(null).some(n => norm(n.nombre) === norm(s.replace(/^\P{L}+/u, '')));
  const onb = items.length ? '' : `<div class="onb"><h3 class="marker">${nodes.length ? 'Tus sitios' : 'Primero, ¿dónde guardas cosas?'}</h3><p class="hint">Toca los que tengas. Dentro puedes crear zonas (piso de arriba, despacho, estantería…) en 🗂️ o al guardar algo.</p><div class="sugs">${SUGS.map(s => `<button class="chip" data-sug="${esc(s)}" aria-pressed="${tiene(s)}">${esc(s)}</button>`).join('')}<button class="chip" data-sug="">Otro…</button></div></div>`;
  if (!nodes.length) { $('#list').innerHTML = onb; return; }
  $('#list').innerHTML = onb + (list.length ? list.map(card).join('')
    : items.length ? `<div class="empty"><span class="marker">Nada por aquí</span>${q ? (cfg.key ? 'Prueba «Preguntar a la IA» u otras palabras.' : 'Prueba con otras palabras.') : 'Aquí todavía no has guardado nada.'}</div>`
    : `<div class="empty"><span class="marker">Aún no hay nada</span><ol><li>Pulsa <b>＋ Guardar algo</b>.</li><li>Haz una foto, di qué es y elige dónde está.</li><li>Cuando lo necesites, búscalo aquí arriba.</li></ol></div>`);
}
const card = i => `<button class="card" data-id="${esc(i.id)}">${i.foto && urls.get(i.foto) ? `<img src="${esc(urls.get(i.foto))}" alt="" loading="lazy">` : '<span class="nofoto">📦</span>'}<span class="lbl"><b class="marker">${esc(i.nombre)}</b><span class="loc">${i.prestado ? `🤝 Prestado a ${esc(i.prestado.a)}` : (i.punto ? '📍 ' : '') + (esc(chain(i.lugar).slice(-2).map(n => n.nombre).join(' › ')) || 'Sin sitio')}</span></span></button>`;
$('#list').onclick = async e => {
  const c = e.target.closest('.card'); if (c) return openDetail(c.dataset.id);
  const s = e.target.closest('[data-sug]'); if (!s || s.getAttribute('aria-pressed') === 'true') return;
  const nombre = s.dataset.sug ? s.dataset.sug.replace(/^\P{L}+/u, '') : prompt('¿Cómo se llama el sitio?');
  if (await addNode(nombre, null)) { render(); toast('Sitio creado. Añade más o empieza a guardar.'); }
};
const goNode = e => { const b = e.target.closest('[data-n]'); if (!b) return; here = b.dataset.n || null; aiIds = null; $('#answer').hidden = true; render(); };
$('#crumbs').onclick = goNode; $('#chips').onclick = goNode;
$('#cats').onclick = e => {
  const b = e.target.closest('[data-c],[data-p]'); if (!b) return;
  if (b.dataset.p) prestSel = !prestSel; else catSel = catSel === b.dataset.c ? null : b.dataset.c;
  aiIds = null; $('#answer').hidden = true; render();
};

/* Aviso de copia de seguridad: mientras todo esté solo en el móvil, es lo que evita perderlo. */
const DIA = 864e5;
function drawBackupBanner() {
  const last = +localStorage.getItem('lastBackup') || 0, snooze = +localStorage.getItem('snoozeBackup') || 0;
  const dias = Math.floor((Date.now() - last) / DIA);
  const show = items.length >= 5 && Date.now() - last > 14 * DIA && Date.now() > snooze;
  $('#bkBanner').hidden = !show;
  if (show) $('#bkTxt').textContent = `💾 ${last ? `Hace ${dias} días que no haces copia de seguridad` : 'Aún no has hecho ninguna copia de seguridad'}. Tus ${items.length} cosas solo están en este móvil.`;
}
$('#bkLater').onclick = () => { localStorage.setItem('snoozeBackup', Date.now() + 3 * DIA); drawBackupBanner(); };
$('#bkNow').onclick = async () => { const b = $('#bkNow'); busy(b, true, 'Preparando…'); const ok = await exportar(); busy(b, false); if (ok) { toast('Copia hecha ✔'); drawBackupBanner(); } };
$('#q').oninput = () => { aiIds = null; $('#answer').hidden = true; render(); };
$('#q').onkeydown = e => { if (e.key === 'Enter') { e.target.blur(); if (cfg.key && !items.some(i => matches(i, e.target.value))) $('#ask').click(); } };

$('#ask').onclick = async () => {
  const q = $('#q').value.trim(); if (!q) return;
  if (!items.length) { toast('Todavía no has guardado nada.'); return; }
  // shortcut: manda todo el inventario en cada búsqueda; bien hasta ~2.000 objetos, después prefiltrar en local antes de preguntar.
  const lines = items.map(i => [i.id, i.nombre, pathOf(i.lugar), catNames(i).join(', '), i.descripcion, (i.etiquetas || []).join(', ')].map(x => String(x ?? '').replace(/[|\n]/g, ' ')).join(' | ')).join('\n');
  busy($('#ask'), true, 'Buscando…');
  try {
    const r = await ia([{ type: 'text', text: `Eres el buscador de un inventario de casa. Una línea por objeto: id | nombre | dónde está | categorías | descripción | palabras clave.\n\n${lines}\n\nLa persona busca: "${q}"\nPuede describirlo con otras palabras, por su uso, de forma vaga o con faltas. Devuelve en "ids" los ids que encajan (el más probable primero, máximo 8) y en "respuesta" una frase corta en español diciendo dónde está. Si nada encaja, "ids" vacío y dilo en "respuesta".` }], FIND);
    aiIds = (r.ids || []).map(String).filter(id => items.some(i => i.id === id));
    $('#answer').textContent = r.respuesta || ''; $('#answer').hidden = !r.respuesta;
  } catch (e) { toast(iaError(e)); }
  busy($('#ask'), false); render();
};

/* ---------- Añadir ---------- */
$('#add').onclick = () => $('#chooser').hidden = false;
$('#chooser').onclick = e => {
  const b = e.target.closest('[data-how]');
  if (!b) { if (e.target.id === 'chooser') $('#chooser').hidden = true; return; }
  const how = b.dataset.how; $('#chooser').hidden = true;
  if (!how) return;
  openForm(null);
  if (how === 'foto') $('#fotoCam').click();
  else if (how === 'voz') dictar($('#descripcion'));
  else $('#nombre').focus();
};

function openForm(it, keep) { // keep: {lugar, cats} para "Guardar y añadir otro"
  const lugar = it ? it.lugar : keep ? keep.lugar : (here || (node(cfg.last) ? cfg.last : null));
  draft = { item: it, fotoBlob: null, lugar, punto: it?.punto || null, nodoBlob: null, nodoUrl: '', cats: it ? [...(it.categorias || [])] : keep ? [...keep.cats] : catSel ? [catSel] : [] };
  $('#saveMore').hidden = !!it;
  drawCats();
  for (const k of ['nombre', 'descripcion']) $('#' + k).value = it?.[k] || '';
  $('#puntoBox').open = !!it?.punto;
  $('#formTitle').textContent = it ? 'Editar' : 'Guardar algo';
  setPrev(it?.foto ? urls.get(it.foto) : '');
  drawLugar();
  $('#fill').hidden = !cfg.key;
  if ($('#form').hidden) go('form'); else window.scrollTo(0, 0);
}
function setPrev(src) { $('#prev').hidden = !src; if (src) $('#prev').src = src; else $('#prev').removeAttribute('src'); $('#photoBtn .ph').hidden = !!src; }
$('#photoBtn').onclick = () => $('#fotoCam').click();
$('#galeria').onclick = () => $('#fotoGal').click();
async function onFoto(e) {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try { draft.fotoBlob = await shrink(f); setPrev(URL.createObjectURL(draft.fotoBlob)); }
  catch { toast('No se ha podido leer esa foto. Prueba con otra.'); }
}
$('#fotoCam').onchange = onFoto; $('#fotoGal').onchange = onFoto;

function drawCats() {
  $('#fCats').innerHTML = catsSorted().map(c => `<button class="chip" type="button" data-c="${esc(c.id)}" aria-pressed="${draft.cats.includes(c.id)}">${esc(c.nombre)}</button>`).join('')
    + '<button class="chip" type="button" data-c="">＋ Nueva</button>';
}
$('#fCats').onclick = async e => {
  const b = e.target.closest('[data-c]'); if (!b) return;
  let id = b.dataset.c;
  if (!id) { const c = await addCat(prompt('Nueva categoría (herramientas, juguetes…)')); if (!c) return; id = c.id; if (draft.cats.includes(id)) return drawCats(); }
  draft.cats = draft.cats.includes(id) ? draft.cats.filter(x => x !== id) : [...draft.cats, id];
  drawCats();
};

function setLugar(id) {
  if (id !== draft.lugar) { draft.punto = id === draft.item?.lugar ? draft.item.punto || null : null; draft.nodoBlob = null; }
  draft.lugar = id; drawLugar();
}
function drawLugar() {
  const n = node(draft.lugar);
  $('#lugarBtn').innerHTML = n ? `<span>${esc(pathOf(n.id))}</span><span>›</span>` : '<span>Elegir sitio…</span><span>›</span>';
  // Punto exacto: una foto por zona (la estantería), y cada cosa solo marca su punto.
  const src = n ? (draft.nodoBlob ? draft.nodoUrl : urls.get(n.foto) || '') : '';
  $('#sitioBtn').hidden = !n;
  $('#sitioBtn').textContent = src ? `📷 Cambiar la foto de «${n.nombre}»` : n ? `📷 Foto de «${n.nombre}»` : '';
  $('#pinEdit').hidden = !src; if (src) $('#sitioPrev').src = src;
  const has = !!src && draft.punto != null;
  $('#pinE').hidden = !has; if (has) Object.assign($('#pinE').style, { left: draft.punto.x * 100 + '%', top: draft.punto.y * 100 + '%' });
  $('#sitioQuitar').hidden = !has;
  $('#sitioHint').textContent = !n ? 'Elige primero dónde está.' : !src ? `Haz una foto de «${n.nombre}» una sola vez; luego cada cosa que guardes ahí solo tiene que tocar su punto.` : has ? 'Toca otra vez para mover el punto.' : '👆 Toca en la foto justo donde está.';
}
$('#sitioBtn').onclick = () => $('#sitioIn').click();
$('#sitioIn').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try { draft.nodoBlob = await shrink(f); draft.nodoUrl = URL.createObjectURL(draft.nodoBlob); draft.punto = null; drawLugar(); }
  catch { toast('No se ha podido leer esa foto.'); }
};
$('#sitioQuitar').onclick = () => { draft.punto = null; drawLugar(); };
$('#pinEdit').onclick = e => {
  const r = $('#sitioPrev').getBoundingClientRect();
  draft.punto = { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  drawLugar();
};

/* Selector de sitio: se baja por el árbol y se elige */
let pickAt = null;
function openPicker() { pickAt = draft.lugar && node(draft.lugar) ? draft.lugar : null; drawPicker(); $('#picker').hidden = false; }
function drawPicker() {
  const n = node(pickAt), ks = kids(pickAt);
  $('#pCrumbs').innerHTML = crumbsHtml(pickAt, 'Sitios');
  $('#pList').innerHTML = ks.map(k => `<button class="pickrow" data-n="${esc(k.id)}"><span>${esc(k.nombre)}</span><small>${kids(k.id).length ? kids(k.id).length + ' zonas ›' : '›'}</small></button>`).join('')
    || `<p class="hint">${n ? 'No hay zonas dentro. Puedes guardarlo aquí o crear una.' : 'Aún no tienes sitios: crea el primero.'}</p>`;
  $('#pNew').textContent = n ? `＋ Nueva zona dentro de «${n.nombre}»` : '＋ Nuevo sitio';
  $('#pOk').hidden = !n; if (n) $('#pOk').textContent = `✔ Guardar en «${n.nombre}»`;
}
$('#lugarBtn').onclick = openPicker;
$('#pCrumbs').onclick = $('#pList').onclick = e => { const b = e.target.closest('[data-n]'); if (!b) return; pickAt = b.dataset.n || null; drawPicker(); };
$('#pNew').onclick = async () => { const n = await addNode(prompt(pickAt ? `Nueva zona dentro de «${node(pickAt).nombre}»` : 'Nombre del sitio (Casa, Almacén…)'), pickAt); if (n) { pickAt = n.id; drawPicker(); } };
$('#pOk').onclick = () => { setLugar(pickAt); $('#picker').hidden = true; };
$('#pCancel').onclick = () => $('#picker').hidden = true;
$('#picker').onclick = e => { if (e.target.id === 'picker') $('#picker').hidden = true; };

async function fill() {
  const nota = $('#descripcion').value.trim(), img = draft.fotoBlob || (draft.item?.foto && await getFoto(draft.item.foto));
  if (!nota && !img) { toast('Haz una foto o di qué es primero.'); return false; }
  const content = [];
  if (img) content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: await b64(img) } });
  const sitios = nodes.slice(0, 400).map(n => `${n.id}: ${pathOf(n.id)}`).join('\n');
  const categorias = cats.map(c => `${c.id}: ${c.nombre}`).join('\n');
  content.push({ type: 'text', text: `Ayudas a llevar un inventario de casa: la persona apunta dónde guarda cada cosa para encontrarla meses después.\n${img ? 'La foto es del objeto que guarda (si salen varias cosas, la principal).\n' : ''}Lo que ha dicho o escrito (puede venir de un dictado, con errores): """${nota || '(nada)'}"""\nSitio elegido ahora: ${pathOf(draft.lugar) || '(ninguno)'}\nSus sitios (id: ruta):\n${sitios || '(ninguno)'}\n\nRellena:\n- nombre: corto, como lo llamaría alguien en casa (p. ej. "Compresor de aire").\n- lugarId: el id del sitio más concreto que encaje con lo que dice; si no dice dónde, el id del sitio elegido ahora o "".\n- descripcion: 1 o 2 frases: qué es, cómo es (color, marca, tamaño) y cualquier detalle de dónde está que diga (p. ej. "balda de abajo, a la izquierda").\n- etiquetas: de 5 a 10 palabras en español con sinónimos y formas en que alguien lo buscaría.\n- categoriaIds: los ids de sus categorías que encajen claramente (puede ser ninguna). Sus categorías (id: nombre):\n${categorias || '(ninguna)'}` });
  const btn = $('#fill'); busy(btn, true, 'La IA lo está mirando…');
  try {
    const r = await ia(content, FILL);
    if (r.nombre) $('#nombre').value = r.nombre;
    if (r.lugarId && node(r.lugarId)) setLugar(r.lugarId);
    if (r.descripcion && !nota) $('#descripcion').value = r.descripcion; // lo que escribió la persona manda
    if (r.etiquetas?.length) draft.etiquetas = r.etiquetas; // no se ven, pero ayudan a buscar
    for (const id of r.categoriaIds || []) if (cats.some(c => c.id === id) && !draft.cats.includes(id)) draft.cats.push(id);
    drawCats();
    return true;
  } catch (e) { toast(iaError(e) + ' Puedes rellenarlo a mano.'); return false; }
  finally { busy(btn, false); }
}
$('#fill').onclick = () => fill();

$('#save').onclick = () => guardar(false);
$('#saveMore').onclick = () => guardar(true);
async function guardar(otro) {
  stopMic();
  const btn = otro ? $('#saveMore') : $('#save');
  // Un solo toque: si no hay nombre y hay IA, primero que lo rellene.
  if (!$('#nombre').value.trim() && cfg.key && ($('#descripcion').value.trim() || draft.fotoBlob)) { busy(btn, true, 'La IA lo está mirando…'); await fill(); busy(btn, false); }
  const nombre = $('#nombre').value.trim();
  if (!nombre) { toast('Ponle al menos un nombre.'); $('#nombre').focus(); return; }
  busy(btn, true, 'Guardando…');
  try {
    const old = draft.item, it = old ? { ...old } : { id: uid(), creado: Date.now() }, viejas = [old?.foto];
    Object.assign(it, { nombre, lugar: draft.lugar || null, descripcion: $('#descripcion').value.trim(),
      etiquetas: draft.etiquetas || it.etiquetas || [], categorias: draft.cats.filter(id => cats.some(c => c.id === id)), actualizado: Date.now() });
    if (draft.fotoBlob) { it.foto = uid(); await putFoto(it.foto, draft.fotoBlob); await loadUrl(it.foto); }
    const n = node(draft.lugar);
    if (draft.nodoBlob && n) {
      // shortcut: al cambiar la foto de una zona, los puntos de otras cosas de esa zona se quedan donde estaban; volver a marcarlos si hace falta.
      viejas.push(n.foto); n.foto = uid(); await putFoto(n.foto, draft.nodoBlob); await loadUrl(n.foto); await put('sitios', n);
    }
    it.punto = n?.foto ? draft.punto : null;
    await put('items', it);
    items = items.filter(i => i.id !== it.id).concat(it);
    await gcFotos(viejas);
    if (draft.lugar) cfg.last = draft.lugar;
    navigator.storage?.persist?.();
    if (otro) { busy(btn, false); toast(`«${nombre}» guardado ✔ Ahora el siguiente.`); openForm(null, { lugar: draft.lugar, cats: draft.cats }); return; }
    toast('Guardado ✔');
    current = it.id; history.back();
  } catch { toast('No se ha podido guardar. Prueba otra vez.'); }
  busy(btn, false);
}

/* ---------- Detalle ---------- */
function fillDetail(id) {
  const it = items.find(i => i.id === id); if (!it) return false;
  current = id;
  $('#dNombre').textContent = it.nombre;
  $('#dUbic').textContent = pathOf(it.lugar) || 'Sin sitio';
  $('#dPrest').hidden = !it.prestado; $('#prestar').hidden = !!it.prestado;
  if (it.prestado) $('#dPrestTxt').textContent = `🤝 Prestado a ${it.prestado.a} el ${new Date(it.prestado.desde).toLocaleDateString('es-ES', { day: 'numeric', month: 'long' })}. Su sitio:`;
  $('#dCats').innerHTML = catNames(it).map(n => `<span class="tag">🏷️ ${esc(n)}</span>`).join(''); $('#dCats').hidden = !catNames(it).length;
  $('#dDesc').textContent = it.descripcion || '';
  const f = it.foto && urls.get(it.foto); $('#dFoto').hidden = !f; if (f) $('#dFoto').src = f;
  const s = urls.get(node(it.lugar)?.foto) || ''; $('#dPinBox').hidden = !s;
  if (s) { $('#dSitio').src = s; $('#dPin').hidden = !it.punto; if (it.punto) Object.assign($('#dPin').style, { left: it.punto.x * 100 + '%', top: it.punto.y * 100 + '%' }); }
  $('#dFecha').textContent = 'Actualizado el ' + new Date(it.actualizado || it.creado).toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' });
  $('#del').textContent = 'Borrar'; delete $('#del').dataset.sure;
  return true;
}
function openDetail(id) { if (fillDetail(id)) go('detail'); }
$('#edit').onclick = () => openForm(items.find(i => i.id === current));
$('#moved').onclick = () => { openForm(items.find(i => i.id === current)); openPicker(); };
async function setPrestado(valor) {
  const it = items.find(i => i.id === current); if (!it) return;
  if (valor) it.prestado = valor; else delete it.prestado;
  it.actualizado = Date.now(); await put('items', it); fillDetail(it.id); render();
}
$('#prestar').onclick = () => {
  const a = prompt('¿A quién se lo has prestado?')?.trim();
  if (a) setPrestado({ a, desde: Date.now() }).then(() => toast('Apuntado ✔'));
};
$('#devuelto').onclick = () => setPrestado(null).then(() => toast('De vuelta en su sitio ✔'));
$('#del').onclick = async () => {
  const b = $('#del');
  if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = '¿Seguro? Toca otra vez'; return; }
  const it = items.find(i => i.id === current);
  try { await del('items', it.id); items = items.filter(i => i.id !== it.id); await gcFotos([it.foto]); toast('Borrado'); history.back(); }
  catch { toast('No se ha podido borrar.'); }
};

/* ---------- Mis sitios ---------- */
function renderTree() {
  const row = (n, d) => `<div class="node" style="--d:${d}"><button class="nname" data-act="ver" data-id="${esc(n.id)}"><span>${n.foto ? '📷 ' : ''}${esc(n.nombre)}</span><small>${countIn(n.id)}</small></button><button class="round" data-act="add" data-id="${esc(n.id)}" aria-label="Añadir zona dentro de ${esc(n.nombre)}">＋</button><button class="round" data-act="ren" data-id="${esc(n.id)}" aria-label="Renombrar ${esc(n.nombre)}">✏️</button><button class="round" data-act="del" data-id="${esc(n.id)}" aria-label="Borrar ${esc(n.nombre)}">🗑️</button></div>` + kids(n.id).map(k => row(k, d + 1)).join('');
  $('#tree').innerHTML = kids(null).map(n => row(n, 0)).join('') || '<p class="hint">Aún no tienes sitios.</p>';
  $('#catList').innerHTML = catsSorted().map(c => `<div class="node" style="--d:1"><span class="nname pickrow" style="border-style:dashed"><span>🏷️ ${esc(c.nombre)}</span><small>${items.filter(i => (i.categorias || []).includes(c.id)).length}</small></span><button class="round" data-cact="ren" data-id="${esc(c.id)}" aria-label="Renombrar ${esc(c.nombre)}">✏️</button><button class="round" data-cact="del" data-id="${esc(c.id)}" aria-label="Borrar ${esc(c.nombre)}">🗑️</button></div>`).join('')
    || '<p class="hint">Aún no tienes categorías.</p>';
}
$('#addCat').onclick = async () => { if (await addCat(prompt('Nueva categoría (herramientas, juguetes…)'))) renderTree(); };
$('#catList').onclick = async e => {
  const b = e.target.closest('[data-cact]'); if (!b) return;
  const c = cats.find(x => x.id === b.dataset.id); if (!c) return;
  if (b.dataset.cact === 'ren') { const v = prompt('Nuevo nombre', c.nombre)?.trim(); if (v) { c.nombre = v; await put('categorias', c); renderTree(); } }
  if (b.dataset.cact === 'del') {
    const usadas = items.filter(i => (i.categorias || []).includes(c.id));
    if (!confirm(`¿Borrar la categoría «${c.nombre}»?${usadas.length ? ` Se quitará de ${usadas.length} cosas (las cosas no se borran).` : ''}`)) return;
    for (const it of usadas) { it.categorias = it.categorias.filter(x => x !== c.id); await put('items', it); }
    await del('categorias', c.id); cats = cats.filter(x => x.id !== c.id); renderTree();
  }
};
$('#goSitios').onclick = () => { renderTree(); go('sitios'); };
$('#addTop').onclick = async () => { if (await addNode(prompt('Nombre del sitio (Casa, Almacén…)'), null)) renderTree(); };
$('#tree').onclick = async e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const n = node(b.dataset.id); if (!n) return;
  if (b.dataset.act === 'ver') { here = n.id; history.back(); }
  if (b.dataset.act === 'add') { if (await addNode(prompt(`Nueva zona dentro de «${n.nombre}»`), n.id)) renderTree(); }
  if (b.dataset.act === 'ren') {
    const v = prompt('Nuevo nombre', n.nombre)?.trim();
    if (v) { n.nombre = v; await put('sitios', n); renderTree(); }
  }
  if (b.dataset.act === 'del') {
    const c = countIn(n.id), k = kids(n.id).length;
    if (c || k) { toast(`«${n.nombre}» tiene ${c ? c + ' cosas' : ''}${c && k ? ' y ' : ''}${k ? k + ' zonas' : ''} dentro: vacíalo antes.`); return; }
    if (!confirm(`¿Borrar «${n.nombre}»?`)) return;
    await del('sitios', n.id); nodes = nodes.filter(x => x.id !== n.id); await gcFotos([n.foto]);
    if (cfg.last === n.id) cfg.last = ''; renderTree();
  }
};

/* ---------- Ajustes ---------- */
$('#goAjustes').onclick = async () => {
  $('#key').value = cfg.key; $('#model').value = cfg.model; $('#keyMsg').textContent = ''; $('#bkMsg').textContent = '';
  go('ajustes');
  const est = await navigator.storage?.estimate?.().catch(() => null);
  $('#uso').textContent = est ? `Ocupa ${(est.usage / 1048576).toFixed(1)} MB en el móvil (${items.length} cosas).` : '';
};
$('#saveKey').onclick = () => { cfg.key = $('#key').value.trim(); cfg.model = $('#model').value; $('#keyMsg').textContent = cfg.key ? 'Guardado. La IA ya está conectada.' : 'Guardado sin IA.'; };
$('#testKey').onclick = async () => {
  cfg.key = $('#key').value.trim(); cfg.model = $('#model').value;
  const b = $('#testKey'); busy(b, true, 'Probando…');
  try { await ia([{ type: 'text', text: 'Responde con nombre "ok" y el resto de campos vacíos.' }], FILL); $('#keyMsg').textContent = '✔ Funciona. La IA está conectada.'; }
  catch (e) { $('#keyMsg').textContent = iaError(e); }
  busy(b, false);
};
// Devuelve true si la copia se ha compartido o descargado (para el aviso de copia).
async function exportar() {
  const fotos = {};
  for (const id of refs()) { const b = await getFoto(id); if (b) fotos[id] = await b64(b); }
  const file = new File([JSON.stringify({ app: 'dondeesta', v: 3, items, sitios: nodes, categorias: cats, fotos })], `trastero-${new Date().toLocaleDateString('sv')}.json`, { type: 'application/json' });
  const hecho = () => { localStorage.setItem('lastBackup', Date.now()); return true; };
  if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file] }); return hecho(); } catch (e) { if (e.name === 'AbortError') return false; } }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: file.name }); a.click();
  return hecho();
}
$('#export').onclick = async () => { if (await exportar()) $('#bkMsg').textContent = `Copia con ${items.length} cosas hecha.`; };
$('#import').onclick = () => $('#importIn').click();
$('#importIn').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const d = JSON.parse(await f.text());
    if (d.app !== 'dondeesta' || !Array.isArray(d.items)) throw 0;
    for (const [id, data] of Object.entries(d.fotos || {})) { const r = await fetch('data:image/jpeg;base64,' + data); await putFoto(id, await r.blob()); await loadUrl(id); }
    for (const n of d.sitios || []) if (n?.id && n?.nombre) { await put('sitios', n); nodes = nodes.filter(x => x.id !== n.id).concat(n); }
    for (const c of d.categorias || []) if (c?.id && c?.nombre) { await put('categorias', c); cats = cats.filter(x => x.id !== c.id).concat(c); }
    for (const it of d.items) if (it?.id && it?.nombre) { await put('items', it); items = items.filter(i => i.id !== it.id).concat(it); }
    await migrar();
    $('#bkMsg').textContent = `Importadas ${d.items.length} cosas.`;
  } catch { $('#bkMsg').textContent = 'Ese archivo no es una copia válida.'; }
};

/* ---------- Arranque ---------- */
(async () => {
  try {
    [items, nodes, cats] = await Promise.all([getAll('items'), getAll('sitios'), getAll('categorias')]);
    await migrar();
    const used = refs(), sobran = (await allFotoIds()).filter(id => !used.has(id));
    if (sobran.length) await gcFotos(sobran);
    await Promise.all([...refs()].map(loadUrl));
  } catch { toast('No se puede acceder al almacenamiento del móvil.'); }
  render();
})();
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  // Si hay versión nueva publicada, se instala por detrás y la app se recarga sola una vez para usarla.
  const habia = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (habia && $('#form').hidden) location.reload(); });
  navigator.serviceWorker.register('sw.js').then(r => r.update()).catch(() => { });
  caches.keys().then(ks => { $('#ver').textContent = 'Versión ' + (ks.filter(k => /^v\d+$/.test(k)).pop() || '?'); }).catch(() => { });
}
