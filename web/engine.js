/* engine.js - runs ffmpeg (WebAssembly) inside the browser. Files never leave the user's PC. */
import { FFmpeg } from './vendor/ffmpeg/index.js';

const CORE_VERSION = '0.12.10';
const CDN = `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/esm`;
const LOCAL = new URL('./vendor/core', import.meta.url).href;

let ff = null, loading = null, logHandler = null, progHandler = null;
let mounts = new Map();          // File -> mount dir
let mountSeq = 0;
// ffmpeg can only do one thing at a time: a tiny priority scheduler.
// prio 2 = reading a file the user just opened, 1 = exports, 0 = background analysis.
const tasks = []; let busy = false, currentOwner = null;

async function blobURL(url, type, onProgress) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Could not download ${url} (${r.status})`);
  const total = +r.headers.get('content-length') || 0;
  if (!r.body || !onProgress) return URL.createObjectURL(new Blob([await r.arrayBuffer()], { type }));
  const reader = r.body.getReader(); const chunks = []; let got = 0;
  for (; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length;
    onProgress(got, total);
  }
  return URL.createObjectURL(new Blob(chunks, { type }));
}

async function pickBase() {
  // Android app: the engine is bundled inside the APK.
  if (window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) return LOCAL;
  // Website: use a self-hosted copy in ./vendor/core if it exists, otherwise the jsDelivr CDN.
  try {
    const r = await fetch(LOCAL + '/ffmpeg-core.js', { method: 'HEAD' });
    if (r.ok && /javascript/.test(r.headers.get('content-type') || '')) return LOCAL;
  } catch { }
  return CDN;
}

export function isLoaded() { return !!ff; }

export async function load(onProgress) {
  if (ff) return ff;
  if (loading) return loading;
  loading = (async () => {
    const f = new FFmpeg();
    f.on('log', ({ message }) => logHandler && logHandler(message));
    f.on('progress', ({ time }) => progHandler && time > 0 && progHandler(time / 1e6));
    const base = await pickBase();
    const coreURL = await blobURL(base + '/ffmpeg-core.js', 'text/javascript');
    const wasmURL = await blobURL(base + '/ffmpeg-core.wasm', 'application/wasm', onProgress);
    await f.load({ coreURL, wasmURL });
    ff = f; mounts = new Map();
    return f;
  })();
  try { return await loading; } finally { loading = null; }
}

function serial(fn, { prio = 1, owner = null } = {}) {
  return new Promise((resolve, reject) => {
    const i = tasks.findIndex(t => t.prio < prio);
    const t = { fn, prio, owner, resolve, reject };
    if (i < 0) tasks.push(t); else tasks.splice(i, 0, t);
    pump();
  });
}
async function pump() {
  if (busy || !tasks.length) return;
  const t = tasks.shift(); busy = true; currentOwner = t.owner;
  try {
    if (t.owner && t.owner.cancelled) throw new Error('Cancelled');
    t.resolve(await t.fn());
  } catch (e) { t.reject(e); }
  finally { busy = false; currentOwner = null; pump(); }
}

async function pathOf(file) {
  if (mounts.has(file)) return mounts.get(file);
  const dir = `/m${++mountSeq}`;
  await ff.createDir(dir);
  await ff.mount('WORKERFS', { files: [file] }, dir);
  const p = `${dir}/${file.name}`;
  mounts.set(file, p);
  return p;
}

export async function forget(file) {
  if (!ff || !mounts.has(file)) return;
  const p = mounts.get(file); mounts.delete(file);
  const dir = p.slice(0, p.lastIndexOf('/'));
  await serial(async () => { if (!ff) return; try { await ff.unmount(dir); await ff.deleteDir(dir); } catch { } }, { prio: 2 });
}

/* Cancel everything belonging to `owner` (an export job). If its ffmpeg command is running
   right now the engine is killed and reloads (from browser cache) for the next task. */
export function cancelOwner(owner) {
  owner.cancelled = true;
  if (currentOwner === owner && ff) {
    try { ff.terminate(); } catch { }
    ff = null; mounts = new Map();
    return true;
  }
  return false;
}

const tToSec = (h, m, s) => +h * 3600 + +m * 60 + +s;

/* Run one ffmpeg command. `files` maps placeholder names to File objects: {IN: file}
   and args may use '$IN'. Returns {code, log}. */
async function runRaw(args, files, { dur = 0, onProgress } = {}) {
  await load();
  const subst = {};
  for (const [k, f] of Object.entries(files || {})) if (f) subst['$' + k] = await pathOf(f);
  const real = args.map(a => (typeof a === 'string' && subst[a]) ? subst[a] : String(a));
  const log = [];
  logHandler = m => {
    log.push(m); if (log.length > 600) log.shift();
    const mt = /time=\s*(\d+):(\d+):([\d.]+)/.exec(m);
    if (mt && dur && onProgress) onProgress(Math.min(1, tToSec(mt[1], mt[2], mt[3]) / dur));
  };
  progHandler = t => dur && onProgress && onProgress(Math.min(1, t / dur));
  try {
    // ffmpeg.wasm keeps global state (e.g. log level) between runs, so always set it explicitly
    const lvl = real.includes('-v') ? [] : ['-v', 'info'];
    const code = await ff.exec(['-hide_banner', '-nostdin', ...lvl, ...real]);
    return { code, log };
  } finally { logHandler = null; progHandler = null; }
}

function errText(log) {
  const bad = log.filter(l => /error|invalid|could not|cannot|unable|not supported|no such|failed/i.test(l));
  return (bad.slice(-3).join(' | ') || log.slice(-3).join(' | ') || 'ffmpeg failed').slice(0, 400);
}

export function run(args, files, opts = {}) {
  return serial(async () => {
    const r = await runRaw(['-y', ...args], files, opts);
    if (r.code !== 0) throw new Error(errText(r.log));
    return r.log;
  }, { prio: 1, owner: opts.owner });
}

/* ---------------------------------------------------------------- probe */
export function probe(file) {
  return serial(async () => {
    const { log } = await runRaw(['-i', '$IN'], { IN: file });
    return parseInfo(log, file);
  }, { prio: 2 });
}

export function parseInfo(log, file) {
  const txt = log.join('\n');
  const info = { duration: 0, size: file ? file.size : 0, bitrate: 0, format: '', has_video: false, has_audio: false,
    streams: [], audio_tracks: 0, log: txt };
  const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(txt);
  if (d) info.duration = tToSec(d[1], d[2], d[3]);
  const br = /Duration:.*bitrate: (\d+) kb\/s/.exec(txt);
  if (br) info.bitrate = +br[1] * 1000;
  const fm = /Input #0, (.+?), from/.exec(txt);
  if (fm) info.format = fm[1];
  const rot = /rotation of (-?[\d.]+) degrees/.exec(txt);
  const re = /Stream #0:(\d+)(?:\[0x[0-9a-f]+\])?(?:\((\w+)\))?: (Video|Audio|Subtitle|Data|Attachment): (.*)/g;
  let m;
  while ((m = re.exec(txt))) {
    const [, idx, lang, type, rest] = m;
    const s = { index: +idx, type: type.toLowerCase(), lang, desc: rest.trim() };
    const codec = (rest.match(/^(\w+)/) || [])[1];
    s.codec = codec;
    s.profile = (rest.match(/^\w+ \(([^)]+)\)/) || [])[1];
    const kb = rest.match(/(\d+) kb\/s/); s.bitrate = kb ? +kb[1] * 1000 : 0;
    info.streams.push(s);
    if (type === 'Video' && !/attached pic/.test(rest) && !info.video) {
      const wh = rest.match(/, (\d{2,5})x(\d{2,5})/);
      const fps = rest.match(/([\d.]+) fps/) || rest.match(/([\d.]+) tbr/);
      const parts = rest.split(', ');
      info.video = { codec, profile: s.profile, width: wh ? +wh[1] : 0, height: wh ? +wh[2] : 0,
        fps: fps ? +fps[1] : 25, pix_fmt: (parts[1] || '').split('(')[0].trim(), bitrate: s.bitrate,
        rotation: rot ? Math.round(+rot[1]) : 0 };
      info.has_video = true;
    }
    if (type === 'Audio') {
      info.audio_tracks++;
      if (!info.audio) {
        const hz = rest.match(/(\d+) Hz/); const parts = rest.split(', ');
        info.audio = { codec, sample_rate: hz ? +hz[1] : 0, layout: (parts[2] || '').trim(), bitrate: s.bitrate };
        info.has_audio = true;
      }
    }
  }
  if (!info.has_video && !info.has_audio) throw new Error('No audio or video stream found - is this a media file?');
  return info;
}

/* ---------------------------------------------------------------- analysis */
export function keyframes(file) {
  return serial(async () => {
    const r = await runRaw(['-y', '-v', 'error', '-i', '$IN', '-map', '0:v:0', '-c', 'copy', '-f', 'framecrc', '/kf.txt'], { IN: file });
    if (r.code !== 0) return [];
    const txt = new TextDecoder().decode(await ff.readFile('/kf.txt'));
    await ff.deleteFile('/kf.txt').catch(() => { });
    const tb = /#tb 0: (\d+)\/(\d+)/.exec(txt);
    const unit = tb ? +tb[1] / +tb[2] : 1 / 1000;
    let minPts = Infinity; const kf = [];
    for (const line of txt.split('\n')) {
      if (!line || line[0] === '#') continue;
      const p = line.split(',');
      const pts = +p[2];
      if (!isFinite(pts)) continue;
      if (pts < minPts) minPts = pts;
      if (!/F=0x/.test(line) || /F=0x[0-9a-f]*[13579bdf]\b/i.test(line)) kf.push(pts);
    }
    return [...new Set(kf.map(p => Math.round((p - minPts) * unit * 1e4) / 1e4))].sort((a, b) => a - b);
  }, { prio: 0 });
}

export function waveform(file, dur, buckets = 6000) {
  return serial(async () => {
    const rate = dur > 3600 ? 1000 : 2000;
    const r = await runRaw(['-y', '-v', 'error', '-i', '$IN', '-map', '0:a:0', '-ac', '1', '-ar', String(rate), '-f', 's16le', '/w.raw'], { IN: file });
    if (r.code !== 0) return [];
    const buf = await ff.readFile('/w.raw');
    await ff.deleteFile('/w.raw').catch(() => { });
    const a = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 2));
    const n = a.length; if (!n) return [];
    buckets = Math.min(buckets, n);
    const peaks = new Float32Array(buckets); let top = 1;
    for (let b = 0; b < buckets; b++) {
      const i0 = Math.floor(b * n / buckets), i1 = Math.floor((b + 1) * n / buckets);
      let m = 0; for (let i = i0; i < i1; i++) { const v = a[i] < 0 ? -a[i] : a[i]; if (v > m) m = v; }
      peaks[b] = m; if (m > top) top = m;
    }
    return Array.from(peaks, v => Math.sqrt(v / top));
  }, { prio: 0 });
}

/* ---------------------------------------------------------------- outputs */
export async function takeOutput(name, mime = 'application/octet-stream', owner = null) {
  return serial(async () => {
    const data = await ff.readFile('/' + name);
    await ff.deleteFile('/' + name).catch(() => { });
    return new Blob([data], { type: mime });
  }, { owner });
}
export function writeText(name, text, owner = null) { return serial(() => ff.writeFile('/' + name, text), { owner }); }
export function removeFile(name) { return serial(async () => { if (ff) await ff.deleteFile('/' + name).catch(() => { }); }); }
export function probeOutput(name, owner = null) {
  return serial(async () => {
    const { log } = await runRaw(['-i', '/' + name], {});
    try { return parseInfo(log); } catch { return null; }
  }, { owner });
}
