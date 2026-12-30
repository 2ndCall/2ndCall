#!/usr/bin/env node
'use strict';
// Steg 2: bekreft at backend sender binære MPEG-TS-frames over WebSocket og MP3 på eget endepunkt.
// Bruk:  node tests/steg2-backend.js [http://127.0.0.1:8080] [sekunder]
const path = require('path');
let WebSocket;
try { WebSocket = require(path.join(__dirname, '..', 'backend', 'node_modules', 'ws')); } catch { WebSocket = require('/app/node_modules/ws'); } // i containeren ligger modulen i /app
const BASE = (process.argv[2] || process.env.BASE || 'http://127.0.0.1:8080').replace(/\/$/, '');
const SECONDS = Number(process.argv[3] || 15);
const TOKEN = process.env.ACCESS_TOKEN || '';
const headers = TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (method, p, body) => {
  const r = await fetch(BASE + p, { method, headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json() };
};
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? '  [OK]  ' : '  [FEIL]'} ${name}${detail ? ' – ' + detail : ''}`); if (!ok) failed++; };

(async () => {
  const h0 = await api('GET', '/health');
  check('/health svarer 200 med status ok', h0.status === 200 && h0.json.status === 'ok', `testMedia=${h0.json.testMedia}`);

  const start = await api('POST', '/api/start', { id: 'test-synk' });
  check('POST /api/start test-synk', start.status === 200 && start.json.state === 'playing', `run=${start.json.run} ffmpeg pid=${start.json.ffmpeg.pid}`);
  const pid = start.json.ffmpeg.pid;

  // Video over WebSocket
  const v = { msgs: 0, bytes: 0, bad: 0, text: 0, firstAt: 0, clock: null, pesStarts: 0 };
  const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws/video?cid=steg2', { headers });
  let upgradeStatus = null;
  ws.on('upgrade', (res) => { upgradeStatus = res.statusCode; });
  ws.on('message', (data, isBinary) => {
    if (!isBinary) { v.text++; const m = JSON.parse(data.toString()); if (m.t === 'clock') v.clock = m; return; }
    if (!v.firstAt) v.firstAt = Date.now();
    v.msgs++; v.bytes += data.length;
    if (data.length % 188 !== 0 || data[0] !== 0x47) v.bad++;
    for (let o = 0; o < data.length; o += 188) {          // tell starten på video-PES-pakker = bilder
      if (!(data[o + 1] & 0x40)) continue;
      const afc = (data[o + 3] >> 4) & 3; let q = o + 4; if (afc & 2) q += 1 + data[q];
      if ((afc & 1) && data[q] === 0 && data[q + 1] === 0 && data[q + 2] === 1 && (data[q + 3] & 0xf0) === 0xe0) v.pesStarts++;
    }
  });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });

  // Lyd over HTTP (separat endepunkt)
  const a = { bytes: 0, firstAt: 0, head: null, contentType: null, misaligned: 0 };
  const ac = new AbortController();
  const ar = await fetch(BASE + '/audio.mp3?cid=steg2', { headers, signal: ac.signal });
  a.contentType = ar.headers.get('content-type');
  (async () => {
    try {
      for await (const chunk of ar.body) {
        if (!a.firstAt) { a.firstAt = Date.now(); a.head = Buffer.from(chunk.subarray(0, 4)).toString('hex'); }
        a.bytes += chunk.length;
      }
    } catch { /* avbrutt med vilje */ }
  })();

  const t0 = Date.now();
  await sleep(SECONDS * 1000);
  const dt = (Date.now() - t0) / 1000;
  const mid = await api('GET', '/health');
  ac.abort(); ws.close();

  console.log(`\nMålt over ${dt.toFixed(1)} s:`);
  check('WebSocket-oppgradering', upgradeStatus === 101, `HTTP ${upgradeStatus} Switching Protocols`);
  check('binære videomeldinger mottatt', v.msgs > SECONDS * 5, `${v.msgs} meldinger, ${v.bytes} byte = ${(v.bytes * 8 / dt / 1000).toFixed(0)} kbit/s`);
  check('alle meldinger er hele MPEG-TS-pakker (n×188, starter med 0x47)', v.bad === 0, `${v.bad} avvik`);
  const fps = v.pesStarts / dt;
  check('bildefrekvens fra ffmpeg ≈ konfigurert', Math.abs(fps - start.json.output.fps) < 2, `${fps.toFixed(1)} bilder/s (mål ${start.json.output.fps})`);
  check('klokkemeldinger (PTS) mottatt', !!v.clock, v.clock ? `pts=${v.clock.pts.toFixed(2)} p0=${v.clock.p0.toFixed(2)}` : '');
  check('lyd-endepunkt gir audio/mpeg', a.contentType === 'audio/mpeg', a.contentType);
  check('lyd starter på MP3-rammegrense (ff fb/fa ..)', /^fff[ab]/.test(a.head || ''), `første byte: ${a.head}`);
  const kbps = a.bytes * 8 / dt / 1000;
  check('lyd-bitrate ≈ konfigurert', Math.abs(kbps - start.json.output.audioBitrate / 1000) < 8, `${kbps.toFixed(1)} kbit/s (mål ${start.json.output.audioBitrate / 1000})`);
  check('samme ffmpeg-prosess hele veien (ingen crash-loop)', mid.json.ffmpeg.pid === pid && mid.json.ffmpeg.crashed === 0 && mid.json.ffmpeg.spawned === start.json.ffmpeg.spawned,
    `pid ${mid.json.ffmpeg.pid}, spawned=${mid.json.ffmpeg.spawned}, crashed=${mid.json.ffmpeg.crashed}`);
  check('ingen TS-desynk på serveren', mid.json.stats.tsDesync === 0, `tsDesync=${mid.json.stats.tsDesync}`);

  const stop = await api('POST', '/api/stop', {});
  check('POST /api/stop', stop.status === 200 && stop.json.state === 'idle' && stop.json.ffmpeg.pid === null, `state=${stop.json.state}, killed=${stop.json.ffmpeg.killed}`);
  console.log(failed ? `\n${failed} sjekk(er) FEILET` : '\nAlle sjekker OK');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Testen kunne ikke kjøres:', e); process.exit(2); });
