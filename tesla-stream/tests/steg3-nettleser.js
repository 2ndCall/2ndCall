#!/usr/bin/env node
'use strict';
// Steg 3: last sidene over HTTPS i ekte Chromium, bekreft WebSocket-status 101 og kjør /probe.
// Bruk:  node tests/steg3-nettleser.js [https://localhost] [sekunder]
// Miljø: IGNORE_TLS=1 godtar selvsignert sertifikat (kun for lokal test med TLS_MODE=internal)
//        ACCESS_TOKEN=<kode> hvis tilgangskode er slått på
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = (process.argv[2] || process.env.BASE || 'https://localhost').replace(/\/$/, '');
const SECONDS = Number(process.argv[3] || 20);
const OUT = path.join(__dirname, 'out');
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? '  [OK]  ' : '  [FEIL]'} ${name}${detail ? ' – ' + detail : ''}`); if (!ok) failed++; };

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({
    args: ['--autoplay-policy=no-user-gesture-required', '--no-proxy-server', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
  const context = await browser.newContext({ ignoreHTTPSErrors: process.env.IGNORE_TLS === '1', viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  // WebSocket-håndtrykk slik nettleseren selv ser dem (Chrome DevTools Protocol)
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const sockets = new Map();
  cdp.on('Network.webSocketCreated', (e) => sockets.set(e.requestId, { url: e.url, status: null, frames: 0, bytes: 0 }));
  cdp.on('Network.webSocketHandshakeResponseReceived', (e) => { const s = sockets.get(e.requestId); if (s) { s.status = e.response.status; s.statusText = e.response.statusText; } });
  cdp.on('Network.webSocketFrameReceived', (e) => { const s = sockets.get(e.requestId); if (s && e.response.opcode === 2) { s.frames++; s.bytes += Math.floor(e.response.payloadData.length * 3 / 4); } });

  console.log(`Chromium ${browser.version()} mot ${BASE}`);
  const token = process.env.ACCESS_TOKEN ? '?token=' + encodeURIComponent(process.env.ACCESS_TOKEN) : '';
  const res = await page.goto(BASE + '/' + token, { waitUntil: 'load' });
  const sec = await res.securityDetails();
  check('Spillersiden lastes over HTTPS', res.status() === 200 && page.url().startsWith('https://'), `HTTP ${res.status()} ${page.url()}`);
  check('TLS-detaljer', !!sec, sec ? `${sec.protocol}, utsteder «${sec.issuer}», gyldig til ${new Date(sec.validTo * 1000).toISOString().slice(0, 10)}` : 'ingen');
  await page.waitForFunction(() => document.querySelectorAll('#sources .src').length > 0, null, { timeout: 10000 });
  const sourceCount = await page.locator('#sources .src').count();
  check('Kildelisten vises', sourceCount >= 2, `${sourceCount} kilder`);
  await page.waitForFunction(() => window.__player && window.__player.connected, null, { timeout: 10000 });
  await page.screenshot({ path: path.join(OUT, 'steg3-spiller-ledig.png') });

  // Probe-visningen
  const probeUrl = `${BASE}/probe?auto=1&sek=${SECONDS}`;
  const pres = await page.goto(probeUrl, { waitUntil: 'load' });
  check('/probe lastes over HTTPS', pres.status() === 200, `HTTP ${pres.status()}`);
  await page.waitForFunction(() => window.__probe && window.__probe.finished, null, { timeout: (SECONDS + 60) * 1000 });
  const report = await page.evaluate(() => window.__probe);
  await page.screenshot({ path: path.join(OUT, 'steg3-probe.png'), fullPage: true });
  fs.writeFileSync(path.join(OUT, 'steg3-probe.json'), JSON.stringify(report, null, 2));

  console.log('\n/probe-resultat:');
  for (const [key, t] of Object.entries(report.tests)) check(`probe: ${key}`, t.result === 'ok', t.detail);

  console.log('\nWebSocket-forbindelser sett av nettleseren:');
  const video = [...sockets.values()].filter((s) => s.url.includes('/ws/video'));
  for (const s of sockets.values()) console.log(`  ${s.url.replace(/cid=[^&]+/, 'cid=…')} -> ${s.status} ${s.statusText || ''} (${s.frames} binære rammer, ${s.bytes} byte)`);
  check('wss://…/ws/video ga 101 Switching Protocols', video.length > 0 && video.every((s) => s.status === 101), `${video.length} forbindelse(r)`);
  check('wss://…/ws/echo ga 101 Switching Protocols', [...sockets.values()].some((s) => s.url.includes('/ws/echo') && s.status === 101));
  check('binære videorammer mottatt i nettleseren', video.reduce((n, s) => n + s.frames, 0) > SECONDS * 5, `${video.reduce((n, s) => n + s.frames, 0)} rammer`);
  const fps = report.tests.fps || {};
  check('målbar FPS på canvas', fps.decodeFpsMedian > 0, `${fps.decodeFpsMedian} bilder/s dekodet (mål ${fps.targetFps}), skjerm ${fps.renderHz} Hz`);
  check('ingen JavaScript-feil på sidene', errors.length === 0, errors.slice(0, 3).join(' | '));

  await browser.close();
  console.log(failed ? `\n${failed} sjekk(er) FEILET` : '\nAlle sjekker OK');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Testen kunne ikke kjøres:', e); process.exit(2); });
