'use strict';
// Kildeliste: kun lokale filer (MEDIA_DIR + innebygde testklipp) og åpne strømmer som
// administrator selv har lagt i config/sources.json. Klienten sender bare en kilde-ID;
// den kan aldri få ffmpeg til å åpne en vilkårlig sti eller URL.
// DRM-beskyttede tjenester støttes ikke og det finnes ingen kode for å omgå DRM.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mkv', '.webm', '.mov', '.avi', '.ts', '.mpg', '.mpeg']);
const URL_SCHEMES = new Set(['http:', 'https:', 'rtsp:', 'rtmp:']);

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

function loadConfigSources(configDir, log) {
  const file = path.join(configDir, 'sources.json');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  let list;
  try { list = JSON.parse(raw); } catch (e) { log(`[kilder] ${file} er ikke gyldig JSON: ${e.message}`); return []; }
  if (!Array.isArray(list)) { log(`[kilder] ${file} må være en JSON-liste`); return []; }
  const out = [];
  for (const item of list) {
    if (!item || typeof item.url !== 'string' || typeof item.title !== 'string') continue;
    let u;
    try { u = new URL(item.url); } catch { log(`[kilder] hopper over ugyldig URL: ${item.url}`); continue; }
    if (!URL_SCHEMES.has(u.protocol)) { log(`[kilder] hopper over ${item.url}: kun http/https/rtsp/rtmp er tillatt`); continue; }
    const id = 'aapen-' + String(item.id || crypto.createHash('sha1').update(item.url).digest('hex').slice(0, 12)).replace(/[^a-zA-Z0-9_-]/g, '');
    out.push({ id, title: item.title.slice(0, 120), kind: 'url', input: item.url, loop: false, live: item.live === true });
  }
  return out;
}

/**
 * @returns {{id:string,title:string,kind:'test'|'file'|'url',input:string,loop:boolean,live?:boolean}[]}
 */
function listSources({ mediaDir, configDir, testMedia, log = () => {} }) {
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
  return out;
}

module.exports = { listSources };
