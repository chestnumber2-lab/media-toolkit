/* Media Toolkit (web edition) - everything runs in the browser with ffmpeg.wasm. */
import * as E from './engine.js';

const $ = id => document.getElementById(id);
const video = $('video');
const track = $('track');
const wrap = $('tlWrap');

const S = {
  file: null, info: null, dur: 0, fps: 25, isVideo: true, ready: false,
  start: 0, end: 0, zoom: 1, kf: [], peaks: [], snap: false,
  tool: 'trim', removes: [], audFile: null, audInfo: null, objUrl: null,
  playMode: null, token: 0, results: [], jobSeq: 0,
};

/* ---------------------------------------------------------------- utils */
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmt(t, ms = true) {
  if (!isFinite(t) || t < 0) t = 0;
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const ss = ms ? s.toFixed(3).padStart(6, '0') : String(Math.floor(s)).padStart(2, '0');
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m).padStart(2, '0')) + ':' + ss;
}
function parseT(str) {
  str = String(str).trim().replace(',', '.');
  if (!str) return NaN;
  const p = str.split(':').map(Number);
  if (p.some(isNaN) || p.length > 3) return NaN;
  return p.reduce((a, b) => a * 60 + b, 0);
}
function fsize(b) {
  if (!b && b !== 0) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (b >= 1024 && i < 4) { b /= 1024; i++; }
  return b.toFixed(i < 2 ? 0 : 1) + ' ' + u[i];
}
const kbps = b => b ? Math.round(b / 1000) + ' kbps' : '—';
const fnum = x => (+x).toFixed(3);
function fts(sec) {
  sec = Math.max(0, sec); const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = Math.floor(sec % 60);
  const p = n => String(n).padStart(2, '0');
  return h ? `${p(h)}h${p(m)}m${p(s)}s` : `${p(m)}m${p(s)}s`;
}
const extOf = n => ((/\.[^.]+$/.exec(n) || ['.mp4'])[0]).toLowerCase();
const stemOf = n => n.replace(/\.[^.]+$/, '').replace(/[^\w.\- ()\[\]]+/g, '_').slice(0, 80) || 'file';
let toastTimer;
function toast(msg, ok = false) {
  const t = $('toast'); t.textContent = msg; t.className = 'toast' + (ok ? ' ok' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 5000);
}
const minGap = () => Math.max(0.04, 1 / (S.fps || 25));
const once = (el, ev, ms = 8000) => new Promise(res => {
  const t = setTimeout(() => { el.removeEventListener(ev, h); res(false); }, ms);
  const h = () => { clearTimeout(t); el.removeEventListener(ev, h); res(true); };
  el.addEventListener(ev, h);
});


/* ---------------------------------------------------------------- Android app: save & share */
const NATIVE = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
const SAVE_DIR = 'MediaToolkit';
function chunkToBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1] || '');
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}
/* Writes a Blob to Documents/MediaToolkit on the phone in 3 MB pieces (keeps memory low).
   Falls back to the app cache if Documents isn't writable. Returns {uri, where}. */
async function saveToPhone(blob, name, onProgress) {
  const { Filesystem } = window.Capacitor.Plugins;
  try { await Filesystem.requestPermissions(); } catch { }
  const CH = 3 * 1024 * 1024;   // multiple of 3 so base64 pieces join cleanly
  const tryDir = async (directory, path) => {
    for (let pos = 0; pos < blob.size || pos === 0; pos += CH) {
      const data = await chunkToBase64(blob.slice(pos, pos + CH));
      if (pos === 0) await Filesystem.writeFile({ path, data, directory, recursive: true });
      else await Filesystem.appendFile({ path, data, directory });
      onProgress && onProgress(Math.min(1, (pos + CH) / blob.size));
      if (blob.size === 0) break;
    }
    return (await Filesystem.getUri({ path, directory })).uri;
  };
  try {
    return { uri: await tryDir('DOCUMENTS', `${SAVE_DIR}/${name}`), where: `Documents/${SAVE_DIR}` };
  } catch (e) {
    return { uri: await tryDir('CACHE', name), where: 'app storage (use Share to keep it)' };
  }
}
async function shareFile(uri, name) {
  try { await window.Capacitor.Plugins.Share.share({ title: name, files: [uri], dialogTitle: 'Share ' + name }); }
  catch (e) { if (!/cancel/i.test(String(e && e.message))) toast('Could not share: ' + (e && e.message || e)); }
}

/* ---------------------------------------------------------------- tools */
document.querySelectorAll('#tools button').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));
function setTool(t) {
  S.tool = t;
  document.querySelectorAll('#tools button').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
  document.querySelectorAll('.tool').forEach(p => p.classList.toggle('hidden', p.dataset.panel !== t));
  if (t === 'info') renderInfo();
  renderRemoved(); updateSel();
}
function applyMediaType() {
  document.querySelectorAll('#tools button[data-video]').forEach(b => b.disabled = !S.isVideo);
  if (!S.isVideo && ['audiotrack', 'compress', 'frame'].includes(S.tool)) setTool('trim');
  document.querySelectorAll('.vonly').forEach(e => e.classList.toggle('hidden', !S.isVideo));
  $('extractTitle').textContent = S.isVideo ? 'Extract audio' : 'Convert / extract audio';
  $('snapWrap').classList.toggle('hidden', !S.isVideo);
  track.classList.toggle('audio', !S.isVideo);
  $('audioArt').classList.toggle('hidden', S.isVideo);
  const c = S.info?.audio?.codec;
  $('exCopyHint').textContent = c ? `keeps the ${c.toUpperCase()} track exactly` : 'exact copy of the track';
}
function setRunEnabled() { document.querySelectorAll('[data-run]').forEach(b => b.disabled = !S.ready); }
function engineChip(t) { $('stEng').textContent = 'Engine: ' + t; }

/* ---------------------------------------------------------------- open file */
$('fileInput').addEventListener('change', e => { openFile(e.target.files[0]); e.target.value = ''; });
['dragenter', 'dragover'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); $('drop').classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); if (ev === 'drop' || !e.relatedTarget) $('drop').classList.remove('over'); }));
document.addEventListener('drop', e => { const f = e.dataTransfer?.files?.[0]; if (f) openFile(f); });

function resetState() {
  if (S.file) E.forget(S.file);
  if (S.audFile) E.forget(S.audFile);
  if (S.objUrl) URL.revokeObjectURL(S.objUrl);
  Object.assign(S, { file: null, info: null, dur: 0, fps: 25, ready: false, start: 0, end: 0, kf: [], peaks: [],
    removes: [], audFile: null, audInfo: null, objUrl: null, playMode: null });
  S.token++;
  video.removeAttribute('src'); video.load();
  $('thumbs').innerHTML = ''; $('cutList').innerHTML = ''; $('cutSummary').textContent = '';
  $('gallery').querySelectorAll('a').forEach(a => URL.revokeObjectURL(a.href)); $('gallery').innerHTML = '';
  $('atStatus').textContent = 'No audio file chosen'; showMsg('');
  $('infoBox').innerHTML = 'Load a file first.';
  S.zoom = 1; $('zoom').value = 1;
  setRunEnabled();
}

async function openFile(f) {
  if (!f) return;
  resetState();
  const tok = S.token;
  S.file = f;
  S.isVideo = !(f.type.startsWith('audio') || /\.(mp3|m4a|wav|flac|aac|ogg|opus|wma)$/i.test(f.name));
  $('drop').classList.add('hidden'); $('editor').classList.remove('hidden');
  $('fName').textContent = f.name; $('fName').title = f.name;
  $('fMeta').textContent = fsize(f.size);
  S.objUrl = URL.createObjectURL(f);
  video.src = S.objUrl;
  applyMediaType(); layout();
  if (f.size > 2 * 1024 ** 3) toast('Large file: trimming and cut-out work, but re-encoding tools may run out of browser memory.');

  $('upWrap').classList.remove('hidden'); $('upBar').style.width = '0';
  try {
    if (!E.isLoaded()) {
      $('upText').textContent = 'Loading video engine…'; engineChip('loading…');
      await E.load((got, total) => {
        if (tok !== S.token) return;
        $('upBar').style.width = (total ? got / total * 100 : 50) + '%';
        $('upText').textContent = `Loading video engine ${fsize(got)}${total ? ' / ' + fsize(total) : ''} (first time only)`;
      });
    }
    engineChip('ready');
    if (tok !== S.token) return;
    $('upText').textContent = 'Reading file…'; $('upBar').style.width = '100%';
    const info = await E.probe(f);
    if (tok !== S.token) return;
    onReady(info);
  } catch (e) {
    if (tok !== S.token) return;
    const loaded = E.isLoaded();
    engineChip(loaded ? 'ready' : 'failed');
    const msg = loaded ? e.message : 'Could not load the video engine (' + e.message + '). Check the internet connection and reload the page.';
    $('upText').textContent = 'Error: ' + msg;
    toast(msg);
  }
}

$('closeFile').addEventListener('click', () => {
  resetState();
  $('editor').classList.add('hidden'); $('drop').classList.remove('hidden');
});

function onReady(I) {
  const tok = S.token;
  S.info = I; S.isVideo = I.has_video; S.ready = true;
  S.dur = I.duration || video.duration || 0;
  S.fps = I.video?.fps || 25;
  if (!(S.end > 0) || S.end > S.dur) S.end = S.dur;
  if (S.start >= S.end) S.start = 0;
  const v = I.video, a = I.audio;
  $('fMeta').textContent = [fsize(I.size), fmt(S.dur, false),
    v ? `${v.width}×${v.height} ${String(v.codec).toUpperCase()} ${v.fps} fps` : null,
    a ? `${String(a.codec).toUpperCase()} audio` : 'no audio'].filter(Boolean).join(' · ');
  $('upText').textContent = 'Ready ✓';
  setTimeout(() => tok === S.token && $('upWrap').classList.add('hidden'), 2000);
  applyMediaType(); setRunEnabled(); layout();
  if (S.isVideo) {
    E.keyframes(S.file).then(k => { if (tok !== S.token) return; S.kf = k; drawCanvas(); updateSel(); }).catch(() => { });
    makeThumbs(tok);
  }
  if (I.has_audio) E.waveform(S.file, S.dur).then(p => { if (tok !== S.token) return; S.peaks = p; drawCanvas(); }).catch(() => { });
  if (S.tool === 'info') renderInfo();
}

/* thumbnails are made in the browser with a hidden video element */
async function makeThumbs(tok) {
  const n = clamp(Math.round(wrap.clientWidth / 100), 10, 40);
  const v = document.createElement('video');
  v.muted = true; v.preload = 'auto'; v.src = S.objUrl;
  if (!(await once(v, 'loadeddata')) || !v.videoWidth) return;
  const c = document.createElement('canvas'); c.height = 96; c.width = Math.round(96 * v.videoWidth / v.videoHeight);
  const ctx = c.getContext('2d'), box = $('thumbs');
  for (let i = 0; i < n; i++) {
    if (tok !== S.token) return;
    v.currentTime = (i + 0.5) * S.dur / n;
    await once(v, 'seeked', 5000);
    ctx.drawImage(v, 0, 0, c.width, c.height);
    const img = new Image(); img.src = c.toDataURL('image/jpeg', 0.7); img.draggable = false;
    img.style.left = (i / n * 100) + '%'; img.style.width = (100 / n) + '%';
    box.appendChild(img);
  }
  v.removeAttribute('src'); v.load();
}

function showMsg(m) { const e = $('playerMsg'); e.textContent = m; e.classList.toggle('hidden', !m); }
video.addEventListener('error', () => {
  if (!video.getAttribute('src')) return;
  showMsg('Your browser cannot preview this format (e.g. HEVC or some AVI/MKV files). You can still type Start/End times and export, or use Compress to make a playable MP4.');
});
video.addEventListener('loadedmetadata', () => {
  if (!S.info) {
    S.dur = isFinite(video.duration) ? video.duration : 0;
    if (!S.end) { S.start = 0; S.end = S.dur; }
    if (video.videoWidth === 0 && !/^video/.test(S.file?.type || '')) { S.isVideo = false; applyMediaType(); }
  }
  layout();
});

/* ---------------------------------------------------------------- timeline drawing */
const pct = t => (S.dur ? clamp(t / S.dur, 0, 1) * 100 : 0) + '%';
function layout() { track.style.width = (S.zoom * 100) + '%'; drawCanvas(); updateSel(); updatePlayhead(); renderRemoved(); }
window.addEventListener('resize', () => layout());

function drawCanvas() {
  const cv = $('tlCanvas'), w = track.clientWidth, h = track.clientHeight;
  if (!w) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cw = Math.min(Math.round(w * dpr), 16000);
  cv.width = cw; cv.height = Math.round(h * dpr);
  const ctx = cv.getContext('2d');
  ctx.setTransform(cw / w, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const D = S.dur;
  ctx.fillStyle = '#12171d'; ctx.fillRect(0, 0, w, 20);
  if (!D) return;
  const pps = w / D;
  const steps = [0.04, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
  const step = steps.find(s => s * pps >= 80) || 7200, minor = step / 5;
  ctx.fillStyle = '#4a5563';
  for (let t = 0; t <= D; t += minor) ctx.fillRect(Math.round(t * pps), 15, 1, 5);
  ctx.fillStyle = '#8b96a5'; ctx.font = '10px Segoe UI, system-ui, sans-serif'; ctx.textBaseline = 'top';
  for (let t = 0; t <= D + 1e-6; t += step) {
    const x = Math.round(t * pps);
    ctx.fillRect(x, 10, 1, 10);
    let label = fmt(t, false);
    if (step < 1) label = fmt(t).replace(/0+$/, '').replace(/\.$/, '');
    ctx.fillText(label, x + 3, 2);
  }
  const top = S.isVideo ? 78 : 22, bot = h - 3, mid = (top + bot) / 2, amp = (bot - top) / 2;
  ctx.fillStyle = '#0b0f13'; ctx.fillRect(0, top - 2, w, bot - top + 4);
  const P = S.peaks, n = P.length;
  if (n) {
    ctx.fillStyle = S.isVideo ? 'rgba(43,179,163,.6)' : 'rgba(43,179,163,.85)';
    if (n >= w) {
      for (let x = 0; x < w; x++) {
        const i0 = Math.floor(x * n / w), i1 = Math.max(i0 + 1, Math.floor((x + 1) * n / w));
        let m = 0; for (let i = i0; i < i1; i++) if (P[i] > m) m = P[i];
        const hh = Math.max(1, m * amp); ctx.fillRect(x, mid - hh, 1, hh * 2);
      }
    } else {
      const bw = w / n;
      for (let i = 0; i < n; i++) { const hh = Math.max(1, P[i] * amp); ctx.fillRect(i * bw, mid - hh, Math.max(1, bw - .4), hh * 2); }
    }
  } else if (S.info && !S.info.has_audio) {
    ctx.fillStyle = '#4a5563'; ctx.fillText('no audio track', 8, mid - 5);
  }
  if (S.isVideo && S.kf.length) {
    ctx.fillStyle = 'rgba(255,213,138,.9)';
    for (const t of S.kf) ctx.fillRect(Math.round(t * pps), 68, 1.5, 8);
  }
}

function prevKf(t) {
  const k = S.kf; if (!k.length) return t;
  let lo = 0, hi = k.length - 1, r = k[0];
  while (lo <= hi) { const m = (lo + hi) >> 1; if (k[m] <= t + 0.0005) { r = k[m]; lo = m + 1; } else hi = m - 1; }
  return r;
}
function nearestKf(t) {
  const k = S.kf; if (!k.length) return t;
  const p = prevKf(t); const nx = k[k.indexOf(p) + 1];
  return (nx !== undefined && nx - t < t - p) ? nx : p;
}

function updateSel() {
  $('hStart').style.left = pct(S.start); $('hEnd').style.left = pct(S.end);
  $('sel').style.left = pct(S.start);
  $('sel').style.width = (S.dur ? (S.end - S.start) / S.dur * 100 : 0) + '%';
  $('dimL').style.width = pct(S.start);
  $('dimR').style.left = pct(S.end); $('dimR').style.right = '0';
  if (document.activeElement !== $('inStart')) $('inStart').value = fmt(S.start);
  if (document.activeElement !== $('inEnd')) $('inEnd').value = fmt(S.end);
  $('selLen').textContent = S.dur ? fmt(S.end - S.start) : '—';
  const lossless = S.isVideo && S.kf.length && S.tool === 'trim' && !$('trimExact').checked;
  const k = lossless ? prevKf(S.start) : S.start;
  const show = lossless && S.start - k > 0.01;
  $('ghost').style.display = show ? 'block' : 'none';
  $('ghost').style.left = pct(k);
  $('kfNote').classList.toggle('hidden', !show);
  if (show) $('kfNote').textContent = `Lossless cut will start at ${fmt(k)} (the keyframe ${(S.start - k).toFixed(2)} s before your IN marker, dashed line). Tick "Snap to keyframes" to see it exactly, or "Frame-exact cut" to cut precisely.`;
}
function updatePlayhead() {
  const t = video.currentTime || 0;
  $('playhead').style.left = pct(t);
  $('tCur').textContent = fmt(t);
  $('tDur').textContent = fmt(S.dur);
}

/* ---------------------------------------------------------------- interaction */
function xToT(x) { const r = track.getBoundingClientRect(); return clamp((x - r.left) / r.width, 0, 1) * S.dur; }
let seekReq = null;
function seek(t) {
  seekReq = clamp(t, 0, S.dur);
  requestAnimationFrame(() => { if (seekReq !== null) { video.currentTime = seekReq; seekReq = null; updatePlayhead(); } });
}
let drag = null;
track.addEventListener('pointerdown', e => {
  if (!S.dur || e.button > 0) return;
  const t = xToT(e.clientX), tg = e.target;
  if ($('hStart').contains(tg)) drag = { type: 'start' };
  else if ($('hEnd').contains(tg)) drag = { type: 'end' };
  else if (tg === $('sel')) drag = { type: 'move', off: t - S.start, len: S.end - S.start, x0: e.clientX, moved: false };
  else { drag = { type: 'seek' }; seek(t); }
  S.playMode = null;
  track.setPointerCapture(e.pointerId);
  e.preventDefault();
});
track.addEventListener('pointermove', e => {
  if (!drag) return;
  let t = xToT(e.clientX);
  if (drag.type === 'start') { if (S.snap) t = nearestKf(t); S.start = clamp(t, 0, S.end - minGap()); seek(S.start); }
  else if (drag.type === 'end') { S.end = clamp(t, S.start + minGap(), S.dur); seek(S.end); }
  else if (drag.type === 'move') {
    if (Math.abs(e.clientX - drag.x0) > 3) drag.moved = true;
    if (drag.moved) {
      let s = clamp(t - drag.off, 0, S.dur - drag.len);
      if (S.snap) s = clamp(nearestKf(s), 0, S.dur - drag.len);
      S.start = s; S.end = s + drag.len; seek(S.start);
    }
  } else seek(t);
  updateSel();
  const r = wrap.getBoundingClientRect();
  if (e.clientX > r.right - 30) wrap.scrollLeft += 20;
  else if (e.clientX < r.left + 30) wrap.scrollLeft -= 20;
});
track.addEventListener('pointerup', e => { if (drag?.type === 'move' && !drag.moved) seek(xToT(e.clientX)); drag = null; });

$('snap').addEventListener('change', e => {
  S.snap = e.target.checked;
  if (S.snap && S.kf.length) { S.start = nearestKf(S.start); if (S.start >= S.end) S.start = prevKf(S.end - minGap()); updateSel(); }
});
$('trimExact').addEventListener('change', updateSel);
$('zoom').addEventListener('input', e => {
  S.zoom = +e.target.value; layout();
  wrap.scrollLeft = (video.currentTime / (S.dur || 1)) * track.clientWidth - wrap.clientWidth / 2;
});

function setStartAt(t) {
  if (S.snap) t = nearestKf(t);
  t = clamp(t, 0, S.dur - minGap());
  if (t >= S.end - minGap()) S.end = clamp(t + Math.max(S.end - S.start, 1), t + minGap(), S.dur);
  S.start = t; updateSel();
}
function setEndAt(t) {
  t = clamp(t, minGap(), S.dur);
  if (t <= S.start + minGap()) S.start = clamp(t - Math.max(S.end - S.start, 1), 0, t - minGap());
  S.end = t; updateSel();
}
$('setStart').addEventListener('click', () => setStartAt(video.currentTime));
$('setEnd').addEventListener('click', () => setEndAt(video.currentTime));
$('selAll').addEventListener('click', () => { S.start = 0; S.end = S.dur; updateSel(); });
for (const [id, isStart] of [['inStart', true], ['inEnd', false]]) {
  const el = $(id);
  const apply = () => {
    const t = parseT(el.value);
    if (isNaN(t)) toast('Time format: mm:ss.mmm or hh:mm:ss.mmm');
    else if (isStart) { setStartAt(t); seek(S.start); } else { setEndAt(t); seek(S.end); }
    el.blur(); updateSel();
  };
  el.addEventListener('keydown', e => { if (e.key === 'Enter') apply(); if (e.key === 'Escape') { el.blur(); updateSel(); } });
  el.addEventListener('change', apply);
}

function togglePlay() { if (!video.getAttribute('src')) return; if (video.paused) { S.playMode = null; video.play(); } else video.pause(); }
function step(d) { video.pause(); S.playMode = null; seek((video.currentTime || 0) + d); }
$('bPlay').addEventListener('click', togglePlay);
$('bBack').addEventListener('click', () => step(-1 / S.fps));
$('bFwd').addEventListener('click', () => step(1 / S.fps));
function playSelection() { if (!S.dur) return; S.playMode = 'sel'; video.currentTime = S.start; video.play(); }
$('bPlaySel').addEventListener('click', playSelection);
video.addEventListener('play', () => $('bPlay').innerHTML = '&#10074;&#10074;');
video.addEventListener('pause', () => $('bPlay').innerHTML = '&#9654;');
video.addEventListener('seeked', updatePlayhead);

function loop() {
  if (!video.paused) {
    const t = video.currentTime;
    if (S.playMode === 'sel' && t >= S.end) { video.pause(); video.currentTime = S.end; S.playMode = null; }
    if (S.playMode === 'cut') {
      const r = S.removes.find(r => t >= r[0] - 0.02 && t < r[1]);
      if (r) { if (r[1] >= S.dur - 0.05) { video.pause(); S.playMode = null; } else video.currentTime = r[1]; }
    }
    updatePlayhead();
    if (S.zoom > 1) {
      const x = t / S.dur * track.clientWidth;
      if (x < wrap.scrollLeft || x > wrap.scrollLeft + wrap.clientWidth - 20) wrap.scrollLeft = x - 40;
    }
  }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

document.addEventListener('keydown', e => {
  if (/INPUT|SELECT|TEXTAREA/.test(e.target.tagName) && !['checkbox', 'radio', 'range'].includes(e.target.type)) return;
  if (!S.dur || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key;
  if (k === ' ') togglePlay();
  else if (k === 'ArrowLeft') step(e.shiftKey ? -1 : -1 / S.fps);
  else if (k === 'ArrowRight') step(e.shiftKey ? 1 : 1 / S.fps);
  else if (k === 'i' || k === 'I') setStartAt(video.currentTime);
  else if (k === 'o' || k === 'O') setEndAt(video.currentTime);
  else if (k === 'p' || k === 'P') playSelection();
  else if (k === 'Home') { video.pause(); seek(S.start); }
  else if (k === 'End') { video.pause(); seek(S.end); }
  else if ((k === 'g' || k === 'G') && S.isVideo) grab();
  else return;
  e.preventDefault();
});

/* ---------------------------------------------------------------- cut out list */
$('addCut').addEventListener('click', () => {
  if (!S.dur) return;
  const all = [...S.removes, [S.start, S.end]].sort((a, b) => a[0] - b[0]);
  const m = [];
  for (const r of all) { if (m.length && r[0] <= m[m.length - 1][1]) m[m.length - 1][1] = Math.max(m[m.length - 1][1], r[1]); else m.push([...r]); }
  S.removes = m; renderCuts(); renderRemoved();
});
function renderCuts() {
  const ul = $('cutList'); ul.innerHTML = '';
  S.removes.forEach((r, i) => {
    const li = document.createElement('li');
    li.innerHTML = `<span>${fmt(r[0])} → ${fmt(r[1])}</span><span class="muted">${(r[1] - r[0]).toFixed(2)} s</span><button title="Remove from list">&#10005;</button>`;
    const sp = li.querySelector('span'); sp.style.cursor = 'pointer';
    sp.onclick = () => { S.start = r[0]; S.end = r[1]; updateSel(); seek(r[0]); };
    li.querySelector('button').onclick = () => { S.removes.splice(i, 1); renderCuts(); renderRemoved(); };
    ul.appendChild(li);
  });
  const rem = S.removes.reduce((a, r) => a + r[1] - r[0], 0);
  $('cutSummary').textContent = S.removes.length ? `Removing ${fmt(rem)} · result ≈ ${fmt(S.dur - rem)}` : 'No parts marked yet.';
}
function renderRemoved() {
  const L = $('removedLayer'); L.innerHTML = '';
  if (S.tool !== 'cutout') return;
  for (const r of S.removes) {
    const d = document.createElement('div');
    d.style.left = pct(r[0]); d.style.width = ((r[1] - r[0]) / S.dur * 100) + '%';
    L.appendChild(d);
  }
}
$('previewCut').addEventListener('click', () => {
  if (!S.removes.length) return toast('Add a part to remove first');
  S.playMode = 'cut'; video.currentTime = 0; video.play();
});

/* ---------------------------------------------------------------- replacement audio */
document.querySelectorAll('input[name=atMode]').forEach(r => r.addEventListener('change', () =>
  $('atReplace').classList.toggle('hidden', document.querySelector('input[name=atMode]:checked').value !== 'replace')));
$('atFile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  if (S.audFile) { E.forget(S.audFile); S.audFile = null; S.audInfo = null; }
  $('atStatus').textContent = 'Reading ' + f.name + '…';
  try {
    const info = await E.probe(f);
    if (!info.has_audio) { $('atStatus').textContent = 'That file has no audio track.'; return; }
    S.audFile = f; S.audInfo = info;
    $('atStatus').textContent = `✓ ${f.name} · ${String(info.audio.codec).toUpperCase()} · ${fmt(info.duration, false)}`;
  } catch (err) { $('atStatus').textContent = 'Could not read that file: ' + err.message; }
});

/* ---------------------------------------------------------------- operations (ffmpeg commands) */
const MP4_LIKE = ['.mp4', '.m4v', '.mov', '.m4a', '.3gp'];
const MP4_AUDIO_OK = ['aac', 'mp3', 'ac3', 'eac3', 'alac'];
const AUDIO_EXT = { aac: '.m4a', alac: '.m4a', mp3: '.mp3', ac3: '.ac3', eac3: '.eac3', flac: '.flac', opus: '.opus', vorbis: '.ogg' };
const MIME = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg' };
const faststart = ext => MP4_LIKE.includes(ext) ? ['-movflags', '+faststart'] : [];
const venc = level => ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', String({ high: 18, balanced: 23, small: 28 }[level] || 23), '-pix_fmt', 'yuv420p'];

function segArgs(C, s, e, accurate, ext) {
  const a = ['-ss', fnum(s), '-i', '$IN', '-t', fnum(e - s)];
  if (accurate && C.isVideo) a.push('-map', '0:v:0', '-map', '0:a?', ...venc('high'), '-c:a', 'aac', '-b:a', '192k');
  else a.push('-map', '0:v?', '-map', '0:a?', '-c', 'copy', '-avoid_negative_ts', 'make_zero');
  return [...a, ...faststart(ext)];
}

const OPS = {
  async trim(J, p, prog, C) {
    const ext = extOf(C.file.name), s = p.start, e = p.end;
    const tmp = `o${J.n}${ext}`;
    await E.run([...segArgs(C, s, e, p.accurate, ext), '/' + tmp], { IN: C.file }, { dur: e - s, onProgress: prog, owner: J });
    return { tmp, name: `${stemOf(C.file.name)}_trim_${fts(s)}-${fts(e)}${p.accurate ? '_exact' : ''}${ext}`, lossless: !p.accurate };
  },
  async cutout(J, p, prog, C) {
    const dur = C.dur, ext = extOf(C.file.name);
    const keep = []; let cur = 0;
    for (const [a, b] of p.remove) { if (a - cur > 0.05) keep.push([cur, a]); cur = Math.max(cur, b); }
    if (dur - cur > 0.05) keep.push([cur, dur]);
    if (!keep.length) throw new Error('Nothing left after removing those parts');
    const tmp = `o${J.n}${ext}`, name = `${stemOf(C.file.name)}_edited${p.accurate ? '_exact' : ''}${ext}`;
    if (keep.length === 1) {
      await E.run([...segArgs(C, keep[0][0], keep[0][1], p.accurate, ext), '/' + tmp], { IN: C.file }, { dur: keep[0][1] - keep[0][0], onProgress: prog, owner: J });
      return { tmp, name, lossless: !p.accurate };
    }
    const total = keep.reduce((x, [a, b]) => x + b - a, 0);
    const parts = []; let done = 0;
    try {
      for (let i = 0; i < keep.length; i++) {
        const [a, b] = keep[i], part = `p${J.n}_${i}${ext}`, span = 0.9 * (b - a) / total;
        await E.run([...segArgs(C, a, b, p.accurate, ext), '/' + part], { IN: C.file }, { dur: b - a, onProgress: x => prog(done + span * x), owner: J });
        done += span; parts.push(part);
      }
      await E.writeText(`l${J.n}.txt`, parts.map(x => `file '/${x}'\n`).join(''), J);
      await E.run(['-f', 'concat', '-safe', '0', '-i', `/l${J.n}.txt`, '-map', '0', '-c', 'copy', ...faststart(ext), '/' + tmp], {}, { dur: total, onProgress: x => prog(0.9 + 0.1 * x), owner: J });
    } finally {
      for (const x of parts) await E.removeFile(x);
      await E.removeFile(`l${J.n}.txt`);
    }
    return { tmp, name, lossless: !p.accurate };
  },
  async extract(J, p, prog, C) {
    if (!C.info.has_audio) throw new Error('This file has no audio track');
    const a = []; let s = 0, e = C.dur;
    if (p.use_range) { s = p.start; e = p.end; a.push('-ss', fnum(s)); }
    a.push('-i', '$IN'); if (p.use_range) a.push('-t', fnum(e - s));
    a.push('-map', '0:a:0', '-vn', '-sn', '-dn');
    const codec = C.info.audio.codec || ''; let ext;
    if (p.format === 'mp3') { a.push('-c:a', 'libmp3lame', '-b:a', p.bitrate + 'k'); ext = '.mp3'; }
    else if (p.format === 'wav') { a.push('-c:a', 'pcm_s16le'); ext = '.wav'; }
    else { ext = codec.startsWith('pcm_') ? '.wav' : (AUDIO_EXT[codec] || '.mka'); a.push('-c:a', 'copy'); }
    const tmp = `o${J.n}${ext}`;
    await E.run([...a, ...faststart(ext), '/' + tmp], { IN: C.file }, { dur: e - s, onProgress: prog, owner: J });
    return { tmp, name: `${stemOf(C.file.name)}_audio${p.use_range ? `_${fts(s)}-${fts(e)}` : ''}${ext}`, lossless: p.format === 'copy' };
  },
  async audiotrack(J, p, prog, C) {
    const ext = extOf(C.file.name), tmp = `o${J.n}${ext}`;
    let a, name;
    if (p.mode === 'replace') {
      const ac = C.audInfo.audio.codec;
      let ok = !MP4_LIKE.includes(ext) || MP4_AUDIO_OK.includes(ac);
      if (ext === '.webm') ok = ['opus', 'vorbis'].includes(ac);
      a = ['-i', '$IN', '-i', '$AUD', '-map', '0:v', '-map', '1:a:0', '-c:v', 'copy',
        ...(ok ? ['-c:a', 'copy'] : ext === '.webm' ? ['-c:a', 'libopus', '-b:a', '160k'] : ['-c:a', 'aac', '-b:a', '192k'])];
      if (p.shortest) a.push('-shortest');
      name = `${stemOf(C.file.name)}_newaudio${ext}`;
    } else {
      a = ['-i', '$IN', '-map', '0:v', '-c', 'copy', '-an'];
      name = `${stemOf(C.file.name)}_noaudio${ext}`;
    }
    await E.run([...a, ...faststart(ext), '/' + tmp], { IN: C.file, AUD: C.audFile }, { dur: C.dur, onProgress: prog, owner: J });
    return { tmp, name, lossless: true };
  },
  async compress(J, p, prog, C) {
    const a = []; let s = 0, e = C.dur;
    if (p.use_range) { s = p.start; e = p.end; a.push('-ss', fnum(s)); }
    a.push('-i', '$IN'); if (p.use_range) a.push('-t', fnum(e - s));
    a.push('-map', '0:v:0', '-map', '0:a?', ...venc(p.quality));
    if ([360, 480, 720, 1080].includes(p.height)) a.push('-vf', `scale=-2:'min(${p.height},ih)'`);
    a.push('-c:a', 'aac', '-b:a', p.quality === 'small' ? '128k' : '160k', '-movflags', '+faststart');
    const tmp = `o${J.n}.mp4`;
    await E.run([...a, '/' + tmp], { IN: C.file }, { dur: e - s, onProgress: prog, owner: J });
    return { tmp, name: `${stemOf(C.file.name)}_${p.height ? p.height + 'p' : 'orig'}_${p.quality}${p.use_range ? `_${fts(s)}-${fts(e)}` : ''}.mp4` };
  },
};

/* ---------------------------------------------------------------- jobs (one at a time) */
const radio = n => document.querySelector(`input[name=${n}]:checked`).value;
const OP_LABEL = { trim: 'Trim', cutout: 'Cut out', extract: 'Extract audio', audiotrack: 'Audio track', compress: 'Compress' };
function buildParams(op) {
  const range = { start: S.start, end: S.end };
  switch (op) {
    case 'trim': return { ...range, accurate: $('trimExact').checked };
    case 'cutout':
      if (!S.removes.length) throw new Error('Add at least one part to the remove list first');
      return { remove: S.removes.map(r => [...r]), accurate: $('cutExact').checked };
    case 'extract': return { ...range, format: radio('exFmt'), bitrate: +$('exBr').value, use_range: $('exRange').checked };
    case 'audiotrack': {
      const mode = radio('atMode');
      if (mode === 'replace' && !S.audFile) throw new Error('Choose the replacement audio file first');
      return { mode, shortest: $('atShort').checked };
    }
    case 'compress': return { ...range, height: +$('cpH').value, quality: radio('cpQ'), use_range: $('cpRange').checked };
  }
}
document.querySelectorAll('[data-run]').forEach(b => b.addEventListener('click', () => queueJob(b.dataset.run)));
setRunEnabled();

let jobChain = Promise.resolve();
function queueJob(op) {
  if (!S.ready) return toast('Wait until the file is ready');
  let params;
  try { params = buildParams(op); } catch (e) { return toast(e.message); }
  // snapshot the file context so later changes in the UI don't affect a queued job
  const ctx = { file: S.file, info: S.info, dur: S.dur, isVideo: S.isVideo, audFile: S.audFile, audInfo: S.audInfo };
  const J = { n: ++S.jobSeq, op, status: 'queued', progress: 0, src: S.file.name, params, ctx };
  S.results.unshift(J); renderResults();
  jobChain = jobChain.then(() => runJob(J));
}

let renderPending = false;
function renderSoon() { if (!renderPending) { renderPending = true; requestAnimationFrame(() => { renderPending = false; renderResults(); }); } }

async function runJob(J) {
  if (J.status === 'cancelled') return;
  J.status = 'running'; renderResults();
  const t0 = performance.now();
  try {
    const out = await OPS[J.op](J, J.params, x => { J.progress = x; renderSoon(); }, J.ctx);
    let oinfo = null;
    try { oinfo = await E.probeOutput(out.tmp, J); } catch { }
    const blob = await E.takeOutput(out.tmp, MIME[extOf(out.name)] || 'application/octet-stream', J);
    Object.assign(J, { status: 'done', progress: 1, name: out.name, url: URL.createObjectURL(blob), size: blob.size,
      lossless: out.lossless, odur: oinfo?.duration, seconds: ((performance.now() - t0) / 1000).toFixed(1) });
    if (NATIVE) {
      J.saving = 0; renderResults();
      try {
        const r = await saveToPhone(blob, out.name, x => { J.saving = x; renderSoon(); });
        J.uri = r.uri; J.where = r.where; J.saving = null;
        URL.revokeObjectURL(J.url); J.url = null;   // free the memory copy
        toast(`Saved to ${r.where}`, true);
      } catch (err) { J.saving = null; toast('Could not save: ' + (err && err.message || err)); }
    } else toast('Ready: ' + out.name, true);
  } catch (e) {
    if (J.status !== 'cancelled') { J.status = 'error'; J.message = /terminate/i.test(e.message) ? 'Cancelled' : e.message; }
  }
  renderResults();
}

function renderResults() {
  const box = $('resList');
  if (!S.results.length) { box.className = 'muted small'; box.textContent = 'Nothing exported yet.'; return; }
  box.className = '';
  box.innerHTML = S.results.map(R => {
    const working = R.status === 'queued' || R.status === 'running';
    let meta = '';
    if (R.status === 'done') {
      const parts = [fsize(R.size)];
      if (R.odur) parts.push(fmt(R.odur, false));
      if (R.op === 'compress') parts.push(`${Math.round((1 - R.size / R.ctx.info.size) * 100)}% smaller`);
      if (R.lossless) parts.push('no re-encode');
      if (R.where) parts.push('saved in ' + R.where);
      parts.push(`took ${R.seconds}s`);
      meta = parts.join(' · ');
    } else if (R.status === 'error' || R.status === 'cancelled') meta = R.message || 'Cancelled';
    else meta = R.status === 'queued' ? 'Waiting in queue…' : `Working… ${Math.round(R.progress * 100)}%`;
    return `<div class="res ${R.status === 'error' ? 'err' : ''}">
      <div class="rn">${esc(R.name || (OP_LABEL[R.op] + ' · ' + R.src))}</div>
      <div class="rm">${esc(meta)}</div>
      ${working ? `<div class="rb"><div style="width:${R.progress * 100}%"></div></div>` : ''}
      <div class="ra">
        ${R.status === 'done' && !NATIVE ? `<a class="btn primary small" href="${R.url}" download="${esc(R.name)}">&#8595; Download</a>` : ''}
        ${R.status === 'done' && NATIVE && R.uri ? `<button class="btn primary small" data-share="${R.n}">Share / open</button>` : ''}
        ${R.status === 'done' && NATIVE && R.saving != null ? `<span class="muted">Saving ${Math.round(R.saving * 100)}%…</span>` : ''}
        ${working ? `<button class="btn small" data-cancel="${R.n}">Cancel</button>` : ''}
      </div></div>`;
  }).join('');
}
$('resList').addEventListener('click', e => {
  const sh = +e.target.dataset?.share;
  if (sh) { const R = S.results.find(r => r.n === sh); if (R && R.uri) shareFile(R.uri, R.name); return; }
  const n = +e.target.dataset?.cancel; if (!n) return;
  const J = S.results.find(r => r.n === n); if (!J) return;
  J.status = 'cancelled'; J.message = 'Cancelled';
  if (E.cancelOwner(J)) {   // its ffmpeg command was running: the engine restarts from browser cache
    engineChip('restarting…');
    E.load().then(() => engineChip('ready')).catch(() => engineChip('failed'));
  }
  renderResults();
});
$('clearRes').addEventListener('click', () => {
  S.results.filter(r => r.status !== 'queued' && r.status !== 'running').forEach(r => r.url && URL.revokeObjectURL(r.url));
  S.results = S.results.filter(r => r.status === 'queued' || r.status === 'running');
  renderResults();
});

/* ---------------------------------------------------------------- frame grab */
$('grab').addEventListener('click', grab);
function grab() {
  if (!video.videoWidth) return toast('No video frame to grab yet');
  const t = video.currentTime, c = document.createElement('canvas');
  c.width = video.videoWidth; c.height = video.videoHeight;
  c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
  const ext = $('fgFmt').value, mime = ext === 'png' ? 'image/png' : 'image/jpeg';
  c.toBlob(b => {
    if (!b) return toast('Could not capture this frame');
    const url = URL.createObjectURL(b);
    const name = `${stemOf(S.file?.name || 'video')}_frame_${fmt(t).replace(/[:.]/g, '-')}.${ext}`;
    const a = document.createElement('a');
    a.href = url; a.download = name; a.title = 'Download again';
    a.innerHTML = `<img src="${url}" alt=""><span>${fmt(t)} · ${c.width}×${c.height}</span>`;
    $('gallery').prepend(a);
    if (NATIVE) {
      a.removeAttribute('download');
      a.onclick = ev => ev.preventDefault();
      saveToPhone(b, name).then(r => {
        a.onclick = ev => { ev.preventDefault(); shareFile(r.uri, name); };
        a.title = 'Share';
        toast(`Frame saved to ${r.where}`, true);
      }).catch(err => toast('Could not save: ' + (err && err.message || err)));
    } else a.click();
  }, mime, 0.95);
}

/* ---------------------------------------------------------------- media info */
function renderInfo() {
  const box = $('infoBox');
  if (!S.info) { box.innerHTML = S.file ? 'Available once the file is ready.' : 'Load a file first.'; return; }
  const I = S.info, v = I.video, a = I.audio;
  const row = (k, val) => `<tr><td>${k}</td><td>${esc(val ?? '—')}</td></tr>`;
  let h = '<table class="info"><tr class="h"><td colspan="2">General</td></tr>' +
    row('File', S.file.name) + row('Container', I.format) + row('Duration', fmt(I.duration)) +
    row('Size', fsize(I.size)) + row('Overall bitrate', kbps(I.bitrate)) + row('Streams', I.streams.length);
  if (v) h += '<tr class="h"><td colspan="2">Video</td></tr>' + row('Codec', `${String(v.codec).toUpperCase()}${v.profile ? ' (' + v.profile + ')' : ''}`) +
    row('Resolution', `${v.width} × ${v.height}`) + row('Frame rate', v.fps + ' fps') + row('Pixel format', v.pix_fmt) +
    row('Bitrate', kbps(v.bitrate)) + row('Rotation', v.rotation ? v.rotation + '°' : 'none') +
    row('Keyframes', S.kf.length ? `${S.kf.length} (about every ${(I.duration / S.kf.length).toFixed(1)} s)` : 'reading…');
  if (a) h += '<tr class="h"><td colspan="2">Audio</td></tr>' + row('Codec', String(a.codec).toUpperCase()) +
    row('Sample rate', a.sample_rate + ' Hz') + row('Channels', a.layout) + row('Bitrate', kbps(a.bitrate)) + row('Audio tracks', I.audio_tracks);
  I.streams.forEach(s => {
    h += `<tr class="h"><td colspan="2">Stream #${s.index} · ${esc(s.type)}${s.lang ? ' (' + esc(s.lang) + ')' : ''}</td></tr>` + row('Details', s.desc);
  });
  h += '</table><details><summary>Full technical details (ffmpeg output)</summary><pre>' + esc(I.log) + '</pre></details>';
  box.className = ''; box.innerHTML = h;
}
