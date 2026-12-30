/* tesla-stream – /probe: tester nettleserens evner og måler FPS, forsinkelse og lyd/bilde-synk.
 * Parametre:  ?sek=20 (lengde på strømtesten)   ?auto=1 (start uten trykk; for automatiske tester)
 *             ?gl=0 (tving Canvas2D)             ?wasm=0 (tving JS-dekoder)
 *             ?lyd=enkel (vanlig <audio src> i stedet for MediaSource)
 *             ?kilde=test-1bilde (annen testkilde)  ?debug=1 (vis råverdier per blink/pip-par)       */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var params = new URLSearchParams(location.search);
  var STREAM_SECONDS = Math.max(8, Math.min(600, Number(params.get('sek')) || 20));
  $('secs').textContent = String(STREAM_SECONDS + 6);
  var report = { startedAt: null, finished: false, userAgent: navigator.userAgent, tests: {} };
  window.__probe = report;
  var rows = {};
  var ORDER = [['https', 'HTTPS / sikker kontekst'], ['webgl', 'WebGL'], ['wasm', 'WebAssembly'], ['websocket', 'WebSocket (WSS)'],
    ['audio', 'Lydavspilling (MP3)'], ['raf', 'Skjermoppdatering'], ['stream', 'Strøm: bilde på canvas'], ['fps', 'Strøm: bildefrekvens'],
    ['latency', 'Strøm: forsinkelse'], ['sync', 'Strøm: synk lyd/bilde']];
  ORDER.forEach(function (o) {
    var tr = document.createElement('tr');
    var th = document.createElement('th'); th.textContent = o[1];
    var res = document.createElement('td'); res.className = 'res wait'; res.textContent = '–';
    var det = document.createElement('td');
    tr.appendChild(th); tr.appendChild(res); tr.appendChild(det);
    $('rows').appendChild(tr);
    rows[o[0]] = { res: res, det: det };
  });
  var LABEL = { ok: 'OK', bad: 'FEIL', warn: 'OBS', wait: '…' };
  function set(key, verdict, detail, data) {
    rows[key].res.className = 'res ' + verdict; rows[key].res.textContent = LABEL[verdict];
    rows[key].det.textContent = detail || '';
    if (verdict !== 'wait') report.tests[key] = Object.assign({ result: verdict, detail: detail || '' }, data || {});
    $('json').textContent = JSON.stringify(report, null, 2);
  }
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var r1 = function (v) { return v === null || v === undefined ? null : Math.round(v * 10) / 10; };

  function testHttps() {
    var ok = location.protocol === 'https:' && window.isSecureContext;
    set('https', ok ? 'ok' : 'warn', location.protocol + '//' + location.host + (window.isSecureContext ? ' (sikker kontekst)' : ' (ikke sikker kontekst)'), { protocol: location.protocol, secureContext: !!window.isSecureContext });
  }
  function testWebgl() {
    var c = document.createElement('canvas'), gl = null, info = {};
    try { gl = c.getContext('webgl') || c.getContext('experimental-webgl'); } catch (e) { /* ikke støttet */ }
    if (gl) {
      var ext = gl.getExtension('WEBGL_debug_renderer_info');
      info.renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      info.maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      var c2 = document.createElement('canvas'); info.webgl2 = false;
      try { info.webgl2 = !!c2.getContext('webgl2'); } catch (e) { /* ikke støttet */ }
      info.jsmpegWebgl = JSMpeg.Renderer.WebGL.IsSupported();
      set('webgl', 'ok', info.renderer + ' · maks tekstur ' + info.maxTexture + (info.webgl2 ? ' · WebGL2' : ''), info);
    } else set('webgl', 'warn', 'WebGL mangler – spilleren bruker Canvas2D (tregere, men fungerer)', { jsmpegWebgl: false });
  }
  function testWasm() {
    var ok = typeof WebAssembly === 'object' && JSMpeg.WASMModule.IsSupported();
    set('wasm', ok ? 'ok' : 'warn', ok ? 'WebAssembly-dekoder tilgjengelig' : 'Mangler – JavaScript-dekoder brukes (tregere)', { supported: ok });
  }
  function testWebSocket() {
    set('websocket', 'wait', 'kobler til …');
    return new Promise(function (resolve) {
      var url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/echo';
      var ws, rtts = [], sent = 0, t0 = 0, done = false;
      var payload = new Uint8Array(1024);
      var finish = function (verdict, detail, data) { if (done) return; done = true; try { ws.close(); } catch (e) { /* lukket */ } set('websocket', verdict, detail, data); resolve(); };
      try { ws = new WebSocket(url); } catch (e) { return finish('bad', 'Kunne ikke opprette WebSocket: ' + e.message, { url: url }); }
      ws.binaryType = 'arraybuffer';
      var next = function () { sent += 1; t0 = performance.now(); ws.send(payload); };
      ws.onopen = next;
      ws.onmessage = function (ev) {
        rtts.push(performance.now() - t0);
        if (ev.data.byteLength !== 1024) return finish('bad', 'Feil størrelse på ekko', { url: url });
        if (sent < 20) next();
        else finish('ok', url + ' · binært ekko 20/20 · rundetid median ' + r1(TeslaStream.median(rtts)) + ' ms', { url: url, protocol: url.split(':')[0], rttMsMedian: r1(TeslaStream.median(rtts)), rttMsMax: r1(Math.max.apply(null, rtts)) });
      };
      ws.onerror = function () { finish('bad', 'WebSocket-feil mot ' + url, { url: url }); };
      ws.onclose = function (ev) { finish('bad', 'Lukket før testen var ferdig (kode ' + ev.code + ')', { url: url }); };
      setTimeout(function () { finish('bad', 'Tidsavbrudd etter 8 s', { url: url }); }, 8000);
    });
  }
  function testAudio() {
    set('audio', 'wait', 'spiller testtone …');
    var a = new Audio();
    var can = a.canPlayType('audio/mpeg');
    if (!can) { set('audio', 'bad', 'Nettleseren sier den ikke kan spille MP3', { canPlayType: can }); return Promise.resolve(); }
    a.src = '/probe/pip.mp3?r=' + Date.now(); a.volume = 0.3;
    var p; try { p = a.play(); } catch (e) { p = Promise.reject(e); }
    return Promise.resolve(p).then(function () { return sleep(900); }).then(function () {
      var t = a.currentTime; a.pause();
      var AC = window.AudioContext || window.webkitAudioContext;
      var ok = t > 0.3;
      set('audio', ok ? 'ok' : 'bad', (ok ? 'MP3 spilles av' : 'Avspillingen kom ikke i gang') + ' (posisjon ' + r1(t) + ' s etter 0,9 s) · canPlayType «' + can + '» · Web Audio ' + (AC ? 'ja' : 'nei'), { canPlayType: can, positionAfter900ms: r1(t), webAudio: !!AC });
    }).catch(function (e) {
      set('audio', 'bad', 'play() ble avvist: ' + (e && e.name ? e.name : e) + ' – trykk «Start test» på nytt', { canPlayType: can, error: String(e && e.name || e) });
    });
  }
  function testRaf() {
    set('raf', 'wait', 'måler …');
    return new Promise(function (resolve) {
      var n = 0, t0 = performance.now();
      var step = function (t) {
        n += 1;
        if (t - t0 < 2000) requestAnimationFrame(step);
        else { var hz = n / ((t - t0) / 1000); set('raf', hz >= 20 ? 'ok' : 'warn', r1(hz) + ' oppdateringer per sekund (requestAnimationFrame)', { hz: r1(hz) }); resolve(); }
      };
      requestAnimationFrame(step);
    });
  }

  function testStream() {
    ['stream', 'fps', 'latency', 'sync'].forEach(function (k) { set(k, 'wait', 'venter …'); });
    var samples = [];
    var sourceId = params.get('kilde') || 'test-synk';
    var player = new TeslaStream.Player({
      mount: $('mount'), audio: $('audio'), preserveDrawingBuffer: true,
      disableGl: params.get('gl') === '0', disableWasm: params.get('wasm') === '0', audioMode: params.get('lyd') || undefined,
      onUpdate: function (m) { var c = JSON.parse(JSON.stringify(m)); c.t = performance.now(); samples.push(c); }
    });
    window.__player = player;
    var meter = new TeslaStream.SyncMeter(player);
    meter.attachAudio();
    window.__meter = meter;
    return TeslaStream.api('POST', '/api/start', { id: sourceId, loop: true }).then(function (r) {
      if (!r.ok) throw new Error('Kunne ikke starte testkilden: ' + (r.data && r.data.error || r.status));
      set('stream', 'wait', 'spiller i ' + STREAM_SECONDS + ' s …');
      return sleep(STREAM_SECONDS * 1000);
    }).then(function () {
      var tEnd = performance.now();
      // Hopp over innsvingning: bruk siste to tredeler av målingene.
      var playing = samples.filter(function (m) { return m.state === 'playing' && m.fpsDecode > 0; });
      var tail = playing.slice(Math.floor(playing.length / 3));
      var pick = function (k, list) { return (list || tail).map(function (m) { return m[k]; }).filter(function (v) { return v !== null && v !== undefined && !isNaN(v); }); };
      var last = playing[playing.length - 1] || {};
      var fps = TeslaStream.median(pick('fpsDecode'));
      var target = player.status && player.status.output ? player.status.output.fps : null;
      set('stream', playing.length > 3 ? 'ok' : 'bad', playing.length > 3
        ? sourceId + ' · ' + last.width + '×' + last.height + ' via ' + last.renderer + ' + ' + last.decoder + '-dekoder · ' + Math.round(TeslaStream.median(pick('kbps'))) + ' kbit/s'
        : 'Ingen bilder ble dekodet', { source: sourceId, width: last.width, height: last.height, renderer: last.renderer, decoder: last.decoder, kbps: r1(TeslaStream.median(pick('kbps'))), framesDecoded: player.totals.frames, reconnects: player.totals.reconnects });
      set('fps', fps && target && fps > target * 0.9 ? 'ok' : 'warn',
        'dekodet ' + r1(fps) + ' bilder/s (kilden sender ' + target + ') · min ' + r1(TeslaStream.quantile(pick('fpsDecode'), 0)) + ' · dekodetid ' + r1(TeslaStream.median(pick('decodeMsPerFrame'))) + ' ms/bilde',
        { decodeFpsMedian: r1(fps), decodeFpsMin: r1(TeslaStream.quantile(pick('fpsDecode'), 0)), targetFps: target, renderHz: r1(TeslaStream.median(pick('fpsRender'))), decodeMsPerFrame: r1(TeslaStream.median(pick('decodeMsPerFrame'))) });
      var vLat = TeslaStream.median(pick('videoLatencyMs')), aLat = TeslaStream.median(pick('audioLatencyMs'));
      set('latency', vLat !== null ? 'ok' : 'warn',
        'bilde ' + Math.round(vLat) + ' ms fra server til canvas (herav ' + Math.round(last.videoDelayMs) + ' ms bevisst synk-forsinkelse) · lyd ' + (aLat === null ? '–' : Math.round(aLat) + ' ms') + ' (modus ' + last.audioMode + ') · WS-rundetid ' + r1(last.rttMs) + ' ms',
        { videoLatencyMs: r1(vLat), audioLatencyMs: r1(aLat), syncDelayMs: r1(last.videoDelayMs), rttMs: r1(last.rttMs), audioMode: last.audioMode, audioFallbackReason: player.audioFallbackReason || null });

      // Faktisk målt synk: blink på canvas mot pip i lyden, etter at auto-synk har stabilisert seg.
      // Fortegn overalt: positivt = lyden kommer ETTER bildet.
      var settleFrom = tEnd - Math.min(STREAM_SECONDS * 0.6, STREAM_SECONDS - 6) * 1000;
      var res = meter.result(settleFrom), all = meter.result(0);
      var rows = meter.rawPairs(settleFrom);
      rows.forEach(function (row) { // klientens anslag for sekundet blinket falt i
        var best = null;
        playing.forEach(function (m) { if (m.avOffsetMs === null || m.avOffsetMs === undefined) return; var d = Math.abs((m.t - 500) - row.flashT); if (best === null || d < best.d) best = { d: d, v: m.avOffsetMs }; });
        row.estimatedMs = best ? best.v : null;                        // median for sekundet (det regulatoren bruker)
        row.diffMs = best ? row.measuredMs - best.v : null;
        row.frameDiffMs = row.frameEstimateMs === null || row.frameEstimateMs === undefined ? null : row.measuredMs - row.frameEstimateMs;
      });
      var col = function (k, list) { return (list || rows).map(function (x) { return x[k]; }).filter(function (v) { return v !== null && v !== undefined && !isNaN(v); }); };
      var est = TeslaStream.median(col('estimatedMs'));
      var diff = TeslaStream.median(col('diffMs'));
      // Drift: del den stabile perioden i tre og sammenlign
      var thirds = [0, 1, 2].map(function (i) {
        var from = settleFrom + (tEnd - settleFrom) * i / 3, to = settleFrom + (tEnd - settleFrom) * (i + 1) / 3;
        var part = rows.filter(function (x) { return x.flashT >= from && x.flashT < to; });
        return { pairs: part.length, measuredMs: r1(TeslaStream.median(col('measuredMs', part))), estimatedMs: r1(TeslaStream.median(col('estimatedMs', part))), diffMs: r1(TeslaStream.median(col('diffMs', part))),
          frameEstimateMs: r1(TeslaStream.median(col('frameEstimateMs', part))), frameDiffMs: r1(TeslaStream.median(col('frameDiffMs', part))) };
      });
      var raw = {
        audioContext: meter.ctx ? { baseLatencyMs: r1((meter.ctx.baseLatency || 0) * 1000), outputLatencyMs: r1((meter.ctx.outputLatency || 0) * 1000), sampleRate: meter.ctx.sampleRate } : null,
        rafIntervalMs: r1(player.rafMs),
        medians: { wsRxToRafMs: r1(TeslaStream.median(col('wsRxToRafMs'))), decodeToRafMs: r1(TeslaStream.median(col('decodeToRafMs'))),
          videoPtsMod1sMs: r1(TeslaStream.median(col('videoPtsMod1sMs'))), audioPosMod1sMs: r1(TeslaStream.median(col('audioPosMod1sMs'))),
          mp3BufferMs: r1(TeslaStream.median(col('mp3BufferMs'))), mp3BufferMinMs: r1(TeslaStream.quantile(col('mp3BufferMs'), 0)), mp3BufferMaxMs: r1(TeslaStream.quantile(col('mp3BufferMs'), 1)),
          syncDelayMs: r1(TeslaStream.median(col('syncDelayMs'))), frameEstimateMs: r1(TeslaStream.median(col('frameEstimateMs'))), frameDiffMs: r1(TeslaStream.median(col('frameDiffMs'))) },
        rows: params.get('debug') === '1' ? rows.map(function (x) { var o = {}; Object.keys(x).forEach(function (k) { o[k] = r1(x[k]); }); return o; }) : undefined
      };
      var verdict = res.offsetMs === null ? 'warn' : Math.abs(res.offsetMs) <= 120 ? 'ok' : 'warn';
      set('sync', verdict, res.offsetMs === null
        ? 'Fikk ikke målt (blink: ' + res.flashes + ', pip: ' + res.beeps + (res.error ? ', ' + res.error : '') + ')'
        : 'målt: lyd ' + Math.abs(Math.round(res.offsetMs)) + ' ms ' + (res.offsetMs >= 0 ? 'etter' : 'før') + ' bildet (' + res.pairs + ' blink/pip-par, 10–90 %: ' + Math.round(res.p10) + ' til ' + Math.round(res.p90) + ' ms) · klientens anslag: ' + (est === null ? '–' : (est >= 0 ? '+' : '') + Math.round(est) + ' ms') + ' · differanse: ' + (diff === null ? '–' : Math.round(diff) + ' ms'),
        { measuredAudioMinusVideoMs: r1(res.offsetMs), p10: r1(res.p10), p90: r1(res.p90), pairs: res.pairs, flashes: res.flashes, beeps: res.beeps, method: res.method,
          estimatedAudioMinusVideoMs: r1(est), measuredMinusEstimatedMs: r1(diff), thirds: thirds, syncDelayMs: r1(last.videoDelayMs),
          wholeRun: { offsetMs: r1(all.offsetMs), pairs: all.pairs }, raw: raw });
      report.timeline = samples.map(function (m) { return { state: m.state, fps: r1(m.fpsDecode), av: r1(m.avOffsetMs), delay: r1(m.videoDelayMs), lat: r1(m.videoLatencyMs), audio: m.audioState }; });
      if (params.get('debug') === '1') drawDebug(raw, thirds);
    }).catch(function (e) {
      set('stream', 'bad', String(e && e.message || e));
    }).then(function () {
      meter.destroy(); player.destroy();
      return TeslaStream.api('POST', '/api/stop', {}).catch(function () {});
    });
  }

  // ?debug=1: råverdier per blink/pip-par, for feilsøking av synk
  function drawDebug(raw, thirds) {
    var host = $('debug');
    host.textContent = '';
    var f = function (v) { return v === null || v === undefined ? '–' : String(Math.round(v * 10) / 10); };
    var head = document.createElement('p'); head.className = 'hint';
    head.textContent = 'AudioContext baseLatency ' + (raw.audioContext ? f(raw.audioContext.baseLatencyMs) : '–') + ' ms · outputLatency ' + (raw.audioContext ? f(raw.audioContext.outputLatencyMs) : '–') +
      ' ms · skjermoppdatering hver ' + f(raw.rafIntervalMs) + ' ms';
    host.appendChild(head);
    var cols = [['#', null], ['siste WS-ramme → rAF', 'wsRxToRafMs'], ['dekodet → rAF', 'decodeToRafMs'], ['bilde-PTS mod 1 s', 'videoPtsMod1sMs'], ['lydposisjon mod 1 s', 'audioPosMod1sMs'],
      ['MP3-buffer', 'mp3BufferMs'], ['synk-forsinkelse', 'syncDelayMs'], ['MÅLT', 'measuredMs'], ['BEREGNET (sekund)', 'estimatedMs'], ['DIFF', 'diffMs'], ['BEREGNET (bildet)', 'frameEstimateMs'], ['DIFF', 'frameDiffMs']];
    var table = document.createElement('table'); table.className = 'debug';
    var tr = document.createElement('tr');
    cols.forEach(function (c) { var th = document.createElement('th'); th.textContent = c[0]; tr.appendChild(th); });
    table.appendChild(tr);
    var addRow = function (label, obj) {
      var row = document.createElement('tr');
      cols.forEach(function (c) { var td = document.createElement('td'); td.textContent = c[1] === null ? label : f(obj[c[1]]); row.appendChild(td); });
      table.appendChild(row);
    };
    raw.rows.forEach(function (x, i) { addRow(String(i + 1), x); });
    thirds.forEach(function (t, i) { addRow('tredel ' + (i + 1), t); });
    host.appendChild(table);
  }

  var running = false;
  function run() {
    if (running) return;
    running = true; $('run').disabled = true; $('run').textContent = 'Tester …';
    report.startedAt = new Date().toISOString(); report.finished = false; report.tests = {};
    report.screen = { width: screen.width, height: screen.height, dpr: window.devicePixelRatio, viewport: window.innerWidth + 'x' + window.innerHeight };
    report.hardware = { cores: navigator.hardwareConcurrency || null, memoryGB: navigator.deviceMemory || null };
    testHttps(); testWebgl(); testWasm();
    testWebSocket().then(testAudio).then(testRaf).then(testStream).then(function () {
      report.finished = true;
      $('json').textContent = JSON.stringify(report, null, 2);
      return TeslaStream.api('POST', '/api/probe-report', report).catch(function () {});
    }).then(function () { running = false; $('run').disabled = false; $('run').textContent = 'Kjør testen på nytt'; });
  }
  $('run').addEventListener('click', run);
  if (params.get('auto') === '1') run();
})();
