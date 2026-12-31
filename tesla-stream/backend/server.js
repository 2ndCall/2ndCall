'use strict';
// tesla-stream backend
//   WS   /ws/video    binær MPEG1-TS (+ små JSON-tekstmeldinger: hello/run/state/clock/pong/audio)
//   GET  /audio.mp3   separat lydstrøm (MP3, lav bitrate)
//   GET  /health      helsesjekk
//   GET  /api/sources | /api/status      POST /api/start | /api/stop | /api/probe-report
//   POST /api/sources/add {url,title} | /api/sources/remove {id}   (åpne http/https-adresser, se urlguard.js)
//   GET  / og /probe  frontend
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Streamer, MP3_FRAME_SECONDS, MP3_ENCODER_DELAY_SECONDS, MP3_DECODER_DELAY_SECONDS } = require('./streamer');
const { listSources, addUserSource, removeUserSource } = require('./sources');
const { createEgressProxy } = require('./urlguard');
const testmedia = require('./testmedia');

// ── Konfigurasjon ─────────────────────────────────────────────────────────
function intEnv(name, def, min, max) {
  const n = parseInt(process.env[name] || '', 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}
function bitrateEnv(name, def) {
  const m = /^(\d+)\s*k?$/i.exec((process.env[name] || '').trim());
  return m ? parseInt(m[1], 10) : def;
}
const MPEG1_FPS = [24, 25, 30, 50, 60];
const MP3_KBPS = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192];
const nearest = (list, v) => list.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));

const cfg = {
  port: intEnv('PORT', 8080, 1, 65535),
  mediaDir: process.env.MEDIA_DIR || path.join(__dirname, '..', 'media'),
  configDir: process.env.CONFIG_DIR || path.join(__dirname, '..', 'config'),
  testMediaDir: process.env.TESTMEDIA_DIR || '/tmp/testmedia',
  dataDir: process.env.DATA_DIR || path.join(__dirname, '..', 'data'),
  accessToken: (process.env.ACCESS_TOKEN || '').trim(),
  videoWidth: intEnv('VIDEO_WIDTH', 960, 160, 1920),
  videoFps: nearest(MPEG1_FPS, intEnv('VIDEO_FPS', 24, 1, 60)),
  videoBitrate: bitrateEnv('VIDEO_BITRATE', 1500) + 'k',
  audioBitrate: nearest(MP3_KBPS, bitrateEnv('AUDIO_BITRATE', 64)) * 1000,
  idleTimeoutS: intEnv('IDLE_TIMEOUT_S', 60, 5, 86400),
  maxClients: intEnv('MAX_CLIENTS', 4, 1, 64),
  generateTestMedia: (process.env.GENERATE_TEST_MEDIA || 'true').toLowerCase() !== 'false',
  debugTestMedia: (process.env.DEBUG_TEST_MEDIA || 'false').toLowerCase() === 'true', // ekstra diagnoseklipp (1 bilde/1 pip)
};
// Kan adresser legges til fra spillersiden? «auto» = bare når siden er beskyttet med ACCESS_TOKEN,
// slik at ikke hvem som helst på internett kan få serveren til å hente og omkode strømmer.
const urlInputMode = (process.env.ALLOW_URL_INPUT || 'auto').trim().toLowerCase();
cfg.allowUrlInput = urlInputMode === 'true' || (urlInputMode !== 'false' && !!cfg.accessToken);
const WS_MAX_BUFFERED = 2 * 1024 * 1024;   // treg videoklient: hopp over data til køen er tømt
const AUDIO_MAX_BUFFERED = 256 * 1024;     // treg lydklient: koble fra
const PUBLIC_DIR = path.join(__dirname, 'public');
const STARTED_AT = Date.now();

function log(msg) { console.log(`${new Date().toISOString()} ${msg}`); }

// ── Tilstand ──────────────────────────────────────────────────────────────
const streamer = new Streamer(cfg, log);
const videoClients = new Set();   // {ws, cid, run, sent, dropped, alive}
const audioClients = new Set();   // {res, cid, run, startFrame, bytes}
const testDefs = testmedia.definitions(cfg.testMediaDir, cfg.debugTestMedia);
let testMediaState = cfg.generateTestMedia ? 'lager' : 'av';
let lastClientAt = Date.now();
// Siste rapport fra /probe lagres på datavolumet, slik at den overlever omstart av containeren.
const PROBE_REPORT_FILE = path.join(cfg.dataDir, 'probe-rapport.json');
let lastProbeReport = null;
try { lastProbeReport = JSON.parse(fs.readFileSync(PROBE_REPORT_FILE, 'utf8')); } catch { /* ingen rapport lagret ennå */ }
let shuttingDown = false;

function sources() {
  return listSources({ mediaDir: cfg.mediaDir, configDir: cfg.configDir, dataDir: cfg.dataDir, testMedia: cfg.generateTestMedia ? testDefs : [], log });
}
// Det klienten får vite om en kilde. Selve adressen/stien sendes aldri ut (den kan inneholde innlogging).
function publicSource({ id, title, kind, loop, host, removable }) {
  return { id, title, kind, loop, host: host || undefined, removable: removable || undefined };
}
const addTimes = []; // enkel brems: maks 30 forsøk på å legge til adresser per minutt
function publicStatus() {
  return { ...streamer.snapshot(), clients: { video: videoClients.size, audio: audioClients.size }, serverTime: Date.now() };
}

// ── Tilgangskontroll (valgfri, slås på med ACCESS_TOKEN) ─────────────────
const tokenHash = cfg.accessToken ? crypto.createHash('sha256').update('tesla-stream:' + cfg.accessToken).digest('hex') : null;
function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function isAuthed(req) {
  if (!tokenHash) return true;
  const c = parseCookies(req).ts_auth;
  if (c && safeEqual(c, tokenHash)) return true;
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') && safeEqual(h.slice(7).trim(), cfg.accessToken);
}
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // ikke-nettleser (curl, helsesjekk)
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

// ── HTTP-hjelpere ─────────────────────────────────────────────────────────
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.txt': 'text/plain; charset=utf-8' };
const STATIC = new Map([
  ['/', 'index.html'], ['/probe', 'probe.html'],
  ['/app.js', 'app.js'], ['/probe.js', 'probe.js'], ['/stream-client.js', 'stream-client.js'], ['/style.css', 'style.css'],
  ['/vendor/jsmpeg.min.js', 'vendor/jsmpeg.min.js'], ['/vendor/JSMPEG-LICENSE.txt', 'vendor/JSMPEG-LICENSE.txt'],
]);
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function sendFile(res, file, cache) {
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'ikke funnet' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': cache });
    res.end(data);
  });
}
function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (d) => { size += d.length; if (size > limit) { reject(new Error('for stor forespørsel')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new Error('ugyldig JSON')); } });
    req.on('error', reject);
  });
}
const LOGIN_PAGE = `<!doctype html><html lang="nb"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>tesla-stream – tilgangskode</title><body style="font:18px system-ui,sans-serif;background:#0d1117;color:#e6edf3;display:grid;place-items:center;min-height:100vh;margin:0">
<form method="get" style="display:grid;gap:12px;width:min(90vw,360px)"><label for="t">Tilgangskode</label>
<input id="t" name="token" type="password" autocomplete="current-password" required style="font:inherit;padding:12px;border-radius:8px;border:1px solid #30363d;background:#161b22;color:inherit">
<button style="font:inherit;padding:12px;border-radius:8px;border:0;background:#2f81f7;color:#fff">Logg inn</button></form></body></html>`;

// ── HTTP-ruter ────────────────────────────────────────────────────────────
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/health' && req.method === 'GET') {
    const snap = streamer.snapshot();
    const mem = process.memoryUsage();
    return sendJson(res, 200, {
      status: shuttingDown ? 'stopper' : 'ok',
      uptimeS: Math.round((Date.now() - STARTED_AT) / 1000),
      stream: { state: snap.state, run: snap.run, source: snap.source ? snap.source.id : null, error: snap.error },
      ffmpeg: snap.ffmpeg,
      stats: snap.stats,
      clients: { video: videoClients.size, audio: audioClients.size },
      testMedia: testMediaState,
      urlGuard: cfg.egress ? { allowed: cfg.egress.stats.allowed, denied: cfg.egress.stats.denied } : null,
      memory: { rssMB: +(mem.rss / 1048576).toFixed(1), heapUsedMB: +(mem.heapUsed / 1048576).toFixed(1), externalMB: +(mem.external / 1048576).toFixed(1) },
    });
  }

  // Innlogging med ?token=... setter cookie og fjerner koden fra adresselinjen.
  if (tokenHash && url.searchParams.has('token')) {
    if (safeEqual(url.searchParams.get('token'), cfg.accessToken)) {
      const secure = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? '; Secure' : '';
      res.writeHead(302, { 'Set-Cookie': `ts_auth=${tokenHash}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`, Location: p, 'Cache-Control': 'no-store' });
      return res.end();
    }
    res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(LOGIN_PAGE);
  }
  if (!isAuthed(req)) {
    if (req.method === 'GET' && (p === '/' || p === '/probe')) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(LOGIN_PAGE);
    }
    return sendJson(res, 401, { error: 'mangler tilgangskode' });
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (STATIC.has(p)) return sendFile(res, path.join(PUBLIC_DIR, STATIC.get(p)), p.startsWith('/vendor/') ? 'public, max-age=86400' : 'no-cache');
    if (p === '/probe/pip.mp3') return sendFile(res, path.join(cfg.testMediaDir, 'pip.mp3'), 'no-cache');
    if (p === '/api/sources') return sendJson(res, 200, { sources: sources().map(publicSource), urlInput: cfg.allowUrlInput, status: publicStatus() });
    if (p === '/api/status') return sendJson(res, 200, publicStatus());
    if (p === '/api/probe-report') return sendJson(res, 200, { report: lastProbeReport });
    if (p === '/audio.mp3') return handleAudio(req, res, url);
  }

  if (req.method === 'POST') {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: 'feil opphav' });
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return sendJson(res, 415, { error: 'bruk Content-Type: application/json' });
    let body;
    try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { error: e.message }); }

    if (p === '/api/start') {
      const src = sources().find((s) => s.id === body.id);
      if (!src) return sendJson(res, 404, { error: 'ukjent kilde' });
      log(`[api] start «${src.title}» (${src.id})`);
      const snap = await streamer.start(src, { loop: typeof body.loop === 'boolean' ? body.loop : undefined });
      return sendJson(res, snap.state === 'error' ? 502 : 200, { ...snap, clients: { video: videoClients.size, audio: audioClients.size } });
    }
    if (p === '/api/sources/add') {
      if (!cfg.allowUrlInput) return sendJson(res, 403, { error: 'det er ikke åpnet for å legge til adresser (sett ACCESS_TOKEN, eller ALLOW_URL_INPUT=true)' });
      const now = Date.now();
      while (addTimes.length && now - addTimes[0] > 60000) addTimes.shift();
      if (addTimes.length >= 30) return sendJson(res, 429, { error: 'for mange forsøk – vent et minutt' });
      addTimes.push(now);
      try {
        const src = await addUserSource(cfg.dataDir, { url: body.url, title: body.title, live: body.live === true });
        log(`[kilder] lagt til «${src.title}» (${src.id}, ${src.host})`);
        return sendJson(res, 201, { source: publicSource(src) });
      } catch (e) {
        log(`[kilder] avviste adresse: ${e.message}`);
        return sendJson(res, e.code ? 500 : 400, { error: e.code ? 'kan ikke lagre listen på serveren (' + e.code + ')' : e.message });
      }
    }
    if (p === '/api/sources/remove') {
      const src = sources().find((x) => x.id === body.id);
      if (!src || !src.removable) return sendJson(res, 404, { error: 'ukjent kilde, eller kilden kan ikke fjernes herfra' });
      if (streamer.source && streamer.source.id === src.id) await streamer.stop('kilden ble fjernet');
      removeUserSource(cfg.dataDir, src.id);
      log(`[kilder] fjernet «${src.title}» (${src.id})`);
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/stop') {
      log('[api] stopp');
      return sendJson(res, 200, await streamer.stop());
    }
    if (p === '/api/probe-report') {
      lastProbeReport = { receivedAt: new Date().toISOString(), userAgent: String(req.headers['user-agent'] || '').slice(0, 300), report: body };
      log(`[probe] rapport mottatt: ${JSON.stringify(body).slice(0, 1500)}`);
      try {
        fs.mkdirSync(cfg.dataDir, { recursive: true });
        fs.writeFileSync(PROBE_REPORT_FILE + '.tmp', JSON.stringify(lastProbeReport));
        fs.renameSync(PROBE_REPORT_FILE + '.tmp', PROBE_REPORT_FILE);
      } catch (e) { log(`[probe] kunne ikke lagre rapporten: ${e.message}`); }
      return sendJson(res, 200, { ok: true });
    }
  }
  return sendJson(res, 404, { error: 'ikke funnet' });
}

// ── Lyd-endepunkt: MP3 over HTTP, adskilt fra video ──────────────────────
function handleAudio(req, res, url) {
  const snap = streamer.snapshot();
  if (snap.state !== 'playing' && snap.state !== 'starting') return sendJson(res, 409, { error: 'ingen aktiv strøm' });
  if (snap.state === 'playing' && !snap.hasAudio) return sendJson(res, 404, { error: 'kilden har ikke lyd' });
  if (audioClients.size >= cfg.maxClients) return sendJson(res, 503, { error: 'for mange lydklienter' });
  res.writeHead(200, {
    'Content-Type': 'audio/mpeg',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') return res.end();
  req.socket.setNoDelay(true);
  const client = { res, cid: (url.searchParams.get('cid') || '').slice(0, 40), aid: (url.searchParams.get('aid') || '').slice(0, 40), run: streamer.run, startFrame: null, bytes: 0 };
  audioClients.add(client);
  lastClientAt = Date.now();
  log(`[lyd] klient tilkoblet (${audioClients.size} totalt) run=${client.run}`);
  const drop = () => { if (audioClients.delete(client)) { lastClientAt = Date.now(); log(`[lyd] klient frakoblet (${audioClients.size} igjen), ${client.bytes} byte sendt`); } };
  res.on('close', drop);
  res.on('error', drop);
}

streamer.on('audio', (buf, firstFrame) => {
  for (const c of audioClients) {
    if (c.run !== streamer.run) continue;
    if (c.res.writableLength > AUDIO_MAX_BUFFERED) { c.res.destroy(); continue; }
    if (c.startFrame === null) {
      c.startFrame = firstFrame;
      // Fortell videoklienten med samme cid hvor i tidslinjen lyden dens begynner (for synk).
      for (const v of videoClients) if (v.cid && v.cid === c.cid) sendText(v, { t: 'audio', run: c.run, aid: c.aid, startS: firstFrame * MP3_FRAME_SECONDS - MP3_ENCODER_DELAY_SECONDS, decoderDelayS: MP3_DECODER_DELAY_SECONDS });
    }
    c.bytes += buf.length;
    c.res.write(buf);
  }
});
function endAudioClients(exceptRun) {
  for (const c of audioClients) if (c.run !== exceptRun) c.res.end();
}

// ── Video over WebSocket ─────────────────────────────────────────────────
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 16 * 1024 });
function sendText(client, obj) {
  if (client.ws.readyState === 1) client.ws.send(JSON.stringify(obj));
}
function broadcastText(obj) { for (const c of videoClients) sendText(c, obj); }

streamer.on('video', (buf) => {
  for (const c of videoClients) {
    if (c.run !== streamer.run || c.ws.readyState !== 1) continue;
    if (c.ws.bufferedAmount > WS_MAX_BUFFERED) { c.dropped += buf.length; continue; }
    c.sent += buf.length;
    c.ws.send(buf, { binary: true });
  }
});
streamer.on('run', (snap) => { endAudioClients(snap.run); broadcastText({ t: 'run', ...snap }); });
streamer.on('state', (snap) => {
  if ((snap.state !== 'playing' && snap.state !== 'starting') || (snap.state === 'playing' && !snap.hasAudio)) endAudioClients(-1);
  broadcastText({ t: 'state', ...snap });
});

// Klokkemelding: hvilken PTS som sist ble sendt, og når (serverklokke). Brukes til å måle forsinkelse.
setInterval(() => {
  const s = streamer.stats;
  if (streamer.state !== 'playing' || s.lastPts === null || !videoClients.size) return;
  const msg = JSON.stringify({ t: 'clock', run: streamer.run, pts: s.lastPts, p0: 0 /* video-PTS er absolutt tid i kilden, samme nullpunkt som lyden */, at: s.lastPtsAt, af: s.audioFrames, frameMs: MP3_FRAME_SECONDS * 1000, n: Date.now() });
  for (const c of videoClients) if (c.run === streamer.run && c.ws.readyState === 1) c.ws.send(msg);
}, 500).unref();

// Hold forbindelsene varme og rydd bort døde klienter.
setInterval(() => {
  for (const c of videoClients) {
    if (!c.alive) { c.ws.terminate(); continue; }
    c.alive = false;
    try { c.ws.ping(); } catch { /* lukkes av close-hendelsen */ }
  }
}, 20000).unref();

function onVideoConnection(ws, req, url) {
  const wantRun = parseInt(url.searchParams.get('run') || '', 10);
  const client = { ws, cid: (url.searchParams.get('cid') || '').slice(0, 40), run: Number.isFinite(wantRun) ? wantRun : streamer.run, sent: 0, dropped: 0, alive: true };
  videoClients.add(client);
  lastClientAt = Date.now();
  req.socket.setNoDelay(true);
  log(`[ws] videoklient tilkoblet (${videoClients.size} totalt) run=${client.run}`);
  sendText(client, { t: 'hello', ...publicStatus() });
  ws.on('pong', () => { client.alive = true; });
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let m; try { m = JSON.parse(data.toString()); } catch { return; }
    if (m && m.t === 'ping') sendText(client, { t: 'pong', c: m.c, s: Date.now() });
  });
  const drop = () => {
    if (videoClients.delete(client)) {
      lastClientAt = Date.now();
      log(`[ws] videoklient frakoblet (${videoClients.size} igjen), ${client.sent} byte sendt${client.dropped ? `, ${client.dropped} byte hoppet over (treg klient)` : ''}`);
    }
  };
  ws.on('close', drop);
  ws.on('error', drop);
}

// ── Server ────────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    log(`[http] feil ved ${req.method} ${req.url}: ${e.stack || e.message}`);
    if (!res.headersSent) sendJson(res, 500, { error: 'intern feil' }); else res.destroy();
  });
});
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  const reject = (code, text) => { socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
  if (!isAuthed(req)) return reject(401, 'Unauthorized');
  if (!sameOrigin(req)) return reject(403, 'Forbidden');
  if (url.pathname === '/ws/video') {
    if (videoClients.size >= cfg.maxClients) return reject(503, 'Service Unavailable');
    return wss.handleUpgrade(req, socket, head, (ws) => onVideoConnection(ws, req, url));
  }
  if (url.pathname === '/ws/echo') { // brukes av /probe til å teste WebSocket og måle rundetid
    return wss.handleUpgrade(req, socket, head, (ws) => {
      const t = setTimeout(() => ws.close(), 30000);
      ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }));
      ws.on('close', () => clearTimeout(t));
      ws.on('error', () => clearTimeout(t));
    });
  }
  return reject(404, 'Not Found');
});

// Statuslinje hvert 10. sekund mens ffmpeg kjører + automatisk stopp når ingen ser på.
let prev = { videoBytes: 0, audioBytes: 0, videoFrames: 0, at: Date.now(), run: -1 };
setInterval(() => {
  const s = streamer.stats;
  const now = Date.now();
  if (streamer.proc && streamer.state === 'playing') {
    if (prev.run !== streamer.run) prev = { videoBytes: 0, audioBytes: 0, videoFrames: 0, at: s.startedAt, run: streamer.run };
    const dt = (now - prev.at) / 1000;
    if (dt > 0.5) {
      log(`[strøm] run=${streamer.run} pid=${streamer.proc.pid} video ${((s.videoBytes - prev.videoBytes) * 8 / dt / 1000).toFixed(0)} kbit/s ` +
        `${((s.videoFrames - prev.videoFrames) / dt).toFixed(1)} bilder/s (${s.videoChunks} binære blokker, ${s.videoBytes} byte) | ` +
        `lyd ${((s.audioBytes - prev.audioBytes) * 8 / dt / 1000).toFixed(0)} kbit/s | klienter v=${videoClients.size} l=${audioClients.size} | ` +
        `rss ${(process.memoryUsage().rss / 1048576).toFixed(0)} MiB`);
    }
    prev = { videoBytes: s.videoBytes, audioBytes: s.audioBytes, videoFrames: s.videoFrames, at: now, run: streamer.run };
    if (videoClients.size + audioClients.size > 0) lastClientAt = now;
    else if (now - Math.max(lastClientAt, s.startedAt) > cfg.idleTimeoutS * 1000) {
      log(`[strøm] ingen klienter på ${cfg.idleTimeoutS} s – stopper ffmpeg automatisk`);
      streamer.stop('ingen klienter').catch(() => {});
    }
  }
}, 10000).unref();

// ── Oppstart og ryddig nedstenging ───────────────────────────────────────
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`[server] ${signal} mottatt – rydder opp`);
  const force = setTimeout(() => { streamer.killNow(); process.exit(1); }, 8000);
  try { await streamer.shutdown(); } catch { /* fortsett nedstenging */ }
  for (const c of videoClients) c.ws.close(1001, 'server stopper');
  for (const c of audioClients) c.res.end();
  server.close(() => { clearTimeout(force); log('[server] stoppet'); process.exit(0); });
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('exit', () => streamer.killNow()); // siste sikring: ingen foreldreløs ffmpeg
process.on('uncaughtException', (e) => { log(`[server] uventet feil: ${e.stack || e}`); streamer.killNow(); process.exit(1); });
process.on('unhandledRejection', (e) => { log(`[server] uhåndtert avvisning: ${(e && e.stack) || e}`); });

// URL-vakten startes før serveren tar imot trafikk. Uten den kan ingen http/https-kilde spilles (feiler lukket).
createEgressProxy({ log }).then((egress) => {
  cfg.egress = egress; cfg.egressProxyUrl = egress.url;
  log(`[urlvakt] utgående proxy for ffmpeg lytter på ${egress.url}`);
}, (e) => log(`[urlvakt] kunne ikke starte: ${e.message} – nettkilder er sperret`)).then(() => server.listen(cfg.port, () => {
  log(`[server] lytter på :${cfg.port} | video ${cfg.videoWidth}px ${cfg.videoFps} fps ${cfg.videoBitrate} | lyd ${cfg.audioBitrate / 1000}k | ` +
    `tilgangskode ${tokenHash ? 'PÅ' : 'AV'} | legge til adresser ${cfg.allowUrlInput ? 'PÅ' : 'AV'} | media ${cfg.mediaDir}`);
  if (cfg.generateTestMedia) {
    testmedia.generate(cfg.testMediaDir, log, cfg.debugTestMedia)
      .then(() => { testMediaState = 'klar'; })
      .catch((e) => { testMediaState = 'feilet'; log(`[testmedia] kunne ikke lage testfiler: ${e.message}`); });
  }
}));
