'use strict';
// Én ffmpeg-prosess om gangen. Den leser kilden i sanntid (-re) og gir to adskilte utganger:
//   stdout (fd 1): MPEG1-video i MPEG-TS  -> kringkastes som binære WebSocket-meldinger
//   fd 3         : MP3 (CBR, 48 kHz)      -> eget HTTP-endepunkt
// Fordi begge kommer fra samme prosess deler de tidslinje, og klienten kan synkronisere dem.
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const { checkUrl, CONFIG_SCHEMES } = require('./urlguard');

const TS_PACKET = 188;
const MP3_FRAME_SECONDS = 1152 / 48000; // 24 ms per MP3-ramme ved 48 kHz
// MP3 har innebygd forsinkelse: koderen (LAME) legger 576 lydprøver stillhet først i strømmen, og
// dekoderen ytterligere 529. Målt i Chromium: vanlig <audio src> spiller begge (1105 prøver = 23,0 ms),
// mens MediaSource fjerner dekoderens 529 (igjen 576 prøver = 12,0 ms). Klienten velger etter lydmodus.
const MP3_ENCODER_DELAY_SECONDS = 576 / 48000;
const MP3_DECODER_DELAY_SECONDS = 529 / 48000;
const KILL_GRACE_MS = 3000;
const MAX_RESTARTS = 3;
const RESTART_WINDOW_MS = 60000;

// Protokoller ffmpeg får bruke for en URL-kilde. «file» er aldri med: en spilleliste på nett kan
// ikke peke ffmpeg mot lokale filer. Kilder som går gjennom URL-vakten får kun http/https.
const PROTOCOLS_GUARDED = 'http,https,tcp,tls,crypto,httpproxy';
const PROTOCOLS_URL = 'http,https,tcp,tls,crypto,rtsp,rtp,udp,rtmp';
const protocolsFor = (source) => (source.guarded ? PROTOCOLS_GUARDED : PROTOCOLS_URL);

/**
 * Miljøet ffmpeg/ffprobe får. Bare det nødvendigste (ingen ACCESS_TOKEN e.l.), og for kilder som
 * skal gjennom URL-vakten settes http_proxy slik at ALL http/https-trafikk går via den.
 */
function childEnv(source, cfg) {
  const env = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', TZ: process.env.TZ || 'UTC', HOME: '/tmp', LANG: 'C.UTF-8' };
  if (source.kind === 'url' && source.guarded) {
    if (!cfg.egressProxyUrl) throw new Error('URL-vakten kjører ikke – nettkilder er sperret');
    env.http_proxy = cfg.egressProxyUrl; // ffmpeg bruker denne både for http og (som CONNECT-tunnel) for https
  }
  return env;
}

function probe(source, cfg) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height:format=duration', '-of', 'json'];
    if (source.kind === 'url') args.push('-protocol_whitelist', protocolsFor(source), '-rw_timeout', '15000000');
    args.push(source.input);
    execFile('ffprobe', args, { timeout: 25000, env: childEnv(source, cfg) }, (err, stdout, stderr) => {
      if (err) return reject(new Error('ffprobe: ' + ((stderr || err.message).trim().split('\n').pop() || 'ukjent feil')));
      try {
        const j = JSON.parse(stdout);
        const v = (j.streams || []).find((s) => s.codec_type === 'video');
        const a = (j.streams || []).find((s) => s.codec_type === 'audio');
        resolve({
          hasVideo: !!v, hasAudio: !!a,
          width: v ? v.width : 0, height: v ? v.height : 0,
          vcodec: v ? v.codec_name : null, acodec: a ? a.codec_name : null,
          duration: j.format && j.format.duration ? Number(j.format.duration) : null,
        });
      } catch (e) { reject(new Error('ffprobe ga uleselig svar')); }
    });
  });
}

class Streamer extends EventEmitter {
  constructor(cfg, log) {
    super();
    this.cfg = cfg;
    this.log = log;
    this.run = 0;              // øker for hver ny ffmpeg-start; klienter binder seg til et run
    this.state = 'idle';       // idle | starting | playing | ended | error
    this.source = null;
    this.info = null;          // ffprobe-resultat
    this.error = null;
    this.proc = null;
    this.exitPromise = null;
    this.wantStop = false;
    this.restartTimes = [];
    this.restartTimer = null;
    this.opChain = Promise.resolve(); // serialiserer start/stopp så to ffmpeg aldri overlapper
    this.totals = { spawned: 0, exitedClean: 0, killed: 0, crashed: 0 };
    this.audioFrameBytes = Math.round((144 * cfg.audioBitrate) / 48000);
    this._resetRunStats();
  }

  _resetRunStats() {
    this.stats = {
      startedAt: 0, firstVideoAt: 0, firstAudioAt: 0,
      videoBytes: 0, videoChunks: 0, videoFrames: 0, tsDesync: 0,
      audioBytes: 0, audioFrames: 0,
      firstPts: null, lastPts: null, lastPtsAt: 0,
    };
    this.videoCarry = Buffer.alloc(0);
    this.audioCarry = Buffer.alloc(0);
    this.audioSynced = false;
    this.stderrTail = [];
  }

  snapshot() {
    const s = this.stats;
    return {
      run: this.run, state: this.state, error: this.error,
      source: this.source ? { id: this.source.id, title: this.source.title, kind: this.source.kind, loop: !!this.loop } : null,
      hasAudio: !!(this.info && this.info.hasAudio),
      input: this.info ? { width: this.info.width, height: this.info.height, vcodec: this.info.vcodec, acodec: this.info.acodec, duration: this.info.duration } : null,
      output: { fps: this.cfg.videoFps, maxWidth: this.cfg.videoWidth, videoBitrate: this.cfg.videoBitrate, audioBitrate: this.cfg.audioBitrate, audioFrameMs: MP3_FRAME_SECONDS * 1000 },
      ffmpeg: { pid: this.proc ? this.proc.pid : null, ...this.totals },
      stats: {
        uptimeS: s.startedAt ? Math.round((Date.now() - s.startedAt) / 100) / 10 : 0,
        videoBytes: s.videoBytes, videoChunks: s.videoChunks, videoFrames: s.videoFrames, tsDesync: s.tsDesync,
        audioBytes: s.audioBytes, audioFrames: s.audioFrames,
        mediaTimeS: s.firstPts !== null ? Math.round((s.lastPts - s.firstPts) * 1000) / 1000 : null,
      },
    };
  }

  /** Start en kilde. Stopper alltid eventuell gammel ffmpeg helt først. */
  start(source, { loop } = {}) {
    return this._enqueue(async () => {
      await this._stopInternal('bytte av kilde');
      this.restartTimes = [];
      this.source = source;
      this.loop = loop === undefined ? !!source.loop : !!loop;
      await this._spawn();
      return this.snapshot();
    });
  }

  stop(reason = 'stopp fra klient') {
    return this._enqueue(async () => {
      await this._stopInternal(reason);
      this.source = null; this.info = null; this.error = null;
      this._setState('idle');
      return this.snapshot();
    });
  }

  _enqueue(fn) {
    const p = this.opChain.then(fn, fn);
    this.opChain = p.catch(() => {});
    return p;
  }

  _setState(state) {
    if (this.state !== state) { this.state = state; this.emit('state', this.snapshot()); }
  }

  async _stopInternal(reason) {
    clearTimeout(this.restartTimer); this.restartTimer = null;
    const proc = this.proc;
    if (!proc) return;
    this.wantStop = true;
    this.log(`[ffmpeg] stopper pid ${proc.pid} (${reason}) – sender SIGTERM`);
    const killTimer = setTimeout(() => {
      this.log(`[ffmpeg] pid ${proc.pid} svarte ikke på SIGTERM innen ${KILL_GRACE_MS} ms – sender SIGKILL`);
      try { proc.kill('SIGKILL'); } catch { /* allerede borte */ }
    }, KILL_GRACE_MS);
    try { proc.kill('SIGTERM'); } catch { /* allerede borte */ }
    await this.exitPromise;
    clearTimeout(killTimer);
  }

  _buildArgs() {
    const { cfg, source, info } = this;
    const isUrl = source.kind === 'url';
    const args = ['-hide_banner', '-loglevel', 'warning', '-nostdin', '-nostats'];
    if (isUrl) {
      args.push('-protocol_whitelist', protocolsFor(source), '-rw_timeout', '15000000');
      if (/^https?:/i.test(source.input)) args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
    } else if (this.loop) {
      args.push('-stream_loop', '-1');
    }
    if (!source.live) args.push('-re'); // les i sanntid (direktestrømmer leverer allerede i sanntid)
    args.push('-i', source.input);

    // Utgang 1: MPEG1-video i MPEG-TS -> stdout
    args.push(
      '-map', '0:v:0', '-an', '-sn', '-dn',
      '-c:v', 'mpeg1video', '-b:v', cfg.videoBitrate, '-g', String(cfg.videoFps), '-bf', '0', '-pix_fmt', 'yuv420p',
      // NB: bildefrekvensen settes med fps-FILTERET, ikke med «-r». Målt: «-r 24» på 30 fps-kilde viser
      // hvert bilde 2 bilder (83 ms) senere enn tidsstempelet sier, og gir tilsvarende synkfeil.
      '-vf', `fps=${cfg.videoFps},scale='trunc(min(${cfg.videoWidth},iw)/2)*2':-2:flags=bilinear`,
      // Felles nullpunkt: uten denne flytter ffmpeg video-tidsstemplene ett bilde frem (for å unngå
      // negativ DTS), mens lydutgangen ikke flyttes. Med «disabled» er video-PTS = tid i kilden.
      '-avoid_negative_ts', 'disabled',
      '-f', 'mpegts', '-muxdelay', '0', '-muxpreload', '0', '-flush_packets', '1', 'pipe:1');

    // Utgang 2: MP3 (CBR 48 kHz => faste rammer på 24 ms) -> fd 3
    if (info.hasAudio) {
      args.push(
        '-map', '0:a:0', '-vn', '-sn', '-dn',
        // MP3-strømmen har ingen tidsstempler; klienten regner lydposisjon ut fra antall rammer. Derfor
        // må lydprøvene ligge nøyaktig der tidsstemplene sier: aresample fyller hull (>20 ms) med
        // stillhet og starter lyden på tid 0. Målt uten dette: 21 ms forskyvning per loop av et AAC-klipp.
        '-af', 'aresample=async=1:min_hard_comp=0.02:first_pts=0',
        '-c:a', 'libmp3lame', '-b:a', String(cfg.audioBitrate), '-ar', '48000', '-ac', '2',
        '-write_xing', '0', '-id3v2_version', '0', '-flush_packets', '1', '-f', 'mp3', 'pipe:3');
    }
    return args;
  }

  async _spawn() {
    const source = this.source;
    this.run += 1;
    this.error = null;
    this.info = null;
    this._resetRunStats();
    this.wantStop = false;
    this._setState('starting');
    this.emit('run', this.snapshot());

    const egress = this.cfg.egress;
    const deniedBefore = egress ? egress.stats.denied : 0;
    try {
      // Nettkilder sjekkes på nytt ved HVER start (adressen bak et navn kan ha endret seg siden den ble lagt til).
      if (source.kind === 'url' && !source.allowPrivate) await checkUrl(source.input, { schemes: CONFIG_SCHEMES, allowCredentials: true });
      this.info = await probe(source, this.cfg);
      if (!this.info.hasVideo) throw new Error('Kilden har ingen videostrøm');
    } catch (e) {
      if (egress && egress.stats.denied > deniedBefore && egress.stats.lastDenied) {
        e.message = `kilden prøvde å nå ${egress.stats.lastDenied.target}, som ble avvist: ${egress.stats.lastDenied.reason}`;
      }
      this.error = e.message;
      this.log(`[ffmpeg] kan ikke starte «${source.title}»: ${e.message}`);
      this._setState('error');
      return;
    }

    const args = this._buildArgs();
    const run = this.run;
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: childEnv(source, this.cfg) });
    this.proc = proc;
    this.totals.spawned += 1;
    this.stats.startedAt = Date.now();
    this.log(`[ffmpeg] startet pid ${proc.pid} run=${run} kilde=«${source.title}» (${this.info.vcodec} ${this.info.width}x${this.info.height}` +
      `${this.info.hasAudio ? ', lyd ' + this.info.acodec : ', uten lyd'}${this.loop ? ', loop' : ''})`);

    proc.stdout.on('data', (chunk) => { if (this.run === run) this._onVideo(chunk); });
    proc.stdio[3].on('data', (chunk) => { if (this.run === run) this._onAudio(chunk); });
    proc.stdio[3].on('error', () => {});
    proc.stdout.on('error', () => {});
    let errBuf = '';
    proc.stderr.on('data', (d) => {
      errBuf += d.toString();
      let i;
      while ((i = errBuf.indexOf('\n')) >= 0) {
        const line = errBuf.slice(0, i).trim(); errBuf = errBuf.slice(i + 1);
        if (!line) continue;
        this.stderrTail.push(line); if (this.stderrTail.length > 15) this.stderrTail.shift();
        this.log(`[ffmpeg:${proc.pid}] ${line}`);
      }
    });

    this.exitPromise = new Promise((resolve) => {
      let done = false;
      const finish = (code, signal, spawnErr) => {
        if (done) return; done = true;
        if (this.proc === proc) this.proc = null;
        this._onExit(proc.pid, run, code, signal, spawnErr);
        resolve();
      };
      proc.on('error', (err) => finish(null, null, err));
      proc.on('exit', (code, signal) => finish(code, signal, null));
    });
    this._setState('playing');
  }

  _onExit(pid, run, code, signal, spawnErr) {
    const lived = this.stats.startedAt ? ((Date.now() - this.stats.startedAt) / 1000).toFixed(1) : '0';
    const how = spawnErr ? `kunne ikke startes: ${spawnErr.message}` : signal ? `signal ${signal}` : `kode ${code}`;
    if (this.wantStop) {
      this.totals.killed += 1;
      this.log(`[ffmpeg] pid ${pid} avsluttet rent etter stopp (${how}, levde ${lived} s)`);
      return;
    }
    if (run !== this.run) return;
    this.emit('ended', run);
    if (code === 0 && !spawnErr) {
      this.totals.exitedClean += 1;
      this.log(`[ffmpeg] pid ${pid} ferdig – kilden er slutt (levde ${lived} s)`);
      this._setState('ended');
      return;
    }
    this.totals.crashed += 1;
    const now = Date.now();
    this.restartTimes = this.restartTimes.filter((t) => now - t < RESTART_WINDOW_MS);
    const tail = this.stderrTail.slice(-2).join(' | ') || how;
    if (this.restartTimes.length >= MAX_RESTARTS) {
      // Ingen krasj-løkke: gi opp og meld feilen i stedet for å starte på nytt i det uendelige.
      this.error = `ffmpeg stoppet uventet ${MAX_RESTARTS + 1} ganger på rad: ${tail}`;
      this.log(`[ffmpeg] pid ${pid} krasjet (${how}). Gir opp etter ${MAX_RESTARTS} omstarter: ${tail}`);
      this._setState('error');
      return;
    }
    this.restartTimes.push(now);
    const delay = 1000 * 2 ** (this.restartTimes.length - 1);
    this.log(`[ffmpeg] pid ${pid} krasjet (${how}, levde ${lived} s). Omstart ${this.restartTimes.length}/${MAX_RESTARTS} om ${delay} ms`);
    this._setState('starting');
    this.restartTimer = setTimeout(() => {
      this._enqueue(async () => { if (this.source && !this.proc && this.state === 'starting') await this._spawn(); });
    }, delay);
  }

  // ── Video: hold MPEG-TS-pakkene (188 byte) hele, og les PTS for klokke/synk ──
  _onVideo(chunk) {
    const s = this.stats;
    let buf = this.videoCarry.length ? Buffer.concat([this.videoCarry, chunk]) : chunk;
    if (buf.length && buf[0] !== 0x47) { // mistet synk: finn neste pakkestart
      let i = buf.indexOf(0x47);
      while (i >= 0 && i + TS_PACKET < buf.length && buf[i + TS_PACKET] !== 0x47) i = buf.indexOf(0x47, i + 1);
      s.tsDesync += 1;
      buf = i >= 0 ? buf.subarray(i) : Buffer.alloc(0);
    }
    const usable = buf.length - (buf.length % TS_PACKET);
    this.videoCarry = usable < buf.length ? Buffer.from(buf.subarray(usable)) : Buffer.alloc(0);
    if (!usable) return;
    const out = buf.subarray(0, usable);
    const now = Date.now();
    for (let o = 0; o < usable; o += TS_PACKET) {
      if (!(out[o + 1] & 0x40)) continue;                 // ikke starten på en PES-pakke
      const afc = (out[o + 3] >> 4) & 3;
      let p = o + 4;
      if (afc & 2) p += 1 + out[p];
      if (!(afc & 1) || p + 14 > o + TS_PACKET) continue;
      if (out[p] !== 0 || out[p + 1] !== 0 || out[p + 2] !== 1 || (out[p + 3] & 0xf0) !== 0xe0) continue; // kun video-PES
      s.videoFrames += 1;                                 // ffmpeg legger ett bilde i hver PES-pakke
      if (out[p + 7] & 0x80) {
        const pts = ((out[p + 9] & 0x0e) * 536870912 + out[p + 10] * 4194304 + (out[p + 11] & 0xfe) * 16384 +
          out[p + 12] * 128 + (out[p + 13] & 0xfe) / 2) / 90000;
        if (s.firstPts === null) s.firstPts = pts;
        s.lastPts = pts; s.lastPtsAt = now;
      }
    }
    if (!s.firstVideoAt) {
      s.firstVideoAt = now;
      this.log(`[ffmpeg] første binære videoframe ute etter ${now - s.startedAt} ms (run=${this.run})`);
    }
    s.videoBytes += usable; s.videoChunks += 1;
    this.emit('video', out);
  }

  // ── Lyd: del opp i hele MP3-rammer slik at hver klient starter på en rammegrense ──
  _onAudio(chunk) {
    const s = this.stats;
    const fb = this.audioFrameBytes;
    let buf = this.audioCarry.length ? Buffer.concat([this.audioCarry, chunk]) : chunk;
    if (!this.audioSynced) {
      let i = 0;
      while (i + 1 < buf.length && !(buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0)) i += 1;
      if (i + 1 >= buf.length) { this.audioCarry = Buffer.from(buf); return; }
      buf = buf.subarray(i);
      this.audioSynced = true;
    }
    const usable = buf.length - (buf.length % fb);
    this.audioCarry = usable < buf.length ? Buffer.from(buf.subarray(usable)) : Buffer.alloc(0);
    if (!usable) return;
    const out = buf.subarray(0, usable);
    if (!(out[0] === 0xff && (out[1] & 0xe0) === 0xe0)) { this.audioSynced = false; this.audioCarry = Buffer.alloc(0); return; }
    const firstFrame = s.audioFrames;
    if (!s.firstAudioAt) s.firstAudioAt = Date.now();
    s.audioBytes += usable; s.audioFrames += usable / fb;
    this.emit('audio', out, firstFrame);
  }

  /** Brukes ved nedstenging av tjenesten. */
  async shutdown() {
    await this._enqueue(() => this._stopInternal('tjenesten avsluttes'));
  }

  killNow() {
    if (this.proc) { try { this.proc.kill('SIGKILL'); } catch { /* borte */ } }
  }
}

module.exports = { Streamer, MP3_FRAME_SECONDS, MP3_ENCODER_DELAY_SECONDS, MP3_DECODER_DELAY_SECONDS };
