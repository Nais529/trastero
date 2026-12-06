import Anthropic from './vendor/anthropic.mjs';

const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const norm = s => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const hay = it => norm([it.nombre, it.ubicacion, it.descripcion, (it.etiquetas || []).join(' '), it.nota].join(' '));
export const matches = (it, q) => norm(q).split(/\s+/).filter(Boolean).every(w => hay(it).includes(w));
export const top = it => String(it.ubicacion || '').split('>')[0].trim();
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/* ---------- Almacenamiento local (IndexedDB): objetos y fotos ---------- */
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('dondeesta', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('items', { keyPath: 'id' }); r.result.createObjectStore('fotos'); };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
async function tx(store, mode, fn) {
  const db = await dbp;
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode), req = fn(t.objectStore(store));
    t.oncomplete = () => res(req?.result); t.onerror = t.onabort = () => rej(t.error);
  });
}
const allItems = () => tx('items', 'readonly', s => s.getAll());
const putItem = it => tx('items', 'readwrite', s => s.put(it));
const delItem = id => tx('items', 'readwrite', s => s.delete(id));
const putFoto = (id, b) => tx('fotos', 'readwrite', s => s.put(b, id));
const getFoto = id => tx('fotos', 'readonly', s => s.get(id));
const delFoto = id => tx('fotos', 'readwrite', s => s.delete(id));

const urls = new Map();
async function loadUrl(id) {
  if (id && !urls.has(id)) { const b = await getFoto(id); urls.set(id, b ? URL.createObjectURL(b) : ''); }
  return urls.get(id) || '';
}
const refs = () => new Set(items.flatMap(i => [i.foto, i.sitio?.foto]).filter(Boolean));
async function gcFotos(ids) { // borra fotos que ya no usa ningún objeto
  const used = refs();
  for (const id of ids) if (id && !used.has(id)) { await delFoto(id); URL.revokeObjectURL(urls.get(id) || ''); urls.delete(id); }
}

/* ---------- Ajustes ---------- */
const cfg = {
  get key() { return localStorage.getItem('key') || ''; }, set key(v) { localStorage.setItem('key', v); },
  get model() { return localStorage.getItem('model') || 'claude-opus-5-5'; }, set model(v) { localStorage.setItem('model', v); },
};

/* ---------- IA (Claude) ---------- */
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
const FILL = { type: 'object', additionalProperties: false, required: ['nombre', 'ubicacion', 'descripcion', 'etiquetas'],
  properties: { nombre: str, ubicacion: str, descripcion: str, etiquetas: { type: 'array', items: str } } };
const FIND = { type: 'object', additionalProperties: false, required: ['ids', 'respuesta'],
  properties: { ids: { type: 'array', items: str }, respuesta: str } };
const b64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(blob); });

/* ---------- Estado y utilidades de UI ---------- */
let items = [], filtro = '', aiIds = null, current = null, draft = null;
let toastT;
function toast(t) { const el = $('#toast'); el.textContent = t; el.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => el.hidden = true, 3200); }
function busy(btn, on, label) { btn.disabled = on; if (on) { btn.dataset.l = btn.innerHTML; btn.innerHTML = `<span class="busy"></span>${label}`; } else if (btn.dataset.l) btn.innerHTML = btn.dataset.l; }

const VIEWS = ['home', 'form', 'detail', 'ajustes'];
function show(v) { for (const id of VIEWS) $('#' + id).hidden = id !== v; $('#chooser').hidden = true; window.scrollTo(0, 0); }
function go(v) { show(v); history.pushState({ v }, ''); }
addEventListener('popstate', e => { stopMic(); const v = e.state?.v || 'home'; if (v === 'detail' && !fillDetail(current)) return history.back(); show(v); if (v === 'home') render(); });
$$('.back').forEach(b => b.onclick = () => history.back());
history.replaceState({ v: 'home' }, '');

async function shrink(f, max = 1600) {
  const bmp = await createImageBitmap(f);
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('foto')), 'image/jpeg', .82));
}

/* ---------- Dictado por voz (si el navegador lo permite; si no, el micro del teclado) ---------- */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;
function stopMic() { try { rec?.stop(); } catch { } }
function dictar(target) {
  if (!SR) { target.focus(); toast('Usa el micrófono del teclado para dictar.'); return; }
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

/* ---------- Inicio: lista y búsqueda ---------- */
function render() {
  const q = $('#q').value.trim();
  let list;
  if (aiIds) list = aiIds.map(id => items.find(i => i.id === id)).filter(Boolean);
  else {
    list = items.slice().sort((a, b) => (b.actualizado || 0) - (a.actualizado || 0));
    if (filtro) list = list.filter(i => top(i) === filtro);
    if (q) list = list.filter(i => matches(i, q));
  }
  $('#count').textContent = items.length === 1 ? '1 cosa guardada' : `${items.length} cosas guardadas`;
  $('#ask').hidden = !q || !cfg.key;
  $('#list').innerHTML = list.length ? list.map(i => `<button class="card" data-id="${esc(i.id)}">${i.foto && urls.get(i.foto) ? `<img src="${esc(urls.get(i.foto))}" alt="" loading="lazy">` : '<span class="nofoto">📦</span>'}<span class="lbl"><b class="marker">${esc(i.nombre)}</b><span class="loc">${i.sitio ? '📍 ' : ''}${esc(i.ubicacion) || 'Sin sitio'}</span></span></button>`).join('')
    : items.length ? `<div class="empty"><span class="marker">Nada por aquí</span>${cfg.key ? 'Prueba «Preguntar a la IA» o usa otras palabras.' : 'Prueba con otras palabras.'}</div>`
    : `<div class="empty"><span class="marker">Aún no hay nada</span><ol><li>Pulsa <b>＋ Guardar algo</b>.</li><li>Haz una foto y di qué es y dónde lo dejas.</li><li>Cuando lo necesites, búscalo aquí arriba.</li></ol>${cfg.key ? '' : '<p>Para que la IA te ayude, conéctala en ⚙️ Ajustes (opcional).</p>'}</div>`;
  const lugares = [...new Set(items.map(top).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es'));
  $('#chips').innerHTML = lugares.length > 1 ? ['', ...lugares].map(l => `<button class="chip" data-l="${esc(l)}" aria-pressed="${l === filtro}">${l ? esc(l) : 'Todo'}</button>`).join('') : '';
  $('#chips').hidden = lugares.length < 2;
  $('#lugares').innerHTML = [...new Set(items.map(i => i.ubicacion).filter(Boolean))].map(u => `<option value="${esc(u)}">`).join('');
}
$('#list').onclick = e => { const c = e.target.closest('.card'); if (c) openDetail(c.dataset.id); };
$('#chips').onclick = e => { const c = e.target.closest('.chip'); if (!c) return; filtro = c.dataset.l; clearAI(); render(); };
function clearAI() { aiIds = null; $('#answer').hidden = true; }
$('#q').oninput = () => { clearAI(); render(); };
$('#q').onkeydown = e => { if (e.key === 'Enter') { e.target.blur(); if (cfg.key && !items.some(i => matches(i, e.target.value))) $('#ask').click(); } };

$('#ask').onclick = async () => {
  const q = $('#q').value.trim(); if (!q) return;
  if (!items.length) { toast('Todavía no has guardado nada.'); return; }
  // shortcut: manda todo el inventario en cada búsqueda; bien hasta ~2.000 objetos, después prefiltrar en local antes de preguntar.
  const lines = items.map(i => [i.id, i.nombre, i.ubicacion, i.descripcion, (i.etiquetas || []).join(', '), i.nota].map(x => String(x ?? '').replace(/[|\n]/g, ' ')).join(' | ')).join('\n');
  busy($('#ask'), true, 'Buscando…');
  try {
    const r = await ia([{ type: 'text', text: `Eres el buscador de un inventario de casa. Una línea por objeto: id | nombre | dónde está | descripción | palabras clave | nota original.\n\n${lines}\n\nLa persona busca: "${q}"\nPuede describirlo con otras palabras, por su uso, de forma vaga o con faltas. Devuelve en "ids" los ids que encajan (el más probable primero, máximo 8) y en "respuesta" una frase corta en español diciendo dónde está. Si nada encaja, "ids" vacío y dilo en "respuesta".` }], FIND);
    aiIds = (r.ids || []).map(String).filter(id => items.some(i => i.id === id));
    $('#answer').textContent = r.respuesta || '';
    $('#answer').hidden = !r.respuesta;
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
  else if (how === 'voz') dictar($('#nota'));
  else $('#nota').focus();
};

function openForm(it) {
  draft = { item: it, fotoBlob: null, sitioBlob: null, sitioId: it?.sitio?.foto || null, x: it?.sitio?.x ?? null, y: it?.sitio?.y ?? null };
  for (const k of ['nombre', 'ubicacion', 'descripcion', 'nota']) $('#' + k).value = it?.[k] || '';
  $('#etiquetas').value = (it?.etiquetas || []).join(', ');
  $('#formTitle').textContent = it ? 'Editar' : 'Guardar algo';
  setPrev(it?.foto ? urls.get(it.foto) : '');
  drawSitio();
  $('#fill').hidden = !cfg.key;
  go('form');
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

/* Punto exacto: foto del sitio + toque */
function drawSitio() {
  const src = draft.sitioBlob ? draft.sitioUrl : urls.get(draft.sitioId) || '';
  $('#pinEdit').hidden = !src; $('#sitioQuitar').hidden = !src;
  $('#sitioBtn').textContent = src ? '📷 Cambiar foto del sitio' : '📷 Foto del sitio';
  if (src) $('#sitioPrev').src = src;
  const has = draft.x != null && !!src;
  $('#pinE').hidden = !has; if (has) Object.assign($('#pinE').style, { left: draft.x * 100 + '%', top: draft.y * 100 + '%' });
  $('#sitioHint').textContent = src ? (has ? 'Toca otra vez para mover el punto.' : '👆 Ahora toca en la foto justo donde está.') : 'Haz una foto del mueble o la estantería y toca justo donde está.';
  const u = $('#ubicacion').value.trim(), other = u && items.find(i => i.sitio && i.id !== draft.item?.id && norm(i.ubicacion) === norm(u));
  $('#reuse').hidden = !other || src; if (other) { $('#reuse').textContent = '📍 Usar la foto que ya tengo de este sitio'; $('#reuse').dataset.f = other.sitio.foto; }
}
$('#ubicacion').oninput = drawSitio;
$('#sitioBtn').onclick = () => $('#sitioIn').click();
$('#sitioIn').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try { draft.sitioBlob = await shrink(f); draft.sitioUrl = URL.createObjectURL(draft.sitioBlob); draft.x = draft.y = null; drawSitio(); }
  catch { toast('No se ha podido leer esa foto.'); }
};
$('#reuse').onclick = () => { draft.sitioId = $('#reuse').dataset.f; draft.sitioBlob = null; draft.x = draft.y = null; drawSitio(); };
$('#sitioQuitar').onclick = () => { Object.assign(draft, { sitioBlob: null, sitioId: null, x: null, y: null }); drawSitio(); };
$('#pinEdit').onclick = e => {
  const r = $('#sitioPrev').getBoundingClientRect();
  draft.x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); draft.y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
  drawSitio();
};

async function fill() {
  const nota = $('#nota').value.trim(), img = draft.fotoBlob || (draft.item?.foto && await getFoto(draft.item.foto));
  if (!nota && !img) { toast('Haz una foto o di qué es primero.'); return false; }
  const lugares = [...new Set(items.map(i => i.ubicacion).filter(Boolean))].slice(0, 300);
  const content = [];
  if (img) content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: await b64(img) } });
  content.push({ type: 'text', text: `Ayudas a llevar un inventario de casa: la persona apunta dónde guarda cada cosa para encontrarla meses después.\n${img ? 'La foto es del objeto que guarda (si salen varias cosas, la principal).\n' : ''}Lo que ha dicho o escrito (puede venir de un dictado, con errores): """${nota || '(nada)'}"""\nSitios que ya usa: ${JSON.stringify(lugares)}\n\nRellena:\n- nombre: corto, como lo llamaría alguien en casa (p. ej. "Compresor de aire").\n- ubicacion: de lo general a lo concreto separado por " > " (p. ej. "Garaje > Estantería metálica > Balda de abajo"). Si coincide con un sitio que ya usa, copia ese texto EXACTO. Solo lo que diga la persona; si no dice dónde, "".\n- descripcion: 1 o 2 frases: qué es, para qué sirve y cómo es (color, marca, tamaño) y cualquier detalle de dónde está que haya dicho (p. ej. "a la izquierda, detrás de las latas de pintura").\n- etiquetas: de 5 a 10 palabras en español con sinónimos y formas en que alguien lo buscaría.` });
  const btn = $('#fill'); busy(btn, true, 'La IA lo está mirando…');
  try {
    const r = await ia(content, FILL);
    if (r.nombre) $('#nombre').value = r.nombre;
    if (r.ubicacion) $('#ubicacion').value = r.ubicacion;
    if (r.descripcion) $('#descripcion').value = r.descripcion;
    if (r.etiquetas?.length) $('#etiquetas').value = r.etiquetas.join(', ');
    drawSitio(); return true;
  } catch (e) { toast(iaError(e) + ' Puedes rellenarlo a mano.'); return false; }
  finally { busy(btn, false); }
}
$('#fill').onclick = () => fill();

$('#save').onclick = async () => {
  stopMic();
  const btn = $('#save');
  // Un solo toque: si no hay nombre y hay IA, primero que lo rellene.
  if (!$('#nombre').value.trim() && cfg.key && ($('#nota').value.trim() || draft.fotoBlob)) { busy(btn, true, 'La IA lo está mirando…'); await fill(); busy(btn, false); }
  const nombre = $('#nombre').value.trim();
  if (!nombre) { toast('Ponle al menos un nombre.'); $('#nombre').focus(); return; }
  busy(btn, true, 'Guardando…');
  try {
    const old = draft.item, it = old ? { ...old } : { id: uid(), creado: Date.now() };
    Object.assign(it, { nombre, ubicacion: $('#ubicacion').value.trim(), descripcion: $('#descripcion').value.trim(), nota: $('#nota').value.trim(),
      etiquetas: $('#etiquetas').value.split(',').map(s => s.trim()).filter(Boolean), actualizado: Date.now() });
    if (draft.fotoBlob) { it.foto = uid(); await putFoto(it.foto, draft.fotoBlob); await loadUrl(it.foto); }
    let sid = draft.sitioId;
    if (draft.sitioBlob) { sid = uid(); await putFoto(sid, draft.sitioBlob); await loadUrl(sid); }
    it.sitio = sid ? { foto: sid, x: draft.x, y: draft.y } : null;
    await putItem(it);
    items = items.filter(i => i.id !== it.id).concat(it);
    if (old) await gcFotos([old.foto, old.sitio?.foto]);
    navigator.storage?.persist?.();
    toast('Guardado ✔');
    current = it.id; history.back();
  } catch { toast('No se ha podido guardar. Prueba otra vez.'); }
  busy(btn, false);
};

/* ---------- Detalle ---------- */
function fillDetail(id) {
  const it = items.find(i => i.id === id); if (!it) return false;
  current = id;
  $('#dNombre').textContent = it.nombre;
  $('#dUbic').textContent = it.ubicacion || 'Sin sitio apuntado';
  $('#dDesc').textContent = it.descripcion || '';
  const f = it.foto && urls.get(it.foto); $('#dFoto').hidden = !f; if (f) $('#dFoto').src = f;
  const s = it.sitio && urls.get(it.sitio.foto); $('#dPinBox').hidden = !s;
  if (s) { $('#dSitio').src = s; $('#dPin').hidden = it.sitio.x == null; Object.assign($('#dPin').style, { left: it.sitio.x * 100 + '%', top: it.sitio.y * 100 + '%' }); }
  $('#dFecha').textContent = 'Actualizado el ' + new Date(it.actualizado || it.creado).toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' });
  $('#del').textContent = 'Borrar'; delete $('#del').dataset.sure;
  return true;
}
function openDetail(id) { if (fillDetail(id)) go('detail'); }
$('#edit').onclick = () => openForm(items.find(i => i.id === current));
$('#moved').onclick = () => { openForm(items.find(i => i.id === current)); const u = $('#ubicacion'); u.select(); u.focus(); toast('Di o escribe dónde está ahora.'); };
$('#del').onclick = async () => {
  const b = $('#del');
  if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = '¿Seguro? Toca otra vez'; return; }
  const it = items.find(i => i.id === current);
  try { await delItem(it.id); items = items.filter(i => i.id !== it.id); await gcFotos([it.foto, it.sitio?.foto]); toast('Borrado'); history.back(); }
  catch { toast('No se ha podido borrar.'); }
};

/* ---------- Ajustes ---------- */
$('#goAjustes').onclick = () => { $('#key').value = cfg.key; $('#model').value = cfg.model; $('#keyMsg').textContent = ''; $('#bkMsg').textContent = ''; go('ajustes'); };
$('#saveKey').onclick = () => { cfg.key = $('#key').value.trim(); cfg.model = $('#model').value; $('#keyMsg').textContent = cfg.key ? 'Guardado. La IA ya está conectada.' : 'Guardado sin IA.'; };
$('#testKey').onclick = async () => {
  cfg.key = $('#key').value.trim(); cfg.model = $('#model').value;
  const b = $('#testKey'); busy(b, true, 'Probando…');
  try { await ia([{ type: 'text', text: 'Responde con nombre "ok", ubicacion "", descripcion "", etiquetas [].' }], FILL); $('#keyMsg').textContent = '✔ Funciona. La IA está conectada.'; }
  catch (e) { $('#keyMsg').textContent = iaError(e); }
  busy(b, false);
};
$('#export').onclick = async () => {
  const fotos = {};
  for (const id of refs()) { const b = await getFoto(id); if (b) fotos[id] = await b64(b); }
  const file = new File([JSON.stringify({ app: 'dondeesta', v: 1, items, fotos })], `trastero-${new Date().toLocaleDateString('sv')}.json`, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: file.name }); a.click();
  $('#bkMsg').textContent = `Copia con ${items.length} cosas descargada.`;
};
$('#import').onclick = () => $('#importIn').click();
$('#importIn').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const d = JSON.parse(await f.text());
    if (d.app !== 'dondeesta' || !Array.isArray(d.items)) throw 0;
    for (const [id, data] of Object.entries(d.fotos || {})) { const r = await fetch('data:image/jpeg;base64,' + data); await putFoto(id, await r.blob()); await loadUrl(id); }
    for (const it of d.items) if (it?.id && it?.nombre) { await putItem(it); items = items.filter(i => i.id !== it.id).concat(it); }
    $('#bkMsg').textContent = `Importadas ${d.items.length} cosas.`; render();
  } catch { $('#bkMsg').textContent = 'Ese archivo no es una copia válida.'; }
};

/* ---------- Arranque ---------- */
(async () => {
  try {
    items = await allItems();
    await Promise.all([...refs()].map(loadUrl));
  } catch { toast('No se puede acceder al almacenamiento del móvil.'); }
  render();
})();
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('sw.js');
