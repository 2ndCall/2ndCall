'use strict';
// Kildeliste: lokale filer (MEDIA_DIR + innebygde testklipp), åpne strømmer som administrator har
// lagt i config/sources.json, og åpne http/https-adresser lagt til fra spillersiden (hvis påslått).
// Avspilling startes alltid med en kilde-ID. En adresse må først gjennom URL-vakten (urlguard.js),
// og klienten kan aldri få ffmpeg til å åpne en lokal sti.
// DRM-beskyttede tjenester støttes ikke og det finnes ingen kode for å omgå DRM.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { parseUrl, checkUrl, hostOf, CONFIG_SCHEMES, USER_SCHEMES } = require('./urlguard');

const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mkv', '.webm', '.mov', '.avi', '.ts', '.mpg', '.mpeg']);
const MAX_USER_SOURCES = 30;
const USER_FILE = 'kilder.json';

function scanDir(root, maxDepth = 3) {
  const out = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < maxDepth) walk(full, depth + 1); continue; }
      if (!e.isFile() || !VIDEO_EXT.has(path.extname(e.name).toLowerCase())) continue;
      out.push(full);
    }
  };
  walk(root, 1);
  return out.sort((a, b) => a.localeCompare(b, 'nb'));
}

function fileId(rel) {
  return 'fil-' + crypto.createHash('sha1').update(rel).digest('hex').slice(0, 12);
}

// Listen leses på nytt ved hver forespørsel; samme advarsel skal bare i loggen én gang.
const warned = new Set();
function warnOnce(log, msg) { if (warned.has(msg)) return; if (warned.size > 200) warned.clear(); warned.add(msg); log(msg); }

function loadConfigSources(configDir, log) {
  const file = path.join(configDir, 'sources.json');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  let list;
  try { list = JSON.parse(raw); } catch (e) { warnOnce(log, `[kilder] ${file} er ikke gyldig JSON: ${e.message}`); return []; }
  if (!Array.isArray(list)) { warnOnce(log, `[kilder] ${file} må være en JSON-liste`); return []; }
  const out = [];
  for (const item of list) {
    if (!item || typeof item.url !== 'string' || typeof item.title !== 'string') continue;
    // Administrator kan bruke rtsp/rtmp og innlogging i URL-en. Interne adresser (f.eks. et kamera på
    // eget nett) krever at oppføringen sier det uttrykkelig med "allowPrivate": true.
    let u;
    try { u = parseUrl(item.url, { schemes: CONFIG_SCHEMES, allowCredentials: true }); } catch (e) { warnOnce(log, `[kilder] hopper over «${item.title}» i sources.json: ${e.message}`); continue; }
    const id = 'aapen-' + String(item.id || crypto.createHash('sha1').update(u.href).digest('hex').slice(0, 12)).replace(/[^a-zA-Z0-9_-]/g, '');
    out.push(urlSource(id, item.title, u, { live: item.live === true, allowPrivate: item.allowPrivate === true, removable: false }));
  }
  return out;
}

function urlSource(id, title, u, { live = false, allowPrivate = false, removable = false } = {}) {
  const web = u.protocol === 'http:' || u.protocol === 'https:';
  return {
    id, title: String(title).slice(0, 120), kind: 'url', input: u.href, host: hostOf(u), loop: false, live, allowPrivate, removable,
    guarded: web && !allowPrivate, // all trafikk for denne kilden går gjennom URL-vakten (se urlguard.js)
  };
}

// ── Kilder brukeren har lagt til fra spillersiden (lagres i DATA_DIR/kilder.json) ──
function readUserFile(dataDir) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(dataDir, USER_FILE), 'utf8'));
    return Array.isArray(list) ? list.filter((x) => x && typeof x.url === 'string' && typeof x.title === 'string') : [];
  } catch { return []; }
}
function writeUserFile(dataDir, list) {
  const file = path.join(dataDir, USER_FILE);
  fs.writeFileSync(file + '.tmp', JSON.stringify(list, null, 2));
  fs.renameSync(file + '.tmp', file);
}
function loadUserSources(dataDir) {
  const out = [];
  for (const item of readUserFile(dataDir)) {
    let u;
    try { u = parseUrl(item.url, { schemes: USER_SCHEMES }); } catch { continue; } // filen kan være redigert for hånd: sjekk på nytt
    out.push(urlSource(userId(u), item.title, u, { live: item.live === true, removable: true }));
  }
  return out;
}
function userId(u) { return 'url-' + crypto.createHash('sha1').update(u.href).digest('hex').slice(0, 12); }

/** Legger til en URL-kilde fra spillersiden. Kaster Error med forklaring hvis den ikke er trygg. */
async function addUserSource(dataDir, { url, title, live }, opts = {}) {
  const u = await checkUrl(url, { schemes: USER_SCHEMES, lookup: opts.lookup });
  const list = readUserFile(dataDir);
  const id = userId(u);
  if (list.some((x) => { try { return userId(parseUrl(x.url)) === id; } catch { return false; } })) throw new Error('denne adressen ligger allerede i listen');
  if (list.length >= MAX_USER_SOURCES) throw new Error(`listen er full (maks ${MAX_USER_SOURCES} egne adresser) – fjern en først`);
  const clean = String(typeof title === 'string' ? title : '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
  const fallback = (hostOf(u) + decodeURIComponentSafe(u.pathname.replace(/\/$/, ''))).slice(0, 80);
  list.push({ url: u.href, title: clean || fallback, live: live === true, added: new Date().toISOString() });
  writeUserFile(dataDir, list);
  return urlSource(id, clean || fallback, u, { live: live === true, removable: true });
}
function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch { return s; } }

function removeUserSource(dataDir, id) {
  const list = readUserFile(dataDir);
  const keep = list.filter((x) => { try { return userId(parseUrl(x.url)) !== id; } catch { return false; } });
  if (keep.length === list.length) return false;
  writeUserFile(dataDir, keep);
  return true;
}

/**
 * @returns {{id:string,title:string,kind:'test'|'file'|'url',input:string,loop:boolean,live?:boolean,guarded?:boolean,allowPrivate?:boolean,removable?:boolean,host?:string}[]}
 */
function listSources({ mediaDir, configDir, dataDir, testMedia, log = () => {} }) {
  const out = [];
  for (const t of testMedia) {
    if (fs.existsSync(t.path)) out.push({ id: t.id, title: t.title, kind: 'test', input: t.path, loop: true });
  }
  let mediaRoot;
  try { mediaRoot = fs.realpathSync(mediaDir); } catch { mediaRoot = null; }
  if (mediaRoot) {
    for (const full of scanDir(mediaRoot)) {
      // Følg symlenker og avvis alt som ender utenfor mediemappen.
      let real;
      try { real = fs.realpathSync(full); } catch { continue; }
      if (real !== mediaRoot && !real.startsWith(mediaRoot + path.sep)) continue;
      const rel = path.relative(mediaRoot, full);
      out.push({ id: fileId(rel), title: rel, kind: 'file', input: real, loop: false });
    }
  }
  out.push(...loadConfigSources(configDir, log));
  if (dataDir) out.push(...loadUserSources(dataDir));
  return out;
}

module.exports = { listSources, addUserSource, removeUserSource, MAX_USER_SOURCES };
