'use strict';
// Lager innebygde testklipp med ffmpeg (ingen nedlasting, ingen tredjeparts innhold):
//   test-synk    : hvit blink-rute + 1 kHz pip på nøyaktig samme tidspunkt hvert sekund
//                  (hvert 8. sekund er blink/pip langt). Brukes til å MÅLE lyd/bilde-synk.
//   test-bjelker : testbilde med teller + 440 Hz tone, annen oppløsning og bildefrekvens.
//   pip.mp3      : kort tone for lydtesten på /probe.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const CLIP_SECONDS = 24; // delelig med 8 (langt blink) – gir sømløs loop

function ffmpeg(args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { timeout: timeoutMs },
      (err, _stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim().split('\n').slice(-3).join(' | '))) : resolve()));
  });
}

function definitions(dir, withDebug) {
  const list = [
    { id: 'test-synk', title: 'Test: synk (blink + pip)', path: path.join(dir, 'test-synk.mkv') },
    { id: 'test-bjelker', title: 'Test: testbilde + tone', path: path.join(dir, 'test-bjelker.mkv') },
  ];
  // Diagnoseklipp, kun med DEBUG_TEST_MEDIA=true: nøyaktig 1 bilde blink + 1 bilde pip, allerede 24 fps.
  if (withDebug) list.push({ id: 'test-1bilde', title: 'Test: 1 bilde blink + 1 pip (24 fps)', path: path.join(dir, 'test-1bilde.mkv') });
  return list;
}

async function generate(dir, log, withDebug) {
  fs.mkdirSync(dir, { recursive: true });
  const [sync, bars, one] = definitions(dir, true);
  const beep = path.join(dir, 'pip.mp3');
  const flash = "lt(mod(t,1),0.1)+lt(mod(t,8),0.3)"; // 100 ms hvert sekund, 300 ms hvert 8. sekund
  // Lyd som ukomprimert PCM: da er lyd- og videosporet nøyaktig like lange og klippet looper sømløst.
  // (Målt med AAC: koderens 21 ms «priming» forskjøv lyden 21 ms mot bildet for hver loop.)
  const x264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-f', 'matroska'];
  const jobs = [];
  if (!fs.existsSync(sync.path)) {
    jobs.push(ffmpeg([
      '-f', 'lavfi', '-i', `testsrc2=s=640x360:r=30:d=${CLIP_SECONDS}`,
      '-f', 'lavfi', '-i', `aevalsrc=0.6*sin(2*PI*1000*t)*gt(${flash.replace(/,/g, '\\,')}\\,0):s=48000:d=${CLIP_SECONDS}`,
      '-vf', `drawbox=x=0:y=0:w=224:h=224:color=black:t=fill,drawbox=x=0:y=0:w=224:h=224:color=white:t=fill:enable='${flash}'`,
      '-g', '30', ...x264, '-t', String(CLIP_SECONDS), sync.path + '.tmp',
    ]).then(() => fs.renameSync(sync.path + '.tmp', sync.path)));
  }
  if (!fs.existsSync(bars.path)) {
    jobs.push(ffmpeg([
      '-f', 'lavfi', '-i', `testsrc=s=480x270:r=25:d=${CLIP_SECONDS}`,
      '-f', 'lavfi', '-i', `sine=f=440:r=48000:d=${CLIP_SECONDS}`,
      '-af', 'volume=0.25', '-g', '25', ...x264, '-t', String(CLIP_SECONDS), bars.path + '.tmp',
    ]).then(() => fs.renameSync(bars.path + '.tmp', bars.path)));
  }
  if (withDebug && !fs.existsSync(one.path)) {
    // Nøyaktig ETT hvitt bilde (41,7 ms) og ett like langt pip ved hvert hele sekund. Klippet er
    // allerede 24 fps, så serveren gjør ingen bildefrekvens-konvertering på det.
    jobs.push(ffmpeg([
      '-f', 'lavfi', '-i', `testsrc2=s=640x360:r=24:d=${CLIP_SECONDS}`,
      '-f', 'lavfi', '-i', `aevalsrc=0.6*sin(2*PI*1000*t)*lt(mod(t\\,1)\\,1/24):s=48000:d=${CLIP_SECONDS}`,
      '-vf', "drawbox=x=0:y=0:w=224:h=224:color=black:t=fill,drawbox=x=0:y=0:w=224:h=224:color=white:t=fill:enable='eq(mod(n,24),0)'",
      '-g', '24', ...x264, '-t', String(CLIP_SECONDS), one.path + '.tmp',
    ]).then(() => fs.renameSync(one.path + '.tmp', one.path)));
  }
  if (!fs.existsSync(beep)) {
    jobs.push(ffmpeg([
      '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=1.5', '-af', 'volume=0.4',
      '-c:a', 'libmp3lame', '-b:a', '64k', '-f', 'mp3', beep + '.tmp',
    ]).then(() => fs.renameSync(beep + '.tmp', beep)));
  }
  const t0 = Date.now();
  await Promise.all(jobs);
  if (jobs.length) log(`[testmedia] ${jobs.length} testfil(er) laget i ${dir} på ${Date.now() - t0} ms`);
}

module.exports = { definitions, generate, CLIP_SECONDS };
