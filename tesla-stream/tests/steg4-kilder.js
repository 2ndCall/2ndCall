#!/usr/bin/env node
'use strict';
// Steg 4: kildevelger. Bekrefter (A) bytte mellom kilder og at gammel ffmpeg stoppes rent,
// (B) at utrygge adresser avvises, (C) at en åpen http-kilde spilles gjennom URL-vakten, og
// (D) at en «åpen» kilde ikke kan sende ffmpeg videre inn i serverens eget nett.
//
// Krever testoppsettet:  docker compose -f docker-compose.yml -f tests/compose.steg4.yml up -d --wait
// Bruk:                  node tests/steg4-kilder.js [http://127.0.0.1:8080]
const path = require('path');
const { execFileSync } = require('child_process');
let WebSocket;
try { WebSocket = require(path.join(__dirname, '..', 'backend', 'node_modules', 'ws')); } catch { WebSocket = require('/app/node_modules/ws'); } // i containeren ligger modulen i /app

const BASE = (process.argv[2] || process.env.BASE || 'http://127.0.0.1:8080').replace(/\/$/, '');
const CONTAINER = process.env.CONTAINER || 'tesla-stream-stream-1';
const PUBLIC_HELPER = process.env.PUBLIC_HELPER || 'http://127.0.0.1:18000';   // kilde-offentlig sett fra verten
const INTERNAL_HELPER = process.env.INTERNAL_HELPER || 'http://127.0.0.1:18001'; // kilde-intern (kanarifugl)
const SRC = 'http://kilde-offentlig:8000';   // slik stream-containeren ser den «offentlige» kilden
const INTERNAL = 'http://kilde-intern:8000'; // intern adresse som aldri skal nås via en bruker-URL
const TOKEN = process.env.ACCESS_TOKEN || '';
const headers = TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STARTED = new Date().toISOString();

const api = async (method, p, body) => {
  const r = await fetch(BASE + p, { method, headers: { ...headers, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(45000) });
  let json = null; try { json = await r.json(); } catch { /* ikke JSON */ }
  return { status: r.status, json };
};
const getJson = async (url) => (await fetch(url, { signal: AbortSignal.timeout(5000) })).json();
let failed = 0; let passed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? '  [OK]  ' : '  [FEIL]'} ${name}${detail ? ' – ' + detail : ''}`); if (ok) passed++; else failed++; };
const section = (t) => console.log(`\n── ${t} ──`);

/** Prosesser inne i stream-containeren: [{pid, state, comm}] (state Z = zombie). */
function procs() {
  const out = execFileSync('docker', ['exec', CONTAINER, 'sh', '-c',
    'for d in /proc/[0-9]*; do [ -r $d/stat ] && echo "${d#/proc/}|$(cut -d" " -f3 $d/stat 2>/dev/null)|$(cat $d/comm 2>/dev/null)"; done; true'], { encoding: 'utf8', timeout: 10000 });
  return out.trim().split('\n').filter(Boolean).map((l) => { const [pid, state, comm] = l.split('|'); return { pid: Number(pid), state, comm }; });
}
const ffmpegs = () => procs().filter((p) => p.comm === 'ffmpeg' || p.comm === 'ffprobe');
const zombies = () => procs().filter((p) => p.state === 'Z');
const logsSinceStart = () => execFileSync('docker', ['logs', '--since', STARTED, CONTAINER], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 });

/** Kobler til som videoklient bundet til ett «run» og teller det som kommer. Avslutt med .stop(). */
function openWatch(run) {
  const r = { binary: 0, bytes: 0, bad: 0, runMsgs: [], binaryAfterRunMsg: 0, firstAt: null, status: null };
  const t0 = Date.now();
  const ws = new WebSocket(BASE.replace(/^http/, 'ws') + `/ws/video?cid=steg4&run=${run}`, { headers });
  ws.on('upgrade', (res) => { r.status = res.statusCode; });
  ws.on('message', (data, isBinary) => {
    if (!isBinary) { let m; try { m = JSON.parse(data.toString()); } catch { return; } if (m.t === 'run' && m.run !== run) r.runMsgs.push(m.run); return; }
    r.binary += 1; r.bytes += data.length;
    if (r.firstAt === null) r.firstAt = Date.now() - t0;
    if (data.length % 188 !== 0 || data[0] !== 0x47) r.bad += 1;
    if (r.runMsgs.length) r.binaryAfterRunMsg += 1;
  });
  ws.on('error', () => {});
  r.stop = () => { try { ws.terminate(); } catch { /* allerede lukket */ } };
  return r;
}
async function watch(run, ms) { const r = openWatch(run); await sleep(ms); r.stop(); return r; }

async function sourceIds() { return (await api('GET', '/api/sources')).json.sources; }
async function addUrl(url, title) {
  let r = await api('POST', '/api/sources/add', { url, title });
  if (r.status === 429) { console.log('  (serveren bremser nye adresser – venter 61 s)'); await sleep(61000); r = await api('POST', '/api/sources/add', { url, title }); }
  return r;
}
async function cleanupUserSources() {
  for (const s of await sourceIds()) if (s.removable) await api('POST', '/api/sources/remove', { id: s.id });
}

(async () => {
  const h0 = await api('GET', '/health');
  check('/health svarer ok og URL-vakten kjører', h0.status === 200 && h0.json.status === 'ok' && h0.json.urlGuard !== null, JSON.stringify(h0.json.urlGuard));
  await api('POST', '/api/stop', {});
  await cleanupUserSources();
  await fetch(INTERNAL_HELPER + '/nullstill'); await fetch(PUBLIC_HELPER + '/nullstill');

  // ───────────────────────────────────────────────────────────────────────
  section('A. Bytte mellom to kilder – stoppes gammel ffmpeg rent?');
  const list0 = await sourceIds();
  check('kildelisten har minst to kilder', list0.length >= 2, list0.map((s) => s.id).join(', '));
  check('kildelisten røper ikke sti eller adresse', list0.every((s) => !('input' in s) && !('url' in s)), 'felter: ' + Object.keys(list0[0]).join(','));

  const a = await api('POST', '/api/start', { id: 'test-synk' });
  check('start kilde 1 (test-synk)', a.status === 200 && a.json.state === 'playing', `run=${a.json.run} pid=${a.json.ffmpeg.pid} ${a.json.input.width}x${a.json.input.height}`);
  const pid1 = a.json.ffmpeg.pid;
  const oldClient = openWatch(a.json.run); // klient som blir stående på den gamle avspillingen
  await sleep(3000);
  check('kilde 1 leverer bilde', oldClient.binary > 20 && oldClient.bad === 0, `${oldClient.binary} binære meldinger, ${oldClient.bytes} byte`);
  const before = ffmpegs();
  check('nøyaktig én ffmpeg kjører', before.length === 1 && before[0].pid === pid1, JSON.stringify(before));

  const tSwitch = Date.now();
  const b = await api('POST', '/api/start', { id: 'test-bjelker' });
  const switchMs = Date.now() - tSwitch;
  const pid2 = b.json.ffmpeg.pid;
  check('bytte til kilde 2 (test-bjelker)', b.status === 200 && b.json.state === 'playing' && b.json.run === a.json.run + 1, `run=${b.json.run} pid=${pid2} ${b.json.input.width}x${b.json.input.height}, svar etter ${switchMs} ms`);
  check('ny ffmpeg har ny pid', pid2 !== pid1 && pid2 > 0, `${pid1} -> ${pid2}`);
  const after = procs();
  check('gammel ffmpeg (pid ' + pid1 + ') finnes ikke lenger', !after.some((p) => p.pid === pid1), '');
  const ff = after.filter((p) => p.comm === 'ffmpeg');
  check('fortsatt nøyaktig én ffmpeg', ff.length === 1 && ff[0].pid === pid2, JSON.stringify(ff));
  check('ingen zombie-prosesser', zombies().length === 0, '');
  const newClient = await watch(b.json.run, 3000);
  check('kilde 2 leverer bilde på ny forbindelse', newClient.status === 101 && newClient.binary > 20 && newClient.bad === 0, `101, ${newClient.binary} binære meldinger, første etter ${newClient.firstAt} ms`);
  oldClient.stop();
  check('gammel klient fikk beskjed om ny avspilling', oldClient.runMsgs.includes(b.json.run), 'run-meldinger: ' + oldClient.runMsgs.join(','));
  check('gammel klient fikk ingen bilder fra den nye kilden (ingen blanding)', oldClient.binaryAfterRunMsg === 0, `${oldClient.binaryAfterRunMsg} binære meldinger etter byttet`);
  let logText = logsSinceStart();
  const exitLine = logText.split('\n').find((l) => l.includes(`pid ${pid1} avsluttet rent etter stopp`));
  check('loggen bekrefter ren stopp med SIGTERM', !!exitLine && logText.includes(`stopper pid ${pid1} (bytte av kilde) – sender SIGTERM`), exitLine ? exitLine.replace(/^\S+ /, '') : 'fant ikke linjen');
  const st = await api('GET', '/api/status');
  check('status viser kilde 2', st.json.source && st.json.source.id === 'test-bjelker' && st.json.input.width === 480, `${st.json.source && st.json.source.id}, ${st.json.input.width}x${st.json.input.height}`);

  // Rask veksling: 12 bytter fyrt av uten å vente på svar.
  const spawnedBefore = st.json.ffmpeg.spawned; const killedBefore = st.json.ffmpeg.killed;
  const order = []; const reqs = [];
  for (let i = 0; i < 12; i++) { const id = i % 2 ? 'test-bjelker' : 'test-synk'; order.push(id); reqs.push(api('POST', '/api/start', { id })); await sleep(40); }
  const results = await Promise.all(reqs);
  await sleep(1500);
  const fin = await api('GET', '/api/status');
  const ffEnd = ffmpegs();
  check('12 raske bytter: alle svarte 200', results.every((r) => r.status === 200), results.map((r) => r.status).join(' '));
  check('12 raske bytter: nøyaktig én ffmpeg til slutt', ffEnd.length === 1 && ffEnd[0].pid === fin.json.ffmpeg.pid, JSON.stringify(ffEnd));
  check('12 raske bytter: siste valg vant', fin.json.source.id === order[order.length - 1] && fin.json.state === 'playing', `${fin.json.source.id}, state=${fin.json.state}`);
  check('12 raske bytter: hver startet ffmpeg ble også stoppet', fin.json.ffmpeg.spawned - spawnedBefore === 12 && fin.json.ffmpeg.killed - killedBefore === 12,
    `startet +${fin.json.ffmpeg.spawned - spawnedBefore}, stoppet +${fin.json.ffmpeg.killed - killedBefore}, krasjet ${fin.json.ffmpeg.crashed}`);
  check('ingen zombie-prosesser etter rask veksling', zombies().length === 0, '');
  logText = logsSinceStart();
  check('ingen ffmpeg måtte tvangsavsluttes (SIGKILL)', !/sender SIGKILL/.test(logText), `${(logText.match(/avsluttet rent etter stopp/g) || []).length} rene stopp i loggen`);

  const stop = await api('POST', '/api/stop', {});
  await sleep(300);
  check('stopp: ingen ffmpeg igjen', stop.json.state === 'idle' && ffmpegs().length === 0 && zombies().length === 0, `state=${stop.json.state}`);
  for (const bad of [{ id: '../../etc/passwd' }, { id: '/tmp/testmedia/test-synk.mkv' }, { id: SRC + '/klipp.mp4' }, { id: { $ne: 1 } }, { id: ['test-synk'] }, {}]) {
    const r = await api('POST', '/api/start', bad);
    check(`start med ugyldig id ${JSON.stringify(bad.id)} avvises`, r.status === 404 && ffmpegs().length === 0, `HTTP ${r.status}`);
  }

  // ───────────────────────────────────────────────────────────────────────
  section('B. Utrygge adresser avvises når de legges til');
  const guard0 = (await api('GET', '/health')).json.urlGuard;
  const reject = [
    ['file:///etc/passwd', 'ikke tillatt'], ['file:///tmp/testmedia/test-synk.mkv', 'ikke tillatt'], ['concat:/etc/passwd|/etc/hosts', 'ikke tillatt'],
    ['rtsp://kilde-offentlig:8000/x', 'ikke tillatt'], ['ftp://kilde-offentlig/x.mp4', 'ikke tillatt'], ['data:video/mp4;base64,AAAA', 'ikke tillatt'],
    ['http://127.0.0.1:8080/health', 'intern'], ['http://localhost:8080/health', 'intern'], ['http://[::1]:8080/health', 'intern'],
    ['http://2130706433:8080/health', 'intern'], ['http://0x7f.1:8080/health', 'intern'], ['http://[::ffff:7f00:1]:8080/', 'intern'],
    ['http://169.254.169.254/opc/v1/instance/', 'intern'], ['http://10.0.0.1/a.mp4', 'intern'], ['http://192.168.1.1/a.mp4', 'intern'],
    [INTERNAL + '/klipp.mp4', 'intern'], ['http://stream:8080/health', 'intern'], ['http://caddy/', 'intern'],
    ['http://bruker:hemmelig@kilde-offentlig:8000/klipp.mp4', 'brukernavn'], ['http://kilde-offentlig:8000/klipp.mp4 -f mp4 /tmp/x', 'mellomrom'],
    ['-i /etc/passwd', 'mellomrom'], ['kilde-offentlig:8000/klipp.mp4', 'ikke tillatt'], ['http://finnes-ikke.invalid/a.mp4', 'finner ikke'], ['', 'mangler'],
  ];
  const n0 = (await sourceIds()).length;
  let allRejected = true;
  for (const [url, why] of reject) {
    const r = await addUrl(url, 'skal avvises');
    const ok = r.status === 400 && r.json && new RegExp(why).test(r.json.error);
    if (!ok) allRejected = false;
    check(`avvist: ${url || '(tom)'}`, ok, `HTTP ${r.status}: ${r.json && r.json.error}`);
  }
  check('ingen av dem havnet i kildelisten', (await sourceIds()).length === n0, `${n0} kilder før og etter`);
  check('svarene røper ikke interne IP-adresser', allRejected && !(await addUrl(INTERNAL + '/klipp.mp4')).json.error.match(/\d+\.\d+\.\d+\.\d+/), '');
  const wrongType = await fetch(BASE + '/api/sources/add', { method: 'POST', headers: { ...headers, 'Content-Type': 'text/plain' }, body: JSON.stringify({ url: SRC + '/klipp.mp4' }) });
  check('feil Content-Type avvises (ingen skjema-/CSRF-innsending)', wrongType.status === 415, `HTTP ${wrongType.status}`);
  const crossOrigin = await fetch(BASE + '/api/sources/add', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Origin: 'https://ond.example' }, body: JSON.stringify({ url: SRC + '/klipp.mp4' }) });
  check('forespørsel fra fremmed nettsted avvises', crossOrigin.status === 403, `HTTP ${crossOrigin.status}`);

  // ───────────────────────────────────────────────────────────────────────
  section('C. Åpen http-kilde spilles – gjennom URL-vakten');
  const add1 = await addUrl(SRC + '/klipp.mp4', 'Lab: mp4 over http');
  check('legg til http-kilde', add1.status === 201 && add1.json.source.kind === 'url' && add1.json.source.host === 'kilde-offentlig', JSON.stringify(add1.json.source || add1.json));
  const dup = await addUrl(SRC + '/klipp.mp4', 'samme igjen');
  check('samme adresse to ganger avvises', dup.status === 400 && /allerede/.test(dup.json.error), dup.json.error);
  await api('POST', '/api/start', { id: 'test-synk' });
  const pidLocal = (await api('GET', '/api/status')).json.ffmpeg.pid;
  const u1 = await api('POST', '/api/start', { id: add1.json.source.id });
  check('bytte fra lokal fil til URL-kilde', u1.status === 200 && u1.json.state === 'playing' && u1.json.input.vcodec === 'h264', `run=${u1.json.run} pid=${u1.json.ffmpeg.pid} ${u1.json.input.vcodec} ${u1.json.input.width}x${u1.json.input.height}`);
  check('gammel ffmpeg borte etter bytte til URL-kilde', !procs().some((p) => p.pid === pidLocal) && ffmpegs().length === 1, '');
  const wUrl = await watch(u1.json.run, 4000);
  check('URL-kilden leverer bilde', wUrl.binary > 20 && wUrl.bad === 0, `${wUrl.binary} binære meldinger, ${wUrl.bytes} byte`);
  const hitsPub = await getJson(PUBLIC_HELPER + '/treff');
  check('ffmpeg hentet fra kilden', hitsPub.treff.some((t) => t.sti === '/klipp.mp4' && /^Lavf/.test(t.agent)), `${hitsPub.antall} treff hos kilde-offentlig`);
  const guard1 = (await api('GET', '/health')).json.urlGuard;
  check('trafikken gikk gjennom URL-vakten', guard1.allowed > guard0.allowed, `godkjente forbindelser ${guard0.allowed} -> ${guard1.allowed}`);
  const envLine = execFileSync('docker', ['exec', CONTAINER, 'sh', '-c', `tr '\\0' '\\n' < /proc/${u1.json.ffmpeg.pid}/environ | grep -c -E '^(http_proxy=http://127\\.0\\.0\\.1:|ACCESS_TOKEN=)'; tr '\\0' ' ' < /proc/${u1.json.ffmpeg.pid}/cmdline | grep -o 'protocol_whitelist [a-z,]*'`], { encoding: 'utf8' }).trim().split('\n');
  check('ffmpeg kjører med proxy satt og uten «file» i protokoll-listen', envLine[0] === '1' && !/file|rtsp|udp/.test(envLine[1]), envLine[1]);

  const add2 = await addUrl(SRC + '/hls/strom.m3u8', 'Lab: HLS');
  const u2 = await api('POST', '/api/start', { id: add2.json.source.id });
  check('bytte URL -> URL (HLS-spilleliste)', add2.status === 201 && u2.status === 200 && u2.json.state === 'playing', `run=${u2.json.run} pid=${u2.json.ffmpeg.pid}`);
  check('gammel ffmpeg borte etter bytte URL -> URL', !procs().some((p) => p.pid === u1.json.ffmpeg.pid) && ffmpegs().length === 1, '');
  const wHls = await watch(u2.json.run, 4000);
  const hitsHls = await getJson(PUBLIC_HELPER + '/treff');
  check('HLS-kilden leverer bilde (segmenter hentet via vakten)', wHls.binary > 20 && hitsHls.treff.some((t) => /\/hls\/del\d+\.ts/.test(t.sti)), `${wHls.binary} binære meldinger, ${hitsHls.treff.filter((t) => /\.ts$/.test(t.sti)).length} segmenter hentet`);

  // ───────────────────────────────────────────────────────────────────────
  section('D. En «åpen» kilde kan ikke sende ffmpeg innover i serverens nett');
  const ctl = execFileSync('docker', ['exec', CONTAINER, 'node', '-e', `fetch('${INTERNAL}/ping').then(r=>console.log(r.status))`], { encoding: 'utf8' }).trim();
  const canary0 = await getJson(INTERNAL_HELPER + '/treff');
  check('kontroll: den interne adressen ER nåbar fra containeren uten vakten', ctl === '200' && canary0.antall === 1, `HTTP ${ctl}, ${canary0.antall} treff`);
  await fetch(INTERNAL_HELPER + '/nullstill');
  const hostile = [
    ['omdirigering til intern tjeneste', `${SRC}/omdiriger?til=${encodeURIComponent(INTERNAL + '/hemmelig.mp4')}`],
    ['omdirigering til skyens metadatatjeneste', `${SRC}/omdiriger?til=${encodeURIComponent('http://169.254.169.254/opc/v1/instance/')}`],
    ['omdirigering til egen backend (127.0.0.1)', `${SRC}/omdiriger?til=${encodeURIComponent('http://127.0.0.1:8080/health')}`],
    ['omdirigering til lokal fil', `${SRC}/omdiriger?til=${encodeURIComponent('file:///etc/passwd')}`],
    ['HLS-spilleliste med segment på intern adresse', `${SRC}/ond.m3u8?segment=${encodeURIComponent(INTERNAL + '/hemmelig.ts')}`],
    ['HLS-spilleliste med lokal fil som segment', `${SRC}/ond.m3u8?segment=${encodeURIComponent('file:///etc/passwd')}`],
  ];
  for (const [name, url] of hostile) {
    const ad = await addUrl(url, 'Fiendtlig: ' + name);
    const g0 = (await api('GET', '/health')).json.urlGuard.denied;
    const r = ad.status === 201 ? await api('POST', '/api/start', { id: ad.json.source.id }) : { status: 0, json: {} };
    await sleep(1500);
    const s2 = await api('GET', '/api/status');
    const g1 = (await api('GET', '/health')).json.urlGuard.denied;
    const noVideo = s2.json.stats.videoFrames === 0 && s2.json.state !== 'playing';
    check(`${name}: ingen avspilling`, ad.status === 201 && noVideo, `HTTP ${r.status}, state=${s2.json.state}, vakten avviste ${g1 - g0}: ${(s2.json.error || '').slice(0, 110)}`);
    await api('POST', '/api/stop', {});
  }
  const canary = await getJson(INTERNAL_HELPER + '/treff');
  check('den interne adressen fikk INGEN besøk', canary.antall === 0, `${canary.antall} treff hos kilde-intern`);
  check('ingen ffmpeg igjen etter de mislykkede forsøkene', ffmpegs().length === 0 && zombies().length === 0, '');
  const health = await api('GET', '/health');
  check('tjenesten er fortsatt frisk', health.json.status === 'ok', `urlGuard=${JSON.stringify(health.json.urlGuard)}`);

  // ───────────────────────────────────────────────────────────────────────
  section('E. Kilder fra sources.json (lagt inn av administrator)');
  const cfgList = await sourceIds();
  check('file:-oppføring i sources.json er hoppet over', !cfgList.some((s) => /ugyldig-protokoll/.test(s.id)), cfgList.filter((s) => s.id.startsWith('aapen-')).map((s) => s.id).join(', '));
  const lanNo = await api('POST', '/api/start', { id: 'aapen-lan-ikke-tillatt' });
  check('intern adresse uten "allowPrivate" starter ikke', lanNo.status === 502 && /intern/.test(lanNo.json.error), lanNo.json.error);
  const canary2 = await getJson(INTERNAL_HELPER + '/treff');
  check('… og nådde ikke den interne adressen', canary2.antall === 0, `${canary2.antall} treff`);
  const lanYes = await api('POST', '/api/start', { id: 'aapen-lan-tillatt' });
  check('intern adresse MED "allowPrivate": true spilles (administrators eget valg)', lanYes.status === 200 && lanYes.json.state === 'playing', `state=${lanYes.json.state}`);
  const rmCfg = await api('POST', '/api/sources/remove', { id: 'aapen-lan-tillatt' });
  check('kilder fra sources.json kan ikke fjernes fra spillersiden', rmCfg.status === 404, `HTTP ${rmCfg.status}`);

  section('F. Fjerne kilder');
  const u3 = await api('POST', '/api/start', { id: add1.json.source.id });
  const rm = await api('POST', '/api/sources/remove', { id: add1.json.source.id });
  await sleep(300);
  const stRm = await api('GET', '/api/status');
  check('fjerne kilden som spilles stopper avspillingen', u3.json.state === 'playing' && rm.status === 200 && stRm.json.state === 'idle' && ffmpegs().length === 0, `state=${stRm.json.state}`);
  await cleanupUserSources();
  const endList = await sourceIds();
  check('alle egne adresser fjernet', !endList.some((s) => s.removable), endList.map((s) => s.id).join(', '));
  check('ingen prosesser igjen', ffmpegs().length === 0 && zombies().length === 0, procs().map((p) => p.comm).join(' '));

  console.log(`\n${failed ? failed + ' sjekk(er) FEILET' : 'Alle sjekker OK'} (${passed} OK, ${failed} feil)`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Testen stoppet uventet:', e); process.exit(2); });
