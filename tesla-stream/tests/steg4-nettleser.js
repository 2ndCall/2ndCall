#!/usr/bin/env node
'use strict';
// Steg 4 i ekte Chromium: bytt kilde ved å trykke i kildelisten, legg til og fjern en åpen adresse,
// og bekreft at bilde, lyd og synk kommer i gang igjen etter hvert bytte.
// Krever testoppsettet (tests/compose.steg4.yml).  Bruk:  IGNORE_TLS=1 node tests/steg4-nettleser.js https://localhost
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');

const BASE = (process.argv[2] || process.env.BASE || 'https://localhost').replace(/\/$/, '');
const CONTAINER = process.env.CONTAINER || 'tesla-stream-stream-1';
const OUT = path.join(__dirname, 'out');
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? '  [OK]  ' : '  [FEIL]'} ${name}${detail ? ' – ' + detail : ''}`); if (!ok) failed++; };
const ffmpegPids = () => execFileSync('docker', ['exec', CONTAINER, 'sh', '-c', 'for d in /proc/[0-9]*; do [ "$(cat $d/comm 2>/dev/null)" = ffmpeg ] && echo ${d#/proc/}; done; true'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map(Number);

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--no-proxy-server', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const context = await browser.newContext({ ignoreHTTPSErrors: process.env.IGNORE_TLS === '1', viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); });
  page.on('dialog', (d) => d.accept());
  const token = process.env.ACCESS_TOKEN ? '?token=' + encodeURIComponent(process.env.ACCESS_TOKEN) : '';
  const metrics = () => page.evaluate(() => { const m = window.__player.metrics; const c = document.querySelector('#mount canvas');
    return { state: m.state, run: m.run, source: m.source && m.source.id, fps: m.fpsDecode, w: c && c.width, h: c && c.height, canvases: document.querySelectorAll('#mount canvas').length,
      audio: m.audioState, av: m.avOffsetMs, delay: m.videoDelayMs, frames: m.totals.frames, pill: document.getElementById('pill').textContent, msg: document.getElementById('msg').textContent }; });
  /** Venter til kilden spiller stabilt, og samler deretter klientens synk-anslag i noen sekunder. */
  async function settled(id, width) {
    await page.waitForFunction(([i, w]) => { const m = window.__player.metrics; const c = document.querySelector('#mount canvas');
      return m.state === 'playing' && m.source && m.source.id === i && c && c.width === w && m.fpsDecode > 20 && m.audioState === 'spiller' && m.avOffsetMs !== null; }, [id, width]);
    await page.waitForTimeout(3500); // la synken falle til ro etter byttet
    const av = [];
    for (let i = 0; i < 4; i++) { await page.waitForTimeout(1000); av.push((await metrics()).av); }
    return { ...(await metrics()), avSamples: av.map((v) => Math.round(v * 10) / 10) };
  }
  const clickSource = (id) => page.click(`#sources button.src[data-id="${id}"]`);
  const current = () => page.evaluate(() => { const b = document.querySelector('#sources button[aria-current="true"]'); return b && b.getAttribute('data-id'); });

  console.log(`Chromium ${browser.version()} mot ${BASE}`);
  await page.goto(BASE + '/' + token, { waitUntil: 'load' });
  await page.waitForSelector('#sources button.src');
  const ids = await page.$$eval('#sources button.src', (bs) => bs.map((b) => b.getAttribute('data-id')));
  check('kildelisten viser minst to kilder', ids.includes('test-synk') && ids.includes('test-bjelker'), ids.join(', '));
  check('skjemaet «Legg til åpen strøm» vises', await page.isVisible('#add'), '');

  await clickSource('test-synk');
  const m1 = await settled('test-synk', 640);
  const pid1 = ffmpegPids();
  check('kilde 1 spiller etter trykk', m1.fps > 20 && m1.canvases === 1, `${m1.w}×${m1.h}, ${m1.fps.toFixed(1)} bilder/s, lyd ${m1.audio}, «${m1.pill}»`);
  check('kilde 1: lyd og bilde i synk', m1.avSamples.every((v) => Math.abs(v) < 20), `klientens anslag ${m1.avSamples.join(' / ')} ms`);
  check('kilde 1 er markert i listen', (await current()) === 'test-synk', '');

  await clickSource('test-bjelker');
  const m2 = await settled('test-bjelker', 480);
  const pid2 = ffmpegPids();
  check('bytte til kilde 2 ved trykk: nytt bilde i ny oppløsning', m2.run === m1.run + 1 && m2.w === 480 && m2.h === 270 && m2.fps > 20, `${m2.w}×${m2.h}, ${m2.fps.toFixed(1)} bilder/s, run ${m1.run} -> ${m2.run}`);
  check('bare ett lerret (det gamle er fjernet)', m2.canvases === 1, `${m2.canvases} canvas`);
  check('lyden kom i gang igjen etter byttet', m2.audio === 'spiller', m2.audio);
  check('kilde 2: lyd og bilde i synk etter byttet', m2.avSamples.every((v) => Math.abs(v) < 20), `klientens anslag ${m2.avSamples.join(' / ')} ms, kø ${Math.round(m2.delay)} ms`);
  check('kilde 2 er markert i listen', (await current()) === 'test-bjelker', '');
  check('på serveren: gammel ffmpeg borte, én ny kjører', pid1.length === 1 && pid2.length === 1 && pid1[0] !== pid2[0], `pid ${pid1} -> ${pid2}`);

  await clickSource('test-synk');
  const m3 = await settled('test-synk', 640);
  check('tilbake til kilde 1: i synk igjen', m3.w === 640 && m3.fps > 20 && m3.avSamples.every((v) => Math.abs(v) < 20), `${m3.fps.toFixed(1)} bilder/s, anslag ${m3.avSamples.join(' / ')} ms`);

  // Legg til en åpen adresse fra skjemaet
  await page.fill('#add-url', 'http://169.254.169.254/opc/v1/instance/');
  await page.click('#add-go');
  await page.waitForFunction(() => /ikke lagt til/.test(document.getElementById('msg').textContent));
  check('utrygg adresse avvises med forklaring i siden', true, (await metrics()).msg);
  await page.fill('#add-url', 'file:///etc/passwd');
  await page.click('#add-go');
  await page.waitForTimeout(500);
  check('file:-adresse kommer ikke i listen', (await page.$$eval('#sources button.rm', (b) => b.length)) === 0, (await metrics()).msg || 'stoppet av nettleserens egen kontroll av feltet');

  await page.fill('#add-url', 'http://kilde-offentlig:8000/klipp.mp4');
  await page.fill('#add-title', 'Åpen testkilde');
  await page.click('#add-go');
  await page.waitForSelector('#sources button.rm');
  const added = await page.$$eval('#sources .has-rm button.src', (bs) => bs.map((b) => ({ id: b.getAttribute('data-id'), text: b.textContent })));
  check('åpen adresse lagt til og vist i listen', added.length === 1 && /Åpen testkilde/.test(added[0].text) && /kilde-offentlig/.test(added[0].text), added[0] && added[0].text);
  await clickSource(added[0].id);
  const m4 = await settled(added[0].id, 320);
  const pid4 = ffmpegPids();
  check('bytte til URL-kilden: spiller i synk', m4.w === 320 && m4.fps > 20 && m4.avSamples.every((v) => Math.abs(v) < 20), `${m4.w}×${m4.h}, ${m4.fps.toFixed(1)} bilder/s, anslag ${m4.avSamples.join(' / ')} ms`);
  check('på serveren: fortsatt nøyaktig én ffmpeg', pid4.length === 1 && pid4[0] !== pid2[0], `pid ${pid4}`);
  await page.screenshot({ path: path.join(OUT, 'steg4-kildevelger.png') });

  await page.click('#sources button.rm');
  await page.waitForFunction(() => !document.querySelector('#sources button.rm') && window.__player.metrics.state === 'idle');
  check('«Fjern» mens kilden spiller: stopper og fjerner den', ffmpegPids().length === 0, `«${(await metrics()).pill}», 0 ffmpeg`);

  await clickSource('test-bjelker');
  await settled('test-bjelker', 480);
  await page.click('#stop');
  await page.waitForFunction(() => window.__player.metrics.state === 'idle');
  await page.waitForTimeout(400);
  check('«Stopp»: avspilling stoppet, ingen ffmpeg', ffmpegPids().length === 0, `«${(await metrics()).pill}»`);
  check('ingen JavaScript-feil underveis', errors.length === 0, errors.slice(0, 3).join(' | '));

  await browser.close();
  console.log(failed ? `\n${failed} sjekk(er) FEILET` : '\nAlle sjekker OK');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Testen stoppet uventet:', e); process.exit(2); });
