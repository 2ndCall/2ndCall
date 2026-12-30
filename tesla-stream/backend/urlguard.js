'use strict';
// Trygg håndtering av URL-kilder.
//
// Faren med å la en server hente en URL på vegne av en bruker er at URL-en (eller noe den
// videresender til) peker INN i serverens eget nett: 127.0.0.1, andre containere, eller skyens
// metadatatjeneste på 169.254.169.254. Det holder ikke å sjekke adressen når brukeren skriver den
// inn, fordi ffmpeg selv følger omdirigeringer, henter segmenter fra spillelister og slår opp
// navnet på nytt. Derfor to lag:
//
//   1. checkUrl()            – form, protokoll og navneoppslag. Gir forståelige feilmeldinger.
//   2. createEgressProxy()   – ffmpeg/ffprobe tvinges til å gå gjennom denne lokale proxyen for
//                              http/https. Proxyen slår opp navnet selv, avviser interne adresser
//                              og kobler til NØYAKTIG den adressen den godkjente. Det gjelder hver
//                              eneste forbindelse, også omdirigeringer og segmenter.
const net = require('net');
const http = require('http');
const dns = require('dns');

const USER_SCHEMES = new Set(['http:', 'https:']);                        // det en bruker kan legge til
const CONFIG_SCHEMES = new Set(['http:', 'https:', 'rtsp:', 'rtmp:']);    // det administrator kan sette i sources.json
const MAX_URL_LENGTH = 2048;

// Alt som ikke er vanlige, offentlige internettadresser.
const blocked = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv4'));
[
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
].forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv6'));
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6'); // eneste offentlige IPv6-blokk

/** Henter ut en IPv4-adresse som er pakket inn i IPv6 (::ffff:a.b.c.d og NAT64 64:ff9b::a.b.c.d). */
function embeddedV4(ip) {
  const groups = expandV6(ip);
  if (!groups) return null;
  const head = groups.slice(0, 6);
  const mapped = head.slice(0, 5).every((g) => g === 0) && head[5] === 0xffff;
  const nat64 = head[0] === 0x64 && head[1] === 0xff9b && head.slice(2).every((g) => g === 0);
  if (!mapped && !nat64) return null;
  return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
}

function expandV6(ip) {
  let s = ip.split('%')[0];
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (dotted) s = dotted[1] + ((+dotted[2] << 8) | +dotted[3]).toString(16) + ':' + ((+dotted[4] << 8) | +dotted[5]).toString(16);
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const a = halves[0] ? halves[0].split(':') : [];
  const b = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - a.length - b.length : 0;
  if (fill < 0 || (halves.length === 1 && a.length !== 8)) return null;
  const groups = [...a, ...new Array(fill).fill('0'), ...b].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** true når adressen IKKE er en vanlig offentlig internettadresse. Ukjent format regnes som sperret. */
function isBlockedAddress(ip) {
  const family = net.isIP(ip);
  if (family === 4) return blocked.check(ip, 'ipv4');
  if (family !== 6) return true;
  const v4 = embeddedV4(ip);
  if (v4) return blocked.check(v4, 'ipv4');
  const plain = ip.split('%')[0];
  return !globalV6.check(plain, 'ipv6') || blocked.check(plain, 'ipv6');
}

/** Sjekker form og protokoll uten nettverkstrafikk. Kaster Error med norsk forklaring. */
function parseUrl(input, { schemes = USER_SCHEMES, allowCredentials = false } = {}) {
  if (typeof input !== 'string') throw new Error('URL mangler');
  const text = input.trim();
  if (!text) throw new Error('URL mangler');
  if (text.length > MAX_URL_LENGTH) throw new Error(`URL-en er for lang (maks ${MAX_URL_LENGTH} tegn)`);
  if (/[\u0000-\u0020\u007f]/.test(text)) throw new Error('URL-en inneholder mellomrom eller kontrolltegn');
  let u;
  try { u = new URL(text); } catch { throw new Error('ugyldig URL'); }
  if (!schemes.has(u.protocol)) {
    throw new Error(`protokollen «${u.protocol.replace(':', '')}» er ikke tillatt (kun ${[...schemes].map((s) => s.replace(':', '')).join(', ')})`);
  }
  if (!u.hostname) throw new Error('URL-en mangler vertsnavn');
  if (!allowCredentials && (u.username || u.password)) throw new Error('brukernavn/passord i URL-en er ikke tillatt');
  return u;
}

function hostOf(u) { return u.hostname.replace(/^\[|\]$/g, ''); }

/**
 * Slår opp vertsnavnet og avviser hvis NOEN av adressene er interne (da kan ikke en angriper
 * blande én offentlig og én intern adresse i samme svar). Returnerer adressene, IPv4 først.
 */
async function resolveChecked(hostname, { allowPrivate = false, lookup = dns.promises.lookup } = {}) {
  let list;
  try { list = await lookup(hostname, { all: true, verbatim: true }); } catch (e) { throw new Error(`finner ikke «${hostname}» (${e.code || e.message})`); }
  if (!Array.isArray(list)) list = [list];
  if (!list.length) throw new Error(`finner ikke «${hostname}»`);
  if (!allowPrivate) {
    const bad = list.find((a) => isBlockedAddress(a.address));
    if (bad) {
      // Selve adressen står bare i serverloggen (detail), ikke i svaret til klienten: ellers kunne
      // funksjonen brukes til å kartlegge hvilke interne adresser som finnes bak et navn.
      const err = new Error(`«${hostname}» peker til en intern eller reservert adresse`);
      err.detail = bad.address;
      throw err;
    }
  }
  return list.map((a) => a.address).sort((a, b) => net.isIP(a) - net.isIP(b));
}

/** Full sjekk av en URL-kilde før den lagres eller startes. */
async function checkUrl(input, opts = {}) {
  const u = parseUrl(input, opts);
  await resolveChecked(hostOf(u), opts);
  return u;
}

function portAllowed(port) {
  return Number.isInteger(port) && (port === 80 || port === 443 || (port >= 1024 && port <= 65535));
}

/**
 * Lokal utgående proxy for ffmpeg/ffprobe (kun 127.0.0.1). Håndhever adressereglene per forbindelse.
 * @returns {Promise<{url:string, port:number, stats:object, close:Function}>}
 */
function createEgressProxy({ log = () => {}, lookup, connectTimeoutMs = 10000 } = {}) {
  const stats = { allowed: 0, denied: 0, lastDenied: null };
  const sockets = new Set();

  const deny = (target, reason, detail) => {
    stats.denied += 1;
    stats.lastDenied = { at: Date.now(), target, reason };
    log(`[urlvakt] AVVIST ${target}: ${reason}${detail ? ' (' + detail + ')' : ''}`);
  };

  // Godkjenner målet og åpner en TCP-forbindelse til nøyaktig den adressen som ble godkjent.
  async function openVetted(host, port) {
    if (!portAllowed(port)) throw new Error(`port ${port} er ikke tillatt`);
    const addresses = await resolveChecked(host, { lookup });
    let lastErr;
    for (const address of addresses.slice(0, 3)) {
      try {
        return await new Promise((resolve, reject) => {
          const s = net.connect({ host: address, port });
          s.setTimeout(connectTimeoutMs, () => s.destroy(new Error('tidsavbrudd')));
          s.once('connect', () => { s.setTimeout(0); resolve(s); });
          s.once('error', reject);
        });
      } catch (e) { lastErr = e; }
    }
    const err = new Error(`får ikke kontakt (${lastErr ? lastErr.message : 'ukjent feil'})`);
    err.upstream = true;
    throw err;
  }

  const server = http.createServer((req, res) => {
    // Vanlig http: ffmpeg sender «GET http://vert/sti».
    let u;
    try { u = new URL(req.url); } catch { u = null; }
    const target = u ? u.host : String(req.url).slice(0, 200);
    const refuse = (code, reason, detail) => { deny(target, reason, detail); res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' }); res.end('Avvist av tesla-stream: ' + reason + '\n'); };
    if (!u || u.protocol !== 'http:' || u.username || u.password) return refuse(400, 'ugyldig forespørsel');
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(405, `metoden ${req.method} er ikke tillatt`);
    openVetted(hostOf(u), u.port ? Number(u.port) : 80).then((upstream) => {
      stats.allowed += 1;
      sockets.add(upstream); upstream.once('close', () => sockets.delete(upstream));
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) if (!/^proxy-|^connection$|^keep-alive$/i.test(k)) headers[k] = v;
      headers.host = u.host; headers.connection = 'close';
      const out = http.request({ createConnection: () => upstream, method: req.method, path: u.pathname + u.search, headers, setHost: false }, (up) => {
        const h = { ...up.headers }; delete h['transfer-encoding']; h.connection = 'close';
        res.writeHead(up.statusCode, h);
        up.pipe(res);
      });
      out.on('error', () => { if (!res.headersSent) res.writeHead(502, { Connection: 'close' }); res.end(); });
      res.on('close', () => out.destroy());
      out.end();
    }, (e) => (e.upstream ? (res.writeHead(502, { Connection: 'close' }), res.end(e.message + '\n')) : refuse(403, e.message, e.detail)));
  });

  // https: ffmpeg ber om en tunnel med «CONNECT vert:443».
  server.on('connect', (req, client, head) => {
    const m = /^(\[[0-9a-fA-F:.]+\]|[^:\s]+):(\d{1,5})$/.exec(req.url || '');
    const target = String(req.url).slice(0, 200);
    client.on('error', () => {});
    const refuse = (code, text, reason, detail) => { deny(target, reason, detail); client.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`); };
    if (!m) return refuse(400, 'Bad Request', 'ugyldig forespørsel');
    openVetted(m[1].replace(/^\[|\]$/g, ''), Number(m[2])).then((upstream) => {
      stats.allowed += 1;
      sockets.add(upstream); upstream.once('close', () => sockets.delete(upstream));
      upstream.on('error', () => client.destroy());
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    }, (e) => (e.upstream ? client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n') : refuse(403, 'Forbidden', e.message, e.detail)));
  });
  server.on('clientError', (err, socket) => { socket.destroy(); });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`, port, stats,
        close: () => new Promise((done) => { for (const s of sockets) s.destroy(); server.closeAllConnections(); server.close(() => done()); }),
      });
    });
  });
}

module.exports = { USER_SCHEMES, CONFIG_SCHEMES, MAX_URL_LENGTH, isBlockedAddress, parseUrl, resolveChecked, checkUrl, portAllowed, createEgressProxy, hostOf };
