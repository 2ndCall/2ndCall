#!/usr/bin/env node
'use strict';
// Kjører /probe i Chromium for en gitt testkilde og skriver råverdiene for synk side om side.
// Bruk:  node tests/synk-diagnose.js <base-url> <sekunder> <kilde> [ekstra query, f.eks. "lyd=enkel"]
const { chromium } = require('playwright');
const [BASE = 'https://localhost', SECONDS = '30', SOURCE = 'test-synk', EXTRA = ''] = process.argv.slice(2);
(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--no-proxy-server', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const context = await browser.newContext({ ignoreHTTPSErrors: process.env.IGNORE_TLS === '1' });
  const page = await context.newPage();
  const token = process.env.ACCESS_TOKEN ? '&token=' + encodeURIComponent(process.env.ACCESS_TOKEN) : '';
  await page.goto(`${BASE.replace(/\/$/, '')}/probe?auto=1&debug=1&sek=${SECONDS}&kilde=${SOURCE}${EXTRA ? '&' + EXTRA : ''}${token}`);
  await page.waitForFunction(() => window.__probe && window.__probe.finished, null, { timeout: (Number(SECONDS) + 60) * 1000 });
  const r = await page.evaluate(() => window.__probe.tests);
  await browser.close();
  const s = r.sync || {}, raw = s.raw || { medians: {}, rows: [] }, lat = r.latency || {};
  const f = (v, w = 9) => (v === null || v === undefined ? '–' : String(v)).padStart(w);
  const m = raw.medians;
  console.log(`\n### kilde=${SOURCE} | ${EXTRA || 'standard'} | lydmodus=${lat.audioMode} | ${SECONDS} s`);
  console.log(`AudioContext baseLatency=${raw.audioContext && raw.audioContext.baseLatencyMs} ms, outputLatency=${raw.audioContext && raw.audioContext.outputLatencyMs} ms | skjermoppdatering hver ${raw.rafIntervalMs} ms | synk-forsinkelse ${s.syncDelayMs} ms | MP3-buffer ${m.mp3BufferMinMs}–${m.mp3BufferMaxMs} ms`);
  console.log('    #   WS→rAF  dek→rAF PTSmod1s lydmod1s  MP3-buf     MÅLT  BER(sek)     DIFF BER(bilde)     DIFF');
  const line = (label, x) => console.log(`${label.padStart(5)}${f(x.wsRxToRafMs)}${f(x.decodeToRafMs)}${f(x.videoPtsMod1sMs)}${f(x.audioPosMod1sMs)}${f(x.mp3BufferMs)}${f(x.measuredMs)}${f(x.estimatedMs, 10)}${f(x.diffMs)}${f(x.frameEstimateMs, 11)}${f(x.frameDiffMs)}`);
  (raw.rows || []).slice(0, Number(process.env.ROWS || 4)).forEach((x, i) => line(String(i + 1), x));
  line('med', { ...m, measuredMs: s.measuredAudioMinusVideoMs, estimatedMs: s.estimatedAudioMinusVideoMs, diffMs: s.measuredMinusEstimatedMs });
  (s.thirds || []).forEach((t, i) => line('3del' + (i + 1), t));
  console.log(`      (${s.pairs} blink/pip-par i stabil periode; positivt = lyd etter bilde)`);
  if (process.env.JSON_OUT) require('fs').writeFileSync(process.env.JSON_OUT, JSON.stringify(r, null, 2));
})().catch((e) => { console.error(e); process.exit(2); });
