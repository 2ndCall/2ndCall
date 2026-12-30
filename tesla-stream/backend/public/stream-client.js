/* tesla-stream – felles klientkjerne for spilleren (/) og probe-visningen (/probe).
 *
 *  Bilde: MPEG1-TS over WebSocket -> JSMpeg -> <canvas>
 *  Lyd:   MP3 over HTTP           -> <audio>  (helt adskilt fra bildet)
 *
 * Synk: LYDEN ER HOVEDKLOKKE. <audio> bufrer alltid noe før den spiller, så lyden kommer senere enn
 * bildet. Hvert bilde har et tidsstempel (PTS), og klienten slipper et bilde til dekoderen først når
 * lyden har nådd samme tidspunkt i filmen. Videodata som kommer for tidlig holdes tilbake i en kø.
 *
 * Skrevet uten nyere syntaks (ingen ?. eller ??) for å fungere i eldre innebygd Chromium.
 */
(function (global) {
  'use strict';

  var now = function () { return performance.now(); };
  var LEAD_TARGET_MS = 120; // videodata skal ligge klare i dekoderen så lenge før de skal vises
  function median(arr) {
    if (!arr.length) return null;
    var a = arr.slice().sort(function (x, y) { return x - y; });
    var m = a.length >> 1;
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }
  function quantile(arr, q) {
    if (!arr.length) return null;
    var a = arr.slice().sort(function (x, y) { return x - y; });
    return a[Math.min(a.length - 1, Math.max(0, Math.round(q * (a.length - 1))))];
  }
  function randomId() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36); }
  function mseSupported() {
    try {
      return !!(global.MediaSource && global.MediaSource.isTypeSupported('audio/mpeg') && global.ReadableStream && global.fetch);
    } catch (e) { return false; }
  }

  // ── JSMpeg-kilde: WebSocket med justerbar forsinkelse og tekstmeldinger til siden ──
  function DelayedWSSource(url, options) {
    this.url = url;
    this.hooks = options.tsHooks;
    this.streaming = true;
    this.established = false;
    this.completed = false;
    this.progress = 0;
    this.destination = null;
    this.socket = null;
    this.queue = [];
    this.queuedBytes = 0;
    this.timer = 0;
    this.destroyed = false;
  }
  DelayedWSSource.prototype.connect = function (destination) { this.destination = destination; };
  DelayedWSSource.prototype.resume = function () {};
  DelayedWSSource.prototype.start = function () {
    var self = this;
    this.socket = new WebSocket(this.url);
    this.socket.binaryType = 'arraybuffer';
    this.socket.onopen = function () { self.progress = 1; self.hooks.onOpen(self); };
    this.socket.onclose = function (ev) { if (!self.destroyed) self.hooks.onClose(ev); };
    this.socket.onerror = function () {};
    this.socket.onmessage = function (ev) {
      if (typeof ev.data === 'string') {
        var msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
        self.hooks.onText(msg);
        return;
      }
      self.hooks.onBinary(ev.data.byteLength);
      self.queue.push({ at: now(), data: ev.data });
      self.queuedBytes += ev.data.byteLength;
      while (self.queuedBytes > 24 * 1024 * 1024 && self.queue.length > 1) { // vern mot ubegrenset minnebruk
        self.queuedBytes -= self.queue.shift().data.byteLength;
      }
      self.flush();
    };
    this.timer = setInterval(function () { self.flush(); }, 8);
  };
  DelayedWSSource.prototype.flush = function () {
    var limit = now() - this.hooks.getDelayMs();
    while (this.queue.length && this.queue[0].at <= limit) {
      var item = this.queue.shift();
      this.queuedBytes -= item.data.byteLength;
      this.established = true;
      if (this.destination) this.destination.write(item.data);
    }
  };
  DelayedWSSource.prototype.send = function (obj) {
    if (this.socket && this.socket.readyState === 1) this.socket.send(JSON.stringify(obj));
  };
  DelayedWSSource.prototype.destroy = function () {
    this.destroyed = true;
    clearInterval(this.timer);
    this.queue = []; this.queuedBytes = 0;
    if (this.socket) { try { this.socket.close(); } catch (e) { /* allerede lukket */ } }
  };

  // ── Spiller ────────────────────────────────────────────────────────────
  /**
   * opts: { mount: HTMLElement (canvas legges inn her), audio: HTMLAudioElement,
   *         onUpdate: function(metrics), autoSync: true, preserveDrawingBuffer: false,
   *         disableGl: false, disableWasm: false }
   */
  function Player(opts) {
    this.opts = opts;
    this.mount = opts.mount;
    this.audio = opts.audio;
    this.autoSync = opts.autoSync !== false;
    this.cid = randomId();
    this.jsmpeg = null;
    this.canvas = null;
    this.source = null;
    this.status = null;         // siste tilstand fra serveren
    this.boundRun = null;
    this.closed = false;
    this.connected = false;
    this.reconnectTimer = 0;
    this.audioWanted = true;
    this.audioAid = null;
    this.audioStartS = null;
    this.audioState = 'av';     // av | kobler | spiller | blokkert | feil | ingen-lyd
    // Lydmodus: «mse» mater MP3-strømmen inn via MediaSource (lav forsinkelse, ca. 0,3 s).
    // «enkel» er vanlig <audio src>; Chromium leser da 32 kB om gangen = ca. 4 s ved 64 kbit/s.
    this.audioMode = opts.audioMode === 'enkel' || !mseSupported() ? 'enkel' : 'mse';
    this.mse = null;
    this.audioRetryTimer = 0;
    this.delayMs = 0;           // grovjustering: hvor lenge videodata holdes i kø før de går til dekoderen
    this.syncHoldUntil = 0;
    this.audioHold = false;     // venter på at lyden skal starte før første bilde vises
    this.audioHoldDeadline = 0;
    this.runFrames = 0;
    this.clockOffset = null;    // server-epoke minus performance.now()
    this.rttMs = null;
    this.pings = [];
    this.clocks = [];
    this.ptsQueue = [];
    this.lastPts = null;
    this.win = this._emptyWindow();
    this.metrics = { state: 'kobler til', fpsDecode: 0, fpsRender: 0 };
    this.totals = { frames: 0, bytes: 0, reconnects: 0, runs: 0 };
    this.flashListeners = [];
    this.lastWsRxT = 0;         // når siste binære WebSocket-melding kom
    this.lastRafT = 0;          // siste requestAnimationFrame
    this.rafMs = 1000 / 60;     // målt tid mellom skjermoppdateringer
    this.rafIntervals = [];
    this.decodeLog = [];        // {t, rel}: når hvert bilde ble dekodet og dets tid i filmen
    var self = this;
    this._raf = function (t) { self._onRaf(t); };
    this.rafId = requestAnimationFrame(this._raf);
    this.tick = setInterval(function () { self._everySecond(); }, 1000);
    this.pingTimer = setInterval(function () { self._ping(); }, 2000);
    this._audioEvents();
    this._connect();
  }

  Player.prototype._emptyWindow = function () {
    return { start: now(), frames: 0, rafs: 0, bytes: 0, decodeMs: 0, latency: [], av: [], audioLat: [], lead: [] };
  };

  Player.prototype._wsUrl = function (run) {
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    return proto + location.host + '/ws/video?cid=' + this.cid + (run !== null && run !== undefined ? '&run=' + run : '');
  };

  Player.prototype._connect = function (run) {
    var self = this;
    this._teardownVideo();
    if (this.closed) return;
    var canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 360;
    this.mount.textContent = '';
    this.mount.appendChild(canvas);
    this.canvas = canvas;
    this.ptsQueue = []; this.lastPts = null; this.clocks = []; this.runFrames = 0;
    this.boundRun = run === undefined ? null : run;
    var hooks = {
      getDelayMs: function () { return self.audioHold ? 1e9 : self.delayMs; },
      onOpen: function (src) { self.connected = true; self.source = src; self._ping(); },
      onClose: function () { self.connected = false; self._scheduleReconnect(); },
      onText: function (msg) { self._onText(msg); },
      onBinary: function (n) { self.win.bytes += n; self.totals.bytes += n; self.lastWsRxT = now(); }
    };
    this.jsmpeg = new JSMpeg.Player(this._wsUrl(run), {
      canvas: canvas, audio: false, source: DelayedWSSource, tsHooks: hooks,
      videoBufferSize: 2 * 1024 * 1024, decodeFirstFrame: false, pauseWhenHidden: false,
      preserveDrawingBuffer: !!this.opts.preserveDrawingBuffer,
      disableGl: !!this.opts.disableGl, disableWebAssembly: !!this.opts.disableWasm,
      onVideoDecode: function (decoder, elapsedMs) { self._onDecode(elapsedMs); }
    });
    this.source = this.jsmpeg.source;
    this.renderer = this.jsmpeg.renderer && this.jsmpeg.renderer.gl ? 'webgl' : 'canvas2d';
    this.decoder = this.jsmpeg.wasmModule ? 'wasm' : 'js';
    // Les PTS for hvert bilde som går inn i dekoderen (ett bilde per PES-pakke), slik at vi vet
    // nøyaktig hvilket tidspunkt i filmen hvert bilde hører til.
    var video = this.jsmpeg.video;
    var origWrite = video.write;
    video.write = function (pts, buffers) {
      origWrite.call(video, pts, buffers);
      if (video.hasSequenceHeader) {
        self.ptsQueue.push(pts);
        if (self.ptsQueue.length > 2000) self.ptsQueue.splice(0, self.ptsQueue.length - 2000);
        var master = self._audioClockS();
        if (master !== null) self.win.lead.push((pts - master) * 1000); // hvor tidlig bildet kom i forhold til lyden
      }
    };
    // JSMpeg dekoder normalt ett bilde per skjermoppdatering så fort data finnes. Vi styrer det selv,
    // slik at bildene vises etter tidsstempel og ikke etter når de tilfeldigvis ankom.
    this.jsmpeg.updateForStreaming = function () { self._pump(); };
  };

  /** Lydens posisjon i filmen (sekunder), eller null når lyden ikke kan brukes som klokke. */
  Player.prototype._audioClockS = function () {
    if (!this.autoSync || this.audioState !== 'spiller' || this.audioStartS === null || this.audio.paused) return null;
    return this.audioStartS + this.audio.currentTime;
  };

  /**
   * Kalles én gang per skjermoppdatering. Et bilde som dekodes nå blir synlig ved NESTE oppdatering
   * (om rafMs). Det skal derfor dekodes nå hvis tidsstempelet ligger før midtpunktet mellom neste og
   * nest-neste oppdatering, målt på lydklokken: pts <= lyd + 1,5 × rafMs. Da havner hvert bilde på den
   * oppdateringen som ligger nærmest riktig tidspunkt (feil innenfor ± en halv oppdatering).
   */
  Player.prototype._pump = function () {
    var video = this.jsmpeg && this.jsmpeg.video;
    if (!video) return;
    var master = this._audioClockS();
    if (master === null || !this.ptsQueue.length) { video.decode(); return; } // uten lydklokke: vis så fort som mulig
    var due = master + 1.5 * this.rafMs / 1000;
    if (this.ptsQueue[0] - due > 20) { video.decode(); return; }             // klokkene henger ikke sammen: ikke frys bildet
    for (var n = 0; n < 3 && this.ptsQueue.length && this.ptsQueue[0] <= due; n++) { // inntil 3 per runde for å ta igjen etterslep
      if (!video.decode()) break;
    }
  };

  Player.prototype._teardownVideo = function () {
    clearTimeout(this.reconnectTimer);
    if (this.jsmpeg) {
      try { this.jsmpeg.destroy(); } catch (e) { /* allerede revet */ }
      this.jsmpeg = null; this.source = null;
    }
    this.connected = false;
  };

  Player.prototype._scheduleReconnect = function () {
    var self = this;
    if (this.closed) return;
    clearTimeout(this.reconnectTimer);
    this.totals.reconnects += 1;
    this.reconnectTimer = setTimeout(function () { self._connect(); }, 2000);
  };

  Player.prototype._onText = function (msg) {
    if (msg.t === 'pong') { this._onPong(msg); return; }
    if (msg.t === 'clock') {
      if (msg.run !== this.boundRun) return;
      msg.rx = now();
      this.clocks.push(msg);
      if (this.clocks.length > 20) this.clocks.shift();
      return;
    }
    if (msg.t === 'audio') {
      // Hvor i filmen lyden vår begynner. I enkel modus høres også dekoderens forsinkelse (529 prøver);
      // i MediaSource-modus fjerner nettleseren den selv.
      if (msg.aid === this.audioAid) this.audioStartS = msg.startS - (this.audioMode === 'enkel' ? (msg.decoderDelayS || 0) : 0);
      return;
    }
    if (msg.t === 'hello' || msg.t === 'run' || msg.t === 'state') {
      var prevRun = this.status ? this.status.run : null;
      this.status = msg;
      if (msg.t === 'hello' && this.boundRun === null) this.boundRun = msg.run;
      if (msg.run !== this.boundRun) {
        // Ny ffmpeg-kjøring (ny kilde eller omstart): bygg dekoderen på nytt og koble lyden på nytt.
        this.totals.runs += 1;
        this._stopAudio();
        this._connect(msg.run);
        return;
      }
      if (prevRun !== msg.run) this.totals.runs += 1;
      this._syncAudioToState();
      this._publish();
    }
  };

  // ── Klokke mot serveren (for å måle forsinkelse) ──
  Player.prototype._ping = function () {
    if (this.source && this.connected) this.source.send({ t: 'ping', c: now() });
  };
  Player.prototype._onPong = function (msg) {
    var t = now();
    var rtt = t - msg.c;
    this.pings.push({ rtt: rtt, offset: msg.s - (msg.c + rtt / 2) });
    if (this.pings.length > 10) this.pings.shift();
    var best = this.pings.reduce(function (a, b) { return b.rtt < a.rtt ? b : a; });
    this.clockOffset = best.offset;
    this.rttMs = best.rtt;
  };

  // ── Hvert dekodet bilde ──
  Player.prototype._onDecode = function (elapsedMs) {
    var t = now();
    var pts = this.ptsQueue.length ? this.ptsQueue.shift() : null;
    this.lastPts = pts;
    this.win.frames += 1; this.win.decodeMs += elapsedMs * 1000; this.totals.frames += 1; this.runFrames += 1;
    var clock = this.clocks.length ? this.clocks[this.clocks.length - 1] : null;
    if (pts === null || !clock) return;
    var entry = { t: t, rel: pts - clock.p0, av: null };
    this.decodeLog.push(entry);
    if (this.decodeLog.length > 300) this.decodeLog.shift();
    if (this.clockOffset !== null) {
      // Når forlot dette bildet serveren? (serveren oppgir PTS + tidspunkt to ganger i sekundet)
      var sentAt = clock.at + (pts - clock.pts) * 1000;
      this.win.latency.push(t + this.clockOffset - sentAt);
    }
    if (this.audioState === 'spiller' && this.audioStartS !== null && !this.audio.paused) {
      // Fortegn (samme som SyncMeter): positivt = lyden kommer ETTER bildet.
      //  - Bilde: PTS for bildet som nettopp ble dekodet og tegnet på canvas.
      //  - Lyd:   serverens rammeteller ved tilkobling + audio.currentTime.
      //  - Et bilde som tegnes i denne requestAnimationFrame-runden vises først ved NESTE
      //    skjermoppdatering. Lyden har da gått én oppdatering (rafMs) videre, så den trekkes fra.
      // Dette er restavviket ETTER at _pump() har valgt visningstidspunkt (normalt ± en halv oppdatering).
      var videoMediaS = pts - clock.p0;
      var audioMediaS = this.audioStartS + this.audio.currentTime;
      entry.av = (videoMediaS - audioMediaS) * 1000 - this.rafMs;
      this.win.av.push(entry.av);
      if (this.clockOffset !== null) {
        var audioLiveMs = clock.af * clock.frameMs + (t + this.clockOffset - clock.n);
        this.win.audioLat.push(audioLiveMs - audioMediaS * 1000);
      }
    }
  };

  Player.prototype._onRaf = function (t) {
    this.rafId = requestAnimationFrame(this._raf);
    this.win.rafs += 1;
    var tn = now();
    if (this.lastRafT) {
      this.rafIntervals.push(tn - this.lastRafT);
      if (this.rafIntervals.length > 60) this.rafIntervals.shift();
      this.rafMs = median(this.rafIntervals);
    }
    this.lastRafT = tn;
    if (this.audioHold) this._releaseAudioHold();
    for (var i = 0; i < this.flashListeners.length; i++) this.flashListeners[i](t);
  };

  // ── Én gang i sekundet: oppsummer målinger og juster synk ──
  Player.prototype._everySecond = function () {
    var w = this.win; this.win = this._emptyWindow();
    var dt = (now() - w.start) / 1000;
    if (dt <= 0) return;
    var m = this.metrics;
    m.fpsDecode = w.frames / dt;
    m.fpsRender = w.rafs / dt;
    m.kbps = w.bytes * 8 / dt / 1000;
    m.decodeMsPerFrame = w.frames ? w.decodeMs / w.frames : null;
    m.videoLatencyMs = median(w.latency);
    m.audioLatencyMs = median(w.audioLat);
    m.avOffsetMs = median(w.av);
    m.rttMs = this.rttMs;
    // Grovjustering av køen: bildene skal nå dekoderen ca. LEAD_TARGET_MS før lyden når dem. Selve
    // visningstidspunktet bestemmes av _pump(), så denne justeringen gir ingen synlige rykk.
    m.leadMs = median(w.lead);
    if (this.autoSync && m.leadMs !== null && w.lead.length >= 5 && now() > this.syncHoldUntil) {
      var err = m.leadMs - LEAD_TARGET_MS;
      if (Math.abs(err) > 40) {
        var next = Math.max(0, Math.min(15000, this.delayMs + err));
        if (Math.abs(next - this.delayMs) > 1) {
          this.delayMs = next;
          this.syncHoldUntil = now() + 1500 + Math.abs(err); // vent til endringen har slått gjennom
        }
      }
    }
    this._maintainMse();
    this._publish();
  };

  /**
   * Første bilde i en ny avspilling holdes tilbake til lyden har startet, slik at lyd og bilde begynner
   * samtidig. Når lydklokken er klar regnes riktig kølengde ut direkte fra serverens siste klokkemelding
   * (hvilken PTS som ankom når), i stedet for å prøve seg frem.
   */
  Player.prototype._releaseAudioHold = function () {
    var master = this._audioClockS();
    if (master !== null) {
      var c = this.clocks.length ? this.clocks[this.clocks.length - 1] : null;
      if (c) this.delayMs = Math.max(0, Math.min(15000, (c.pts - c.p0 - master) * 1000 + (now() - c.rx) - LEAD_TARGET_MS));
      this.audioHold = false; this.syncHoldUntil = now() + 1500;
    } else if (now() > this.audioHoldDeadline || (this.audioState !== 'kobler' && this.audioState !== 'spiller')) {
      this.audioHold = false; // lyden kom ikke i gang: vis bildet likevel
    }
  };

  Player.prototype._publish = function () {
    var m = this.metrics, s = this.status;
    m.connected = this.connected;
    m.state = !this.connected ? 'kobler til' : s ? s.state : 'ukjent';
    m.run = s ? s.run : null;
    m.source = s && s.source ? s.source : null;
    m.error = s ? s.error : null;
    m.hasAudio = s ? s.hasAudio : false;
    m.audioState = this.audioState;
    m.audioMode = this.audioMode;
    m.videoDelayMs = this.delayMs;
    m.renderer = this.renderer; m.decoder = this.decoder;
    m.width = this.canvas ? this.canvas.width : 0; m.height = this.canvas ? this.canvas.height : 0;
    m.totals = this.totals;
    m.queuedBytes = this.source ? this.source.queuedBytes : 0;
    if (this.opts.onUpdate) this.opts.onUpdate(m);
  };

  // ── Lyd ──
  Player.prototype._audioEvents = function () {
    var self = this, a = this.audio;
    a.preload = 'none';
    a.addEventListener('playing', function () { if (self.audioAid) { self.audioState = 'spiller'; self._publish(); } });
    a.addEventListener('error', function () { if (self.audioAid) self._audioFailed(); });
    a.addEventListener('ended', function () { if (self.audioAid) self._audioFailed(); });
  };
  Player.prototype._audioFailed = function () {
    var self = this;
    this.audioState = 'feil'; this.audioStartS = null;
    clearTimeout(this.audioRetryTimer);
    this.audioRetryTimer = setTimeout(function () { self.audioAid = null; self._syncAudioToState(); }, 2000);
    this._publish();
  };
  Player.prototype._syncAudioToState = function () {
    var s = this.status;
    var shouldPlay = this.audioWanted && s && (s.state === 'playing') && s.hasAudio && s.run === this.boundRun;
    if (!shouldPlay) {
      if (this.audioAid) this._stopAudio();
      this.audioState = s && s.state === 'playing' && !s.hasAudio ? 'ingen-lyd' : (this.audioWanted ? 'av' : 'dempet');
      if (this.audioState !== 'av') this.delayMs = 0; // uten lyd er det ingenting å synkronisere mot
      return;
    }
    if (this.audioAid) return; // spiller eller kobler allerede
    this._startAudio();
  };
  Player.prototype._startAudio = function () {
    var self = this, a = this.audio;
    clearTimeout(this.audioRetryTimer);
    this.audioAid = randomId();
    this.audioStartS = null;
    this.audioState = 'kobler';
    if (this.autoSync && this.runFrames === 0) { this.audioHold = true; this.audioHoldDeadline = now() + 10000; }
    var url = '/audio.mp3?cid=' + this.cid + '&aid=' + this.audioAid + '&run=' + this.boundRun;
    if (this.audioMode === 'mse') this._startMse(url, this.audioAid);
    else a.src = url;
    var p = a.play();
    if (p && p.catch) {
      p.catch(function (e) {
        if (e && e.name === 'NotAllowedError') { self.audioState = 'blokkert'; self.audioAid = null; self._publish(); }
      });
    }
  };
  Player.prototype._stopAudio = function () {
    clearTimeout(this.audioRetryTimer);
    this.audioAid = null; this.audioStartS = null;
    this._stopMse();
    try { this.audio.pause(); } catch (e) { /* ikke startet */ }
    this.audio.removeAttribute('src');
    try { this.audio.load(); } catch (e) { /* tomt element */ }
    this.audioState = 'av';
  };
  // ── Lavforsinkelses-lyd: hent MP3-strømmen med fetch og mat den inn i <audio> via MediaSource ──
  Player.prototype._startMse = function (url, aid) {
    var self = this, a = this.audio;
    var st = { aid: aid, ms: new MediaSource(), sb: null, queue: [], objectUrl: null, abort: null, reader: null, dead: false };
    this.mse = st;
    var fallback = function (why) {
      // MediaSource virket ikke her: bytt til enkel modus for resten av økten og prøv igjen.
      if (st.dead || self.mse !== st) return;
      self.audioMode = 'enkel'; self.audioFallbackReason = String(why);
      self._stopMse(); self.audioAid = null; self._syncAudioToState(); self._publish();
    };
    var pumpAppend = function () {
      if (st.dead || !st.sb || st.sb.updating || !st.queue.length) return;
      var total = 0, i;
      for (i = 0; i < st.queue.length; i++) total += st.queue[i].byteLength;
      var merged = new Uint8Array(total), off = 0;
      for (i = 0; i < st.queue.length; i++) { merged.set(st.queue[i], off); off += st.queue[i].byteLength; }
      st.queue = [];
      try { st.sb.appendBuffer(merged); } catch (e) { fallback(e && e.name || e); }
    };
    st.pumpAppend = pumpAppend;
    st.ms.addEventListener('sourceopen', function () {
      if (st.dead || st.sb) return;
      try {
        st.sb = st.ms.addSourceBuffer('audio/mpeg');
        st.sb.mode = 'sequence';
        st.sb.addEventListener('updateend', pumpAppend);
        st.sb.addEventListener('error', function () { fallback('SourceBuffer-feil'); });
      } catch (e) { return fallback(e && e.name || e); }
      if (global.AbortController) st.abort = new AbortController();
      var failed = function () { if (!st.dead && self.audioAid === aid) self._audioFailed(); };
      fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: st.abort ? st.abort.signal : undefined }).then(function (r) {
        if (!r.ok || !r.body) throw new Error('HTTP ' + r.status);
        st.reader = r.body.getReader();
        var read = function () {
          // Neste lesing startes UTEN å returnere løftet. Med «return read()» her ble hvert løfte hengende på det
          // neste, og kjeden vokste så lenge lyden spilte (målt: ca. 0,8 kB/s i nettleserens minne).
          st.reader.read().then(function (res) {
            if (st.dead) return;
            if (res.done) { if (self.audioAid === aid) self._audioFailed(); return; }
            st.queue.push(res.value); pumpAppend();
            read();
          }).catch(failed);
        };
        read();
      }).catch(failed);
    });
    st.objectUrl = URL.createObjectURL(st.ms);
    a.src = st.objectUrl;
  };
  Player.prototype._stopMse = function () {
    var st = this.mse;
    if (!st) return;
    this.mse = null; st.dead = true;
    try { if (st.abort) st.abort.abort(); else if (st.reader) st.reader.cancel(); } catch (e) { /* allerede avbrutt */ }
    try { if (st.objectUrl) URL.revokeObjectURL(st.objectUrl); } catch (e) { /* frigitt */ }
  };
  /** Hold lyden nær sanntid og rydd bort gammel lyd fra bufferet (kalles én gang i sekundet). */
  Player.prototype._maintainMse = function () {
    var st = this.mse, a = this.audio;
    if (!st || !st.sb || this.audioState !== 'spiller') return;
    try {
      var b = a.buffered;
      if (!b.length) return;
      var end = b.end(b.length - 1), start = b.start(0);
      if (end - a.currentTime > 1.5) { a.currentTime = end - 0.3; this.syncHoldUntil = now() + 1500; } // hentet seg inn etter hakk
      if (a.paused && this.audioWanted) { var p = a.play(); if (p && p.catch) p.catch(function () {}); }
      if (!st.sb.updating && a.currentTime - start > 30) st.sb.remove(start, a.currentTime - 10);
    } catch (e) { /* bufferet er i ferd med å lukkes */ }
  };

  /** Kall fra et brukertrykk: slår lyden på (nettlesere krever en brukerhandling). */
  Player.prototype.setAudioEnabled = function (on) {
    this.audioWanted = !!on;
    if (!on) { this._stopAudio(); this.delayMs = 0; this.audioState = 'dempet'; }
    else if (this.audioState === 'blokkert' || !this.audioAid) { this.audioAid = null; this._syncAudioToState(); }
    this._publish();
  };

  Player.prototype.destroy = function () {
    this.closed = true;
    cancelAnimationFrame(this.rafId);
    clearInterval(this.tick); clearInterval(this.pingTimer);
    this._stopAudio();
    this._teardownVideo();
  };

  // ── Måling av faktisk synk: hvit blink-rute på canvas mot pip i lyden (kilden «test-synk») ──
  /**
   * Leser piksler fra selve canvas-elementet og lydprøver fra <audio> (via Web Audio), finner
   * starttidspunktet for hvert blink og hvert pip, og regner ut avviket mellom dem.
   * Krever at spilleren er laget med preserveDrawingBuffer: true.
   */
  function SyncMeter(player) {
    this.player = player;
    this.flashes = [];   // {t, long}
    this.beeps = [];     // {t, long}
    this.lumaOn = false; this.flashStart = 0;
    this.probe = document.createElement('canvas');
    this.probe.width = 8; this.probe.height = 8;
    this.pctx = this.probe.getContext('2d', { willReadFrequently: true });
    this.ctx = null; this.analyser = null; this.buf = null;
    this.audioSeenUntil = 0; this.beepOn = false; this.beepStart = 0; this.quietSince = 0;
    this.error = null;
    this.audioPosLog = [];   // {t, pos}: lydposisjon (i filmen) ved hver skjermoppdatering
    var self = this;
    this.listener = function (t) { self._sample(t); };
    player.flashListeners.push(this.listener);
  }
  /** Må kalles fra et brukertrykk (AudioContext krever det). */
  SyncMeter.prototype.attachAudio = function () {
    try {
      var AC = global.AudioContext || global.webkitAudioContext;
      this.ctx = new AC();
      var node = this.ctx.createMediaElementSource(this.player.audio);
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 8192; this.analyser.smoothingTimeConstant = 0;
      this.buf = new Float32Array(this.analyser.fftSize);
      node.connect(this.analyser); this.analyser.connect(this.ctx.destination);
      if (this.ctx.state !== 'running') this.ctx.resume();
    } catch (e) { this.error = String(e && e.message || e); }
  };
  SyncMeter.prototype._sample = function (rafT) {
    var canvas = this.player.canvas;
    // Bilde: gjennomsnittlig lysstyrke i blink-ruten (øverst til venstre i testklippet)
    if (canvas && canvas.width) {
      try {
        this.pctx.drawImage(canvas, canvas.width * 0.05, canvas.height * 0.1, canvas.width * 0.25, canvas.height * 0.4, 0, 0, 8, 8);
        var d = this.pctx.getImageData(0, 0, 8, 8).data, sum = 0;
        for (var i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
        var luma = sum / (64 * 3);
        var t = now();
        if (!this.lumaOn && luma > 170) {
          this.lumaOn = true; this.flashStart = t;
          // Råverdier i blink-øyeblikket: hvilket bilde ligger på canvas, og når kom det?
          var pl = this.player, dl = pl.decodeLog, last = dl.length ? dl[dl.length - 1] : null;
          this.flashRaw = { rafT: t, wsRxT: pl.lastWsRxT, decodeT: last ? last.t : null, ptsRel: last ? last.rel : null, frameAv: last ? last.av : null, delayMs: pl.delayMs };
        }
        else if (this.lumaOn && luma < 80) {
          this.lumaOn = false;
          this.flashes.push({ t: this.flashStart, long: t - this.flashStart > 200, raw: this.flashRaw });
        }
      } catch (e) { this.error = String(e && e.message || e); }
    }
    var au = this.player.audio;
    if (this.player.audioStartS !== null && !au.paused) {
      this.audioPosLog.push({ t: now(), pos: this.player.audioStartS + au.currentTime });
      if (this.audioPosLog.length > 600) this.audioPosLog.shift();
    }
    // Lyd: finn starten på hvert pip i lydprøvene
    if (this.analyser && this.ctx.state === 'running') {
      var sr = this.ctx.sampleRate, N = this.buf.length, block = 64;
      this.analyser.getFloatTimeDomainData(this.buf);
      var tNow = now();
      var ctxNow = this.ctx.currentTime;
      for (var b = 0; b + block <= N; b += block) {
        var sampleCtxTime = ctxNow - (N - b) / sr;
        if (sampleCtxTime <= this.audioSeenUntil) continue;
        this.audioSeenUntil = sampleCtxTime;
        var e2 = 0;
        for (var k = b; k < b + block; k++) e2 += this.buf[k] * this.buf[k];
        var rms = Math.sqrt(e2 / block);
        var tPerf = tNow - (N - b) / sr * 1000;
        if (!this.beepOn && rms > 0.05) { this.beepOn = true; this.beepStart = tPerf; }
        else if (this.beepOn && rms < 0.01) {
          if (!this.quietSince) this.quietSince = tPerf;
          else if (tPerf - this.quietSince > 20) {
            this.beepOn = false;
            this.beeps.push({ t: this.beepStart, long: this.quietSince - this.beepStart > 200, raw: this._beepRaw(this.beepStart) });
            this.quietSince = 0;
          }
        } else if (this.beepOn) { this.quietSince = 0; }
      }
    }
  };
  /** Råverdier for et pip: lydposisjonen i filmen da pipet startet, og hvor mye lyd som lå i buffer. */
  SyncMeter.prototype._beepRaw = function (beepT) {
    var log = this.audioPosLog, prev = null, au = this.player.audio, lead = null;
    for (var i = 0; i < log.length; i++) { if (log[i].t <= beepT) prev = log[i]; else break; }
    try { if (au.buffered.length) lead = (au.buffered.end(au.buffered.length - 1) - au.currentTime) * 1000; } catch (e) { /* ikke tilgjengelig */ }
    return { audioPosS: prev ? prev.pos + (beepT - prev.t) / 1000 : null, bufferLeadMs: lead };
  };
  /** Rader til debug-tabellen: ett blink/pip-par per rad, med råverdier. */
  SyncMeter.prototype.rawPairs = function (sinceT) {
    var res = this.result(sinceT), c = res.coarseMs || 0, B = this.beeps, rows = [];
    var wrap = function (s) { if (s === null || s === undefined) return null; var f = ((s % 1) + 1) % 1; return (f > 0.5 ? f - 1 : f) * 1000; };
    this.flashes.forEach(function (f) {
      if ((sinceT && f.t < sinceT) || !f.raw) return;
      var best = null;
      B.forEach(function (b) { var d = b.t - f.t; if (Math.abs(d - c) < 450 && (best === null || Math.abs(d - c) < Math.abs(best.t - f.t - c))) best = b; });
      if (!best || !best.raw) return;
      rows.push({
        flashT: f.t, beepT: best.t, wsRxT: f.raw.wsRxT, decodeT: f.raw.decodeT, rafT: f.raw.rafT,
        wsRxToRafMs: f.raw.rafT - f.raw.wsRxT, decodeToRafMs: f.raw.decodeT === null ? null : f.raw.rafT - f.raw.decodeT,
        videoPtsMod1sMs: wrap(f.raw.ptsRel),            // 0 = bildet på canvas har PTS lik blinkets tidspunkt
        audioPosMod1sMs: wrap(best.raw.audioPosS),      // 0 = lydposisjonen er nøyaktig pipets tidspunkt
        mp3BufferMs: best.raw.bufferLeadMs, syncDelayMs: f.raw.delayMs, measuredMs: best.t - f.t,
        frameEstimateMs: f.raw.frameAv                  // klientens anslag for akkurat dette bildet
      });
    });
    return rows;
  };
  SyncMeter.prototype.reset = function () { this.flashes = []; this.beeps = []; };
  /** Avvik lyd − bilde i ms (positivt = lyden kommer etter bildet). */
  SyncMeter.prototype.result = function (sinceT) {
    var F = this.flashes.filter(function (f) { return !sinceT || f.t >= sinceT; });
    var B = this.beeps.filter(function (b) { return !sinceT || b.t >= sinceT; });
    var out = { flashes: F.length, beeps: B.length, pairs: 0, offsetMs: null, p10: null, p90: null, coarseMs: null, method: null, error: this.error };
    if (!F.length || !B.length) return out;
    // Grovjustering: de lange hendelsene (hvert 8. sekund) er entydige innenfor ±4 s
    var coarse = [];
    F.forEach(function (f) {
      if (!f.long) return;
      var best = null;
      B.forEach(function (b) { if (b.long && (best === null || Math.abs(b.t - f.t) < Math.abs(best - f.t))) best = b.t; });
      if (best !== null && Math.abs(best - f.t) < 4000) coarse.push(best - f.t);
    });
    var c = median(coarse);
    out.method = c === null ? 'kun korte hendelser (antar |avvik| < 0,5 s)' : 'lange hendelser + finjustering';
    if (c === null) c = 0;
    out.coarseMs = c;
    var diffs = [];
    F.forEach(function (f) {
      var best = null;
      B.forEach(function (b) { var d = b.t - f.t; if (Math.abs(d - c) < 450 && (best === null || Math.abs(d - c) < Math.abs(best - c))) best = d; });
      if (best !== null) diffs.push(best);
    });
    out.pairs = diffs.length;
    out.offsetMs = median(diffs); out.p10 = quantile(diffs, 0.1); out.p90 = quantile(diffs, 0.9);
    return out;
  };
  SyncMeter.prototype.destroy = function () {
    var i = this.player.flashListeners.indexOf(this.listener);
    if (i >= 0) this.player.flashListeners.splice(i, 1);
    if (this.ctx) { try { this.ctx.close(); } catch (e) { /* lukket */ } }
  };

  // ── Lite API-lag ──
  function api(method, path, body) {
    return fetch(path, {
      method: method, credentials: 'same-origin', cache: 'no-store',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      return r.json().then(function (j) { return { ok: r.ok, status: r.status, data: j }; });
    });
  }

  global.TeslaStream = { Player: Player, SyncMeter: SyncMeter, api: api, median: median, quantile: quantile };
})(window);
