#!/usr/bin/env node
'use strict';
// Hjelpeserver for steg 4-testen. Kjøres i to utgaver (se tests/compose.steg4.yml):
//   kilde-offentlig : later som en åpen kilde på internett (ligger på et testnett med offentlig adresseområde)
//   kilde-intern    : «kanarifugl» på det interne Docker-nettet. Skal ALDRI få besøk av ffmpeg via en bruker-URL.
// Begge logger hvert treff, og GET /treff viser loggen.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PORT = Number(process.env.PORT || 8000);
const DIR = '/tmp/kilde';
const hits = [];

function makeMedia() {
  fs.mkdirSync(path.join(DIR, 'hls'), { recursive: true });
  const common = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000',
    '-t', '60', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '50', '-c:a', 'aac', '-b:a', '96k'];
  execFileSync('ffmpeg', [...common, '-movflags', '+faststart', path.join(DIR, 'klipp.mp4')]);
  execFileSync('ffmpeg', [...common, '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_filename', path.join(DIR, 'hls', 'del%03d.ts'), path.join(DIR, 'hls', 'strom.m3u8')]);
}

const TYPES = { '.mp4': 'video/mp4', '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t' };
function sendFile(req, res, file) {
  let st;
  try { st = fs.statSync(file); } catch { res.writeHead(404); return res.end('finnes ikke'); }
  const headers = { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Accept-Ranges': 'bytes' };
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  let start = 0; let end = st.size - 1; let code = 200;
  if (m) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); } code = 206; headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`; }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(code, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file, { start, end }).pipe(res);
}

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/treff') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ rolle: process.env.ROLLE, antall: hits.length, treff: hits })); }
  if (u.pathname === '/nullstill') { hits.length = 0; res.writeHead(200); return res.end('ok'); }
  hits.push({ fra: req.socket.remoteAddress, metode: req.method, sti: req.url.slice(0, 200), agent: String(req.headers['user-agent'] || '').slice(0, 40) });
  // Omdirigering til en vilkårlig adresse – slik en ondsinnet «åpen kilde» kan prøve å sende ffmpeg innover.
  if (u.pathname === '/omdiriger') { res.writeHead(302, { Location: u.searchParams.get('til') || '/' }); return res.end(); }
  // HLS-spilleliste der selve segmentet ligger på en intern adresse.
  if (u.pathname === '/ond.m3u8') {
    res.writeHead(200, { 'Content-Type': TYPES['.m3u8'] });
    return res.end(`#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\n${u.searchParams.get('segment')}\n#EXT-X-ENDLIST\n`);
  }
  if (u.pathname === '/ping') { res.writeHead(200); return res.end('pong'); }
  if (/^\/(klipp\.mp4|hemmelig\.mp4)$/.test(u.pathname)) return sendFile(req, res, path.join(DIR, 'klipp.mp4'));
  if (/^\/hls\/[a-z0-9]+\.(m3u8|ts)$/.test(u.pathname)) return sendFile(req, res, path.join(DIR, u.pathname));
  res.writeHead(404); res.end('finnes ikke');
}).listen(PORT, () => { makeMedia(); console.log(`[hjelper:${process.env.ROLLE}] klar på :${PORT}`); fs.writeFileSync('/tmp/klar', '1'); });
