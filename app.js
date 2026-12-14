'use strict';
// LoGround page: draws the editor and sends input to Python (web_app.py Api), which owns the image and SAM.
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const view = $('#view'), stage = $('#stage'), img = $('#img'), ictx = img.getContext('2d');
const ui = $('#ui'), uctx = ui.getContext('2d');
const orig = document.createElement('canvas'), octx = orig.getContext('2d');  // untouched image, for Restore
const tmp = document.createElement('canvas'), tctx = tmp.getContext('2d');
const BRUSH_TOOLS = ['paint', 'erase', 'restore'];
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const V = { w: 0, h: 0, s: 1, tx: 0, ty: 0, fit: true };  // image size and view transform (screen = img * s + t)
let api, cfg = {}, tool = 'select', brushSize = 40, space = false, hover = null, busy = false;
let polys = [], boxes = [], band = null, pan = null, dragStart = null, stroke = null;
let queue = Promise.resolve();

const say = t => {
  if (!t) return;
  const s = $('#status');
  s.textContent = s.title = t;
  s.classList.toggle('err', t.startsWith('Error'));
};
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------- talking to Python (one call at a time, so edits and undo keep their order) ----------
function call(name, ...args) {
  const run = async () => {
    try {
      const r = await api[name](...args);
      if (r) await show(r);
      return r;
    } catch (e) { say('Error: ' + (e.message || e)); }
  };
  return (queue = queue.then(run));
}
async function slow(msg, name, ...args) {  // SAM / auto: show a busy cursor while the model works
  if (busy) return;
  busy = true; document.body.classList.add('busy'); say(msg);
  try { await call(name, ...args); } finally { busy = false; document.body.classList.remove('busy'); }
}
async function show(r) {
  if (r.fresh) await loadImage(r.fresh, true);
  else if (r.img) await loadImage(r.img, false);
  if (r.polys) { polys = r.polys; boxes = r.boxes; }
  if (r.cfg) applyCfg(r.cfg);
  if (r.thumbs) renderThumbs(r);
  if (r.all) renderGrid(r.all);
  if (r.page) go(r.page, false);
  say(r.msg);
  draw();
}
async function loadImage(src, fresh) {
  const im = new Image();
  im.src = src;
  await im.decode();
  if (fresh) {
    V.w = img.width = orig.width = im.width;
    V.h = img.height = orig.height = im.height;
    octx.drawImage(im, 0, 0);
    stage.style.width = V.w + 'px'; stage.style.height = V.h + 'px';
    $('#empty').hidden = true; stage.hidden = false;
    fit();
  }
  ictx.clearRect(0, 0, V.w, V.h);
  ictx.drawImage(im, 0, 0);
}

// ---------- pages, folders, saved objects ----------
function go(page, load = true) {
  for (const s of $$('.page')) s.hidden = s.id !== page;
  for (const b of $$('.nav-btn')) b.classList.toggle('on', b.dataset.page === page);
  lenses();  // the tool row was hidden on other pages, so place both
  if (page === 'saved' && load) call('saved_all');
}
function btn(cls, html, title) {
  const b = document.createElement('button');
  b.className = 'btn ' + cls; b.innerHTML = html; if (title) b.title = title;
  return b;
}
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function applyCfg(c) {
  cfg = c;
  const chips = $('#chips');
  chips.replaceChildren();
  for (const f of c.folders) {
    const name = f.split(/[\\/]/).filter(Boolean).pop() || f;
    const b = btn('chip' + (f === c.active ? ' on' : ''), `<span class="ic">&#xE8B7;</span>${esc(name)}`,
      f + '\nKlik kanan untuk menghapus dari Quick Access');
    b.onclick = () => call('open_from', f);
    b.oncontextmenu = e => { e.preventDefault(); showMenu([['Hapus dari Quick Access', () => call('remove_folder', f)]], e.clientX, e.clientY); };
    chips.append(b);
  }
  $('#saveDir').textContent = c.save_dir;
  $('#fill').checked = !!c.fill;
}
function renderThumbs(r) {
  $('#count').textContent = r.count;
  const box = $('#thumbs');
  box.replaceChildren();
  if (!r.thumbs.length) { box.innerHTML = '<span class="muted">Belum ada objek tersimpan.</span>'; return; }
  for (const t of r.thumbs) {
    const b = btn('thumb', `<img src="${t.src}" alt="">`, t.name);
    b.onclick = () => call('open_path', t.path);
    box.append(b);
  }
}
function renderGrid(all) {
  const grid = $('#grid');
  grid.replaceChildren();
  if (!all.length) { grid.innerHTML = '<span class="muted">Belum ada objek tersimpan.</span>'; return; }
  for (const t of all) {
    const b = btn('tile', `<img src="${t.src}" alt=""><span>${esc(t.name)}</span>`, t.name);
    b.onclick = () => call('open_path', t.path);
    grid.append(b);
  }
}

// ---------- menus ----------
const menu = $('#menu');
function showMenu(items, x, y, above = false) {
  menu.replaceChildren(...items.map(([text, fn]) => {
    const d = document.createElement('div');
    d.className = 'item'; d.textContent = text;
    d.onclick = () => { hideMenu(); fn(); };
    return d;
  }));
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
  menu.style.top = (above ? y - r.height - 6 : Math.min(y, innerHeight - r.height - 8)) + 'px';
}
const hideMenu = () => { menu.hidden = true; };

// ---------- view: zoom, pan, overlays ----------
function applyT() {
  stage.style.transform = `translate(${V.tx}px, ${V.ty}px) scale(${V.s})`;
  stage.style.backgroundSize = `${16 / V.s}px ${16 / V.s}px`;  // checker squares keep their size on screen
  $('#zoomLabel').innerHTML = `${Math.round(V.s * 100)}%&nbsp;&nbsp;▾`;
  draw();
}
function fit() {
  V.fit = true;
  if (!V.w) return applyT();
  const W = view.clientWidth, H = view.clientHeight;
  if (!W || !H) return;  // page hidden; ResizeObserver refits when it shows again
  V.s = Math.min(W / V.w, H / V.h);
  V.tx = (W - V.w * V.s) / 2; V.ty = (H - V.h * V.s) / 2;
  applyT();
}
function zoom(f, cx = view.clientWidth / 2, cy = view.clientHeight / 2) {
  if (!V.w || !view.clientWidth) return;
  const s = clamp(V.s * f, 0.02, 40);
  V.tx = cx - (cx - V.tx) * s / V.s; V.ty = cy - (cy - V.ty) * s / V.s;
  V.s = s; V.fit = false;
  applyT();
}
const zoomTo = s => zoom(s / V.s);
new ResizeObserver(() => {
  const d = devicePixelRatio;
  ui.width = view.clientWidth * d; ui.height = view.clientHeight * d;
  if (V.fit) fit(); else draw();
}).observe(view);

let raf = 0;
const draw = () => { if (!raf) raf = requestAnimationFrame(paint); };
function halo(color, dash) {  // white/red line with a dark halo, visible on light and dark pixels
  uctx.lineJoin = 'round';
  uctx.setLineDash([]); uctx.lineWidth = 3.5; uctx.strokeStyle = 'rgba(0,0,0,.59)'; uctx.stroke();
  uctx.setLineDash(dash ? [5, 4] : []); uctx.lineWidth = 1.6; uctx.strokeStyle = color; uctx.stroke();
  uctx.setLineDash([]);
}
function paint() {
  raf = 0;
  const d = devicePixelRatio;
  uctx.setTransform(d, 0, 0, d, 0, 0);
  uctx.clearRect(0, 0, ui.width, ui.height);
  if (!V.w) return;
  const X = x => x * V.s + V.tx, Y = y => y * V.s + V.ty;
  if (polys.length) {  // selected objects: faded red with an outline
    uctx.beginPath();
    for (const p of polys) {
      uctx.moveTo(X(p[0][0]), Y(p[0][1]));
      for (const q of p) uctx.lineTo(X(q[0]), Y(q[1]));
      uctx.closePath();
    }
    uctx.fillStyle = 'rgba(255,60,60,.37)';
    uctx.fill('nonzero');
    halo('rgb(255,120,120)');
  }
  if (boxes.length) {
    uctx.beginPath();
    for (const [x, y, w, h] of boxes) uctx.rect(X(x), Y(y), w * V.s, h * V.s);
    halo('#fff', true);
    uctx.fillStyle = '#fff'; uctx.strokeStyle = '#15151c'; uctx.lineWidth = 1;
    for (const [x, y, w, h] of boxes) {
      for (const [hx, hy] of [[0, 0], [.5, 0], [1, 0], [1, .5], [1, 1], [.5, 1], [0, 1], [0, .5]]) {
        const px = Math.round(X(x + w * hx)) - 4, py = Math.round(Y(y + h * hy)) - 4;
        uctx.fillRect(px, py, 8, 8); uctx.strokeRect(px + .5, py + .5, 7, 7);
      }
    }
  }
  if (band) {
    const [a, b] = band;
    uctx.beginPath();
    uctx.rect(X(Math.min(a.x, b.x)), Y(Math.min(a.y, b.y)), Math.abs(b.x - a.x) * V.s, Math.abs(b.y - a.y) * V.s);
    halo('#fff', true);
  }
  if (stroke && tool === 'paint') {  // live Brush Select stroke, same faded red as the selection
    uctx.beginPath();
    stroke.pts.forEach(([x, y], i) => i ? uctx.lineTo(X(x), Y(y)) : uctx.moveTo(X(x), Y(y)));
    if (stroke.pts.length === 1) uctx.lineTo(X(stroke.pts[0][0]) + .01, Y(stroke.pts[0][1]));
    uctx.lineCap = 'round'; uctx.lineJoin = 'round';
    uctx.lineWidth = 2 * stroke.r * V.s; uctx.strokeStyle = 'rgba(255,60,60,.43)'; uctx.stroke();
  }
  if (hover && BRUSH_TOOLS.includes(tool) && !pan) {
    uctx.beginPath();
    uctx.arc(hover.sx, hover.sy, brushSize / 2, 0, Math.PI * 2);
    halo('#fff');
  }
}

// ---------- canvas input ----------
function at(e) {
  const r = view.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top;
  return { sx, sy, x: (sx - V.tx) / V.s, y: (sy - V.ty) / V.s };
}
function cursor() { view.style.cursor = pan ? 'grabbing' : space ? 'grab' : ''; }
function brushSeg(a, b, r, restore) {  // preview of Erase / Restore; Python applies the same stroke on release
  const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - r)), y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) - r));
  const x1 = Math.min(V.w, Math.ceil(Math.max(a[0], b[0]) + r + 1)), y1 = Math.min(V.h, Math.ceil(Math.max(a[1], b[1]) + r + 1));
  if (x1 <= x0 || y1 <= y0) return;
  const line = c => { c.lineCap = 'round'; c.lineWidth = 2 * r; c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0] + (a[0] === b[0] && a[1] === b[1] ? .01 : 0), b[1]); c.stroke(); };
  ictx.save(); ictx.globalCompositeOperation = 'destination-out'; line(ictx); ictx.restore();
  if (!restore) return;
  tmp.width = x1 - x0; tmp.height = y1 - y0;
  tctx.drawImage(orig, x0, y0, tmp.width, tmp.height, 0, 0, tmp.width, tmp.height);
  tctx.globalCompositeOperation = 'destination-in';
  tctx.translate(-x0, -y0); line(tctx); tctx.setTransform(1, 0, 0, 1, 0, 0);
  tctx.globalCompositeOperation = 'source-over';
  ictx.drawImage(tmp, x0, y0);
}

view.addEventListener('contextmenu', e => e.preventDefault());
view.addEventListener('pointerenter', e => { hover = at(e); });
view.addEventListener('pointerleave', () => { hover = null; draw(); });
view.addEventListener('wheel', e => {
  e.preventDefault();
  const p = at(e);
  zoom(e.deltaY < 0 ? 1.25 : 0.8, p.sx, p.sy);
}, { passive: false });
view.addEventListener('pointerdown', e => {
  if (!V.w) return;
  view.setPointerCapture(e.pointerId);
  const p = at(e);
  if (e.button === 2 || e.button === 1 || (e.button === 0 && space)) { pan = p; cursor(); draw(); return; }
  if (e.button !== 0) return;
  if (tool === 'select') { dragStart = p; band = [p, p]; draw(); return; }
  const pt = [Math.floor(p.x), Math.floor(p.y)];
  stroke = { pts: [pt], r: Math.max(1, Math.round(brushSize / 2 / V.s)) };
  if (tool !== 'paint') brushSeg(pt, pt, stroke.r, tool === 'restore');
  draw();
});
view.addEventListener('pointermove', e => {
  const p = at(e);
  hover = p;
  if (pan) {
    V.tx += p.sx - pan.sx; V.ty += p.sy - pan.sy; V.fit = false; pan = p;
    return applyT();
  }
  if (dragStart) band = [dragStart, p];
  else if (stroke) {
    const pt = [Math.floor(p.x), Math.floor(p.y)], last = stroke.pts[stroke.pts.length - 1];
    if (pt[0] !== last[0] || pt[1] !== last[1]) {
      stroke.pts.push(pt);
      if (tool !== 'paint') brushSeg(last, pt, stroke.r, tool === 'restore');
    }
  }
  draw();
});
view.addEventListener('pointerup', e => {
  const p = at(e);
  if (pan) { pan = null; cursor(); draw(); return; }
  if (e.button !== 0) return;
  if (stroke) {
    const s = stroke;
    stroke = null;
    if (tool === 'paint') call('paint_select', s.pts, s.r).then(draw);
    else call('brush', s.pts, s.r, tool === 'restore');
    return;
  }
  if (!dragStart) return;
  const a = dragStart;
  dragStart = band = null;
  draw();
  if (busy) return;
  if (Math.max(Math.abs(p.x - a.x), Math.abs(p.y - a.y)) * V.s < 6) {  // a click, not a drag
    const x = Math.floor(p.x), y = Math.floor(p.y);
    if (x >= 0 && y >= 0 && x < V.w && y < V.h) slow('Menganalisis objek...', 'select_at', x, y);
    return;
  }
  const x0 = clamp(Math.min(a.x, p.x), 0, V.w), y0 = clamp(Math.min(a.y, p.y), 0, V.h);
  const x1 = clamp(Math.max(a.x, p.x), 0, V.w), y1 = clamp(Math.max(a.y, p.y), 0, V.h);
  if (x1 - x0 >= 1 && y1 - y0 >= 1) slow('Menganalisis objek...', 'select_box', Math.floor(x0), Math.floor(y0), Math.floor(x1), Math.floor(y1));
});

// drag a picture in from Explorer
for (const t of ['dragover', 'drop']) document.addEventListener(t, e => e.preventDefault());
view.addEventListener('drop', e => {
  const f = e.dataTransfer.files[0];
  if (!f) return;
  const rd = new FileReader();
  rd.onload = () => call('open_bytes', f.name, rd.result.split(',')[1]);
  rd.readAsDataURL(f);
});

// ---------- tools ----------
// liquid glass lens: one glass drop that slides between the buttons of a segmented group (.seg)
function moveLens(b) {
  if (!b) return;
  const l = b.parentElement.querySelector('.lens');
  l.style.cssText = `width:${b.offsetWidth}px;height:${b.offsetHeight}px;transform:translate(${b.offsetLeft}px,${b.offsetTop}px)`;
}
const lenses = () => { moveLens($('.tools .on')); moveLens($('.nav .on')); };
addEventListener('resize', lenses);
document.fonts.ready.then(lenses);
function setTool(name) {
  tool = name;
  for (const b of $$('.btn.tool[data-tool]')) b.classList.toggle('on', b.dataset.tool === name);
  moveLens($('.tools .on'));
  $('#brushBox').style.visibility = BRUSH_TOOLS.includes(name) ? 'visible' : 'hidden';
  draw();
}
const brushInput = $('#brush');
brushInput.addEventListener('input', () => {
  brushSize = +brushInput.value;
  brushInput.style.setProperty('--p', (brushSize - 4) / 196 * 100 + '%');
  draw();
});
brushInput.dispatchEvent(new Event('input'));

// ---------- buttons: water ripple + drop sound on every left press ----------
let actx, drop;
async function loadSound(url) {
  actx = new AudioContext();
  drop = await actx.decodeAudioData(await (await fetch(url)).arrayBuffer());
}
function playDrop() {
  if (!drop) return;
  if (actx.state === 'suspended') actx.resume();
  const s = actx.createBufferSource();
  s.buffer = drop; s.connect(actx.destination); s.start();
}
document.addEventListener('pointerdown', e => {
  if (!e.target.closest('#menu')) hideMenu();
  const b = e.target.closest('.btn');
  if (!b || b.disabled || e.button !== 0) return;
  playDrop();
  if (reduced.matches) return;
  const r = b.getBoundingClientRect(), size = Math.max(r.width, r.height) * 2.2;
  const s = document.createElement('span');
  s.className = 'ripple';
  s.style.cssText = `width:${size}px;height:${size}px;left:${e.clientX - r.left - size / 2}px;top:${e.clientY - r.top - size / 2}px`;
  b.append(s);
  setTimeout(() => s.remove(), 700);
}, true);
// mouse clicks don't leave a button focused (keyboard focus still shows a ring), so Space keeps panning
document.addEventListener('pointerup', e => { const b = e.target.closest('.btn'); if (b) setTimeout(() => b.blur()); });

const on = (id, fn) => $(id).addEventListener('click', fn);
for (const b of $$('[data-page]')) b.addEventListener('click', () => go(b.dataset.page));
for (const b of $$('.btn.tool[data-tool]')) b.addEventListener('click', () => setTool(b.dataset.tool));
on('#addFolder', () => call('add_folder'));
on('#pickFolder', () => call('pick_folder'));
on('#undo', () => call('undo'));
on('#redo', () => call('redo'));
on('#zoomOut', () => zoom(0.8));
on('#zoomIn', () => zoom(1.25));
on('#zoomLabel', e => {
  const r = e.currentTarget.getBoundingClientRect();
  showMenu([...[25, 50, 100, 200, 400, 800].map(p => [p + '%', () => zoomTo(p / 100)]), ['Pas layar (0)', fit]], r.left, r.top, true);
});
on('#delete', () => call('delete_selected'));
on('#saveSel', () => call('save_selected'));
on('#auto', () => slow('Menghapus background...', 'auto'));
on('#openProject', () => call('open_project_folder'));
on('#saveAs', () => call('save_as'));
on('#reset', () => call('reset_all'));
on('#closeTips', () => { $('#tips').hidden = true; });
on('#revealSaved', () => call('reveal_saved'));
on('#changeDir', () => call('change_save_dir'));
$('#fill').addEventListener('change', e => call('set_fill', e.target.checked));

// ---------- keyboard ----------
document.addEventListener('keydown', e => {
  if (e.key === ' ' && hover && !e.repeat) { space = true; cursor(); e.preventDefault(); return; }
  const k = e.key.toLowerCase();
  let fn = null;
  if (e.ctrlKey) {
    fn = { z: () => call(e.shiftKey ? 'redo' : 'undo'), y: () => call('redo'), o: () => call('open_from', cfg.active || ''),
      s: () => call(e.shiftKey ? 'save_as' : 'save_selected') }[k];
  } else if (!e.altKey) {
    fn = { delete: () => call('delete_selected'), escape: () => { hideMenu(); call('clear_sel'); },
      v: () => setTool('select'), b: () => setTool('paint'), e: () => setTool('erase'), r: () => setTool('restore'),
      '+': () => zoom(1.25), '=': () => zoom(1.25), '-': () => zoom(0.8), 0: fit }[k];
  }
  if (fn) { e.preventDefault(); fn(); }
});
document.addEventListener('keyup', e => { if (e.key === ' ') { space = false; cursor(); } });

// ---------- start ----------
setTool('select');
lenses();
window.addEventListener('pywebviewready', async () => {
  api = pywebview.api;
  const d = await api.init();
  $('#logo').src = d.logo;
  loadSound(d.sound);
  await show(d);
});
