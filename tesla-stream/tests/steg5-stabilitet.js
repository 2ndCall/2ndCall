#!/usr/bin/env node
'use strict';
// Steg 5: sluttprøve i ekte Chromium.
//   (a) containerstatus
//   (b) stabil strøm og minnebruk i minst 60 s på SPILLERSIDEN (server, ffmpeg, container, nettleser)
//   (c) faktisk målt forsinkelse og lyd/bilde-synk på /probe (hvit rute på canvas mot pip i lyden)
// Bruk:  IGNORE_TLS=1 node tests/steg5-stabilitet.js [https://localhost] [sekunder=60] [synk-sekunder=40]
// Miljø: API=http://127.0.0.1:8080 (direkte til backend for /health)  CONTAINER=tesla-stream-stream-1
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');

const BASE = (process.argv[2] || process.env.BASE || 'https://localhost').replace(/\/$/, '');
const SECONDS = Math.max(60, Number(process.argv[3] || 60));
const SYNC_SECONDS = Math.max(30, Math.min(600, Number(process.argv[4] || 40)));
const API = (process.env.API || 'http://127.0.0.1:8080').replace(/\/$/, '');
const CONTAINER = process.env.CONTAINER || 'tesla-stream-stream-1';
const WARMUP_S = 12;           // oppstart (buffere fylles, synk faller til ro) holdes utenfor minnevurderingen
const SAMPLE_MS = 5000;
const OUT = path.join(__dirname, 'out');
const TOKEN = process.env.ACCESS_TOKEN || '';
const headers = TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MiB = 1048576;
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? '  [OK]  ' : '  [FEIL]'} ${name}${detail ? ' – ' + detail : ''}`); if (!ok) failed++; };
const sh = (cmd) => execFileSync('docker', ['exec', CONTAINER, 'sh', '-c', cmd], { encoding: 'utf8', timeout: 10000 }).trim();
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const health = async () => (await fetch(API + '/health', { headers, signal: AbortSignal.timeout(5000) })).json();

/** Minne i containeren: hele cgroup-en (v1 eller v2), og «anonymt» minne = det prosessene selv har tatt (uten filbuffer). */
function containerMemory(ffmpegPid) {
  const out = sh(`
    if [ -r /sys/fs/cgroup/memory.current ]; then cat /sys/fs/cgroup/memory.current; awk '$1=="anon"{print $2}' /sys/fs/cgroup/memory.stat;
    else cat /sys/fs/cgroup/memory/memory.usage_in_bytes; awk '$1=="rss"{print $2}' /sys/fs/cgroup/memory/memory.stat; fi
    awk '/VmRSS/{print $2}' /proc/${ffmpegPid}/status 2>/dev/null || echo 0
    ls /proc/${ffmpegPid}/fd 2>/dev/null | wc -l
    for d in /proc/[0-9]*; do [ "$(cat $d/comm 2>/dev/null)" = ffmpeg ] && echo x; done | wc -l
    for d in /proc/[0-9]*; do [ "$(cut -d' ' -f3 $d/stat 2>/dev/null)" = Z ] && echo x; done | wc -l`).split('\n').map(Number);
  return { cgroupMiB: out[0] / MiB, anonMiB: out[1] / MiB, ffmpegRssMiB: out[2] / 1024, ffmpegFds: out[3], ffmpegCount: out[4], zombies: out[5] };
}

/** Lineær trend (minste kvadrater) i enheter per minutt. */
function slopePerMin(points) {
  const n = points.length; if (n < 3) return 0;
  const mx = points.reduce((a, p) => a + p.t, 0) / n; const my = points.reduce((a, p) => a + p.v, 0) / n;
  const num = points.reduce((a, p) => a + (p.t - mx) * (p.v - my), 0); const den = points.reduce((a, p) => a + (p.t - mx) ** 2, 0);
  return den ? (num / den) * 60 : 0;
}
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const f1 = (v) => (v === null || v === undefined || Number.isNaN(v) ? '–' : v.toFixed(1));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const startedIso = new Date().toISOString();

  console.log('── (a) Containerstatus ──');
  const ps = docker('ps', '--filter', 'label=com.docker.compose.project=tesla-stream', '--format', '{{.Names}}|{{.Status}}|{{.Image}}');
  ps.split('\n').forEach((l) => console.log('   ' + l.replace(/\|/g, '   ')));
  const insp = JSON.parse(docker('inspect', CONTAINER))[0];
  check('stream-containeren kjører og er «healthy»', insp.State.Running && insp.State.Health && insp.State.Health.Status === 'healthy', `status=${insp.State.Status}, helse=${insp.State.Health && insp.State.Health.Status}`);
  check('ingen omstarter, ikke drept for minnebruk', insp.RestartCount === 0 && !insp.State.OOMKilled, `RestartCount=${insp.RestartCount}, OOMKilled=${insp.State.OOMKilled}, startet ${insp.State.StartedAt.slice(0, 19)}Z`);
  check('kjører som vanlig bruker, skrivebeskyttet, uten ekstra rettigheter', insp.Config.User === '10001:10001' && insp.HostConfig.ReadonlyRootfs && (insp.HostConfig.CapDrop || []).includes('ALL'),
    `bruker ${insp.Config.User}, read_only=${insp.HostConfig.ReadonlyRootfs}, cap_drop=${(insp.HostConfig.CapDrop || []).join(',')}, minnegrense ${Math.round(insp.HostConfig.Memory / MiB)} MiB`);
  const h0 = await health();
  check('/health svarer ok', h0.status === 'ok', `oppe i ${h0.uptimeS} s, testmedia ${h0.testMedia}`);

  console.log(`\n── (b) Stabil strøm og minne: ${SECONDS} s måling etter ${WARMUP_S} s oppstart ──`);
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--no-proxy-server', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--js-flags=--expose-gc'] });
  const context = await browser.newContext({ ignoreHTTPSErrors: process.env.IGNORE_TLS === '1', viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  console.log(`Chromium ${browser.version()} · spillersiden ${BASE}/ · kilde test-synk`);
  await page.goto(`${BASE}/${TOKEN ? '?token=' + encodeURIComponent(TOKEN) : ''}`);
  await page.click('#sources button.src[data-id="test-synk"]');
  await page.waitForFunction(() => window.__player && window.__player.metrics && window.__player.metrics.state === 'playing' && window.__player.metrics.fpsDecode > 20, null, { timeout: 40000 });
  const run0 = (await health()).stream.run;
  await sleep(WARMUP_S * 1000);

  const rows = [];
  const t0 = Date.now();
  console.log('    tid   server-RSS  heap  ffmpeg-RSS  container  (anonymt)  nettleser-heap  WASM   kø-kB  bilder/s  bitrate  lyd/bilde  bilde-fors.');
  while (true) {
    const t = (Date.now() - t0) / 1000;
    const h = await health();
    const mem = containerMemory(h.ffmpeg.pid);
    await cdp.send('HeapProfiler.collectGarbage'); // mål det som faktisk holdes, ikke søppel som venter på rydding
    const pm = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
    const c = await page.evaluate(() => { const p = window.__player; const m = p.metrics; const w = p.jsmpeg && p.jsmpeg.wasmModule;
      return { fps: m.fpsDecode, kbps: m.kbps, av: m.avOffsetMs, lat: m.videoLatencyMs, audioLat: m.audioLatencyMs, delay: m.videoDelayMs, queued: p.source ? p.source.queuedBytes : 0, state: m.state, audio: m.audioState,
        wasm: w && w.memory ? w.memory.buffer.byteLength : 0, reconnects: m.totals.reconnects, runs: m.totals.runs, frames: m.totals.frames, mseBuf: p.audio.buffered.length ? p.audio.buffered.end(p.audio.buffered.length - 1) - p.audio.buffered.start(0) : 0 }; });
    const row = { t, rss: h.memory.rssMB, heap: h.memory.heapUsedMB, ext: h.memory.externalMB, ff: mem.ffmpegRssMiB, cg: mem.cgroupMiB, anon: mem.anonMiB, fds: mem.ffmpegFds, ffCount: mem.ffmpegCount, zombies: mem.zombies,
      ...c, js: pm.JSHeapUsedSize / MiB, nodes: pm.Nodes, wasm: c.wasm / MiB, queuedKB: c.queued / 1024, pid: h.ffmpeg.pid, run: h.stream.run, crashed: h.ffmpeg.crashed, vFrames: h.stats.videoFrames, tsDesync: h.stats.tsDesync, clients: h.clients };
    rows.push(row);
    console.log(`  ${String(Math.round(t)).padStart(4)} s  ${f1(row.rss).padStart(7)}  ${f1(row.heap).padStart(5)}  ${f1(row.ff).padStart(9)}  ${f1(row.cg).padStart(9)}  ${f1(row.anon).padStart(9)}  ${f1(row.js).padStart(12)}  ${f1(row.wasm).padStart(5)}  ${f1(row.queuedKB).padStart(6)}  ${f1(row.fps).padStart(7)}  ${String(Math.round(row.kbps)).padStart(7)}  ${(f1(row.av) + ' ms').padStart(9)}  ${(Math.round(row.lat) + ' ms').padStart(9)}`);
    if (t >= SECONDS) break;
    await sleep(Math.max(0, SAMPLE_MS - ((Date.now() - t0) % SAMPLE_MS)));
  }
  const dur = rows[rows.length - 1].t;
  const statsLine = docker('stats', '--no-stream', '--format', 'docker stats under avspilling: {{.Name}}  CPU {{.CPUPerc}}  minne {{.MemUsage}}  prosesser {{.PIDs}}', CONTAINER);
  const third = Math.max(2, Math.floor(rows.length / 3));
  const trend = (key) => { const a = rows.map((r) => r[key]); return { first: mean(a.slice(0, third)), last: mean(a.slice(-third)), min: Math.min(...a), max: Math.max(...a), slope: slopePerMin(rows.map((r) => ({ t: r.t, v: r[key] }))) }; };
  const report = (label, key, limitMiB) => { const x = trend(key); const growth = x.last - x.first;
    check(`${label}: ingen vekst`, growth < limitMiB, `snitt første tredel ${f1(x.first)} -> siste tredel ${f1(x.last)} MiB (${growth >= 0 ? '+' : ''}${growth.toFixed(2)}), min ${f1(x.min)} / maks ${f1(x.max)}, trend ${x.slope >= 0 ? '+' : ''}${x.slope.toFixed(2)} MiB/min, grense +${+limitMiB.toFixed(2)}`); return x; };

  console.log(`\n  Minne (${rows.length} målinger over ${Math.round(dur)} s). Vekst = snitt siste tredel minus snitt første tredel.`);
  const tr = { rss: report('server (Node) RSS', 'rss', 4), heap: report('server (Node) JS-heap', 'heap', 2), ff: report('ffmpeg RSS', 'ff', 3), anon: report('container, prosessminne', 'anon', 6), cg: report('container, totalt (cgroup)', 'cg', 8),
    js: report('nettleser JS-heap (etter GC)', 'js', Math.max(0.25, 0.05 * dur / 60)), wasm: report('nettleser WASM-minne (dekoder)', 'wasm', 0.01) };
  const q = trend('queuedKB');
  check('videokøen i nettleseren er begrenset', q.max < 1024, `min ${f1(q.min)} / maks ${f1(q.max)} kB (inneholder den bevisste synk-forsinkelsen)`);
  const mb = trend('mseBuf');
  check('lydbufferet i nettleseren er begrenset', mb.max < 33, `holder ${f1(mb.min)}–${f1(mb.max)} s lyd (spilleren beholder 10–30 s og fjerner resten; 30 s MP3 = ca. 240 kB)`);
  check('DOM vokser ikke', rows[rows.length - 1].nodes - rows[0].nodes < 50, `${rows[0].nodes} -> ${rows[rows.length - 1].nodes} noder`);
  check('ffmpeg lekker ikke filbeskrivere', new Set(rows.map((r) => r.fds)).size === 1, `${rows[0].fds} åpne hele veien`);
  check('nøyaktig én ffmpeg og ingen zombie-prosesser ved hver måling', rows.every((r) => r.ffCount === 1 && r.zombies === 0), `ffmpeg: ${[...new Set(rows.map((r) => r.ffCount))].join('/')}, zombier: ${[...new Set(rows.map((r) => r.zombies))].join('/')}`);

  console.log('\n  Strøm');
  const fpsAll = rows.map((r) => r.fps);
  check('samme ffmpeg-prosess hele veien (ingen krasj/omstart)', new Set(rows.map((r) => r.pid)).size === 1 && rows.every((r) => r.run === run0 && r.crashed === rows[0].crashed), `pid ${rows[0].pid}, run ${run0}, krasj ${rows[rows.length - 1].crashed}`);
  check('jevn bildefrekvens i nettleseren', Math.min(...fpsAll) >= 23 && Math.max(...fpsAll) <= 25, `min ${f1(Math.min(...fpsAll))} / maks ${f1(Math.max(...fpsAll))} bilder/s`);
  const srvFps = (rows[rows.length - 1].vFrames - rows[0].vFrames) / dur;
  const cliFps = (rows[rows.length - 1].frames - rows[0].frames) / dur;
  check('alle bilder serveren sendte ble dekodet', Math.abs(srvFps - cliFps) < 0.3, `server ${srvFps.toFixed(2)} bilder/s, nettleser ${cliFps.toFixed(2)} bilder/s over ${Math.round(dur)} s`);
  check('ingen brudd i forbindelsen', rows.every((r) => r.reconnects === 0 && r.state === 'playing' && r.audio === 'spiller'), `gjentilkoblinger ${rows[rows.length - 1].reconnects}, lyd «${rows[rows.length - 1].audio}»`);
  check('ingen feil i transportstrømmen', rows[rows.length - 1].tsDesync === 0, `tsDesync=${rows[rows.length - 1].tsDesync}`);

  const playerErrors = errors.length;
  await page.screenshot({ path: path.join(OUT, 'steg5-spiller.png') });

  console.log(`\n── (c) Målt forsinkelse og synk: /probe i ${SYNC_SECONDS} s ──`);
  await page.goto(`${BASE}/probe?auto=1&debug=1&sek=${SYNC_SECONDS}${TOKEN ? '&token=' + encodeURIComponent(TOKEN) : ''}`);
  await page.waitForFunction(() => window.__probe && window.__probe.finished, null, { timeout: (SYNC_SECONDS + 90) * 1000 });
  const probe = await page.evaluate(() => window.__probe);
  const s = probe.tests.sync || {}; const lat = probe.tests.latency || {};
  console.log('   ' + (lat.detail || 'ingen forsinkelsesmåling'));
  console.log('   ' + (s.detail || 'ingen synkmåling'));
  const thirds = (s.thirds || []).map((t) => t.measuredMs);
  check('målt lyd/bilde-avvik innenfor ±20 ms', typeof s.measuredAudioMinusVideoMs === 'number' && Math.abs(s.measuredAudioMinusVideoMs) < 20, `median ${s.measuredAudioMinusVideoMs} ms over ${s.pairs} blink/pip-par (positivt = lyd etter bilde)`);
  check('hver tredel av målingen innenfor ±20 ms', thirds.length === 3 && thirds.every((v) => Math.abs(v) < 20), `tredeler: ${thirds.join(' / ')} ms`);
  // Drift = avvik som hoper seg opp. To ting kan flytte en enkeltmåling uten at noe driver: bildet kan bare byttes ved en
  // skjermoppdatering (± en halv oppdatering), og lyden går ut i hele lydbuffere (nettleseren oppgir størrelsen som baseLatency).
  // Målt i 5 og 10 minutter: avviket hopper ca. én lydbuffer (10 ms) frem og tilbake, men vokser ikke. Grensen er summen av de to.
  const raw = s.raw || {}; const rows2 = raw.rows || [];
  const band = ((raw.audioContext && raw.audioContext.baseLatencyMs) || 10) + (raw.rafIntervalMs || 16.7) / 2;
  const spread = thirds.length ? Math.max(...thirds) - Math.min(...thirds) : NaN;
  const slips = rows2.filter((r, i) => i > 0 && Math.abs((r.beepT - rows2[i - 1].beepT) - (r.flashT - rows2[i - 1].flashT)) > 6).length;
  check('ingen drift: avviket hoper seg ikke opp', spread < band, `forskjell mellom tredelene ${spread.toFixed(1)} ms, grense ${band.toFixed(1)} ms (én lydbuffer + en halv skjermoppdatering); ${slips} lydbuffer-hopp blant ${rows2.length} målinger`);
  check('klientens eget anslag stemmer med målingen (±20 ms)', Math.abs(s.measuredMinusEstimatedMs) < 20, `anslag ${s.estimatedAudioMinusVideoMs} ms, differanse ${s.measuredMinusEstimatedMs} ms`);
  const av = rows.map((r) => r.av);
  check('klientens anslag stabilt gjennom hele målingen', Math.max(...av) - Math.min(...av) < 15, `min ${f1(Math.min(...av))} / maks ${f1(Math.max(...av))} ms`);
  const lats = rows.map((r) => r.lat); const alats = rows.map((r) => r.audioLat);
  check('forsinkelsen er stabil (ingen opphopning)', Math.max(...lats) - Math.min(...lats) < 80, `bilde server->canvas ${Math.round(Math.min(...lats))}–${Math.round(Math.max(...lats))} ms, lyd ${Math.round(Math.min(...alats))}–${Math.round(Math.max(...alats))} ms`);
  check('alle probe-tester bestått', Object.values(probe.tests).every((t) => t.result === 'ok'), Object.entries(probe.tests).map(([k, t]) => `${k}:${t.result}`).join(' '));
  check('ingen JavaScript-feil (spillerside og probe)', errors.length === 0, errors.length ? `${playerErrors} på spillersiden: ` + errors.slice(0, 3).join(' | ') : '');
  await page.screenshot({ path: path.join(OUT, 'steg5-probe.png'), fullPage: true });
  await browser.close();

  console.log('\n── Etter testen ──');
  await fetch(API + '/api/stop', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}' });
  await sleep(500);
  const left = sh('for d in /proc/[0-9]*; do [ "$(cat $d/comm 2>/dev/null)" = ffmpeg ] && echo x; done | wc -l');
  check('ingen ffmpeg igjen etter stopp', left === '0', '');
  const logs = execFileSync('docker', ['logs', '--since', startedIso, CONTAINER], { encoding: 'utf8', maxBuffer: 32 * MiB, stdio: ['ignore', 'pipe', 'pipe'] });
  const bad = logs.split('\n').filter((l) => /krasj|uventet|SIGKILL|omstart|treg klient|feil ved|uhåndtert/i.test(l));
  check('ingen feil, krasj eller tvangsstopp i loggen', bad.length === 0, bad.length ? bad[0].slice(0, 160) : `${logs.split('\n').length} logglinjer gjennomgått`);
  const insp2 = JSON.parse(docker('inspect', CONTAINER))[0];
  check('containeren er fortsatt frisk og ikke startet på nytt', insp2.State.Health.Status === 'healthy' && insp2.RestartCount === 0 && insp2.State.StartedAt === insp.State.StartedAt, `helse=${insp2.State.Health.Status}`);
  console.log('   ' + statsLine);

  fs.writeFileSync(path.join(OUT, 'steg5-rapport.json'), JSON.stringify({ startedIso, seconds: dur, rows, trend: tr, sync: s, latency: lat, probe: probe.tests }, null, 2));
  console.log(failed ? `\n${failed} sjekk(er) FEILET` : '\nAlle sjekker OK');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Testen stoppet uventet:', e); process.exit(2); });
