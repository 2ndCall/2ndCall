#!/usr/bin/env node
'use strict';
// Enhetstester for URL-vakten (backend/urlguard.js). Kjør:  node --test tests/urlvakt.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const g = require('../backend/urlguard');

test('interne og reserverte adresser er sperret', () => {
  for (const ip of [
    '127.0.0.1', '127.8.9.1', '0.0.0.0', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '192.0.0.192', '198.18.0.1', '203.0.113.5', '224.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '64:ff9b::a00:1', '::7f00:1',
    'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd12:3456::1', 'ff02::1', '2001:db8::1', '2002:7f00:1::1', '2001::1',
    'ikke-en-adresse', '',
  ]) assert.equal(g.isBlockedAddress(ip), true, ip);
});

test('offentlige adresser slipper gjennom', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '11.22.33.44', '193.90.1.1', '2606:4700:4700::1111', '2a00:1450:400f:80d::200e', '::ffff:8.8.8.8', '64:ff9b::808:808']) {
    assert.equal(g.isBlockedAddress(ip), false, ip);
  }
});

test('form og protokoll', () => {
  const bad = [
    ['file:///etc/passwd', /ikke tillatt/], ['ftp://eksempel.no/a.mp4', /ikke tillatt/], ['rtsp://kamera.no/1', /ikke tillatt/],
    ['concat:a|b', /ikke tillatt/], ['data:video/mp4;base64,AAAA', /ikke tillatt/], ['javascript:alert(1)', /ikke tillatt/],
    ['http://bruker:pass@eksempel.no/a.mp4', /brukernavn/], ['http://eksempel.no/a b.mp4', /mellomrom/], ['http://eksempel.no/\n-i /etc/passwd', /mellomrom/],
    ['-i /etc/passwd', /mellomrom/], ['-version', /ugyldig URL/], ['eksempel.no/a.mp4', /ugyldig URL/], ['', /mangler/], [null, /mangler/], [{ url: 'x' }, /mangler/],
    ['http://' + 'a'.repeat(2100) + '.no/', /for lang/],
  ];
  for (const [input, re] of bad) assert.throws(() => g.parseUrl(input), re, String(input).slice(0, 60));
  assert.equal(g.parseUrl(' https://Eksempel.NO/film.mp4 ').hostname, 'eksempel.no');
  // Tvetydig skrivemåte: det er den NORMALISERTE adressen (href) som lagres og gis til ffmpeg, ikke teksten slik den ble skrevet.
  assert.equal(g.parseUrl('http:///eksempel.no/a.mp4').href, 'http://eksempel.no/a.mp4');
  assert.equal(g.parseUrl('http://eksempel.no\\@127.0.0.1/a.mp4').hostname, 'eksempel.no');
  assert.equal(g.parseUrl('rtsp://bruker:pass@kamera.no/1', { schemes: g.CONFIG_SCHEMES, allowCredentials: true }).protocol, 'rtsp:');
});

test('tallformer av 127.0.0.1 blir avslørt', async () => {
  for (const url of ['http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/', 'http://127.1/', 'http://[::ffff:7f00:1]/', 'http://[::1]/', 'http://localhost/', 'http://169.254.169.254/opc/v1/instance/']) {
    await assert.rejects(g.checkUrl(url), /intern eller reservert/, url);
  }
});

test('navn som peker internt avvises, også når svaret blander offentlig og intern adresse', async () => {
  const fake = (list) => async () => list.map((address) => ({ address, family: net.isIP(address) }));
  // Feilmeldingen (som går til klienten) røper ikke adressen; den står i «detail» for serverloggen.
  const internal = (detail) => (e) => /intern eller reservert adresse$/.test(e.message) && e.detail === detail;
  await assert.rejects(g.checkUrl('https://ond.example/a.m3u8', { lookup: fake(['10.0.0.5']) }), internal('10.0.0.5'));
  await assert.rejects(g.checkUrl('https://ond.example/a.m3u8', { lookup: fake(['8.8.8.8', '169.254.169.254']) }), internal('169.254.169.254'));
  await assert.rejects(g.checkUrl('https://ond.example/a.m3u8', { lookup: fake(['2606:4700::1', 'fe80::1']) }), internal('fe80::1'));
  await assert.rejects(g.checkUrl('https://finnes-ikke.example/', { lookup: async () => { const e = new Error('x'); e.code = 'ENOTFOUND'; throw e; } }), /finner ikke/);
  assert.equal((await g.checkUrl('https://ok.example/a.mp4', { lookup: fake(['8.8.8.8']) })).hostname, 'ok.example');
  assert.equal((await g.checkUrl('http://kamera.lan/a', { lookup: fake(['192.168.1.20']), allowPrivate: true })).hostname, 'kamera.lan');
});

test('porter', () => {
  for (const p of [80, 443, 1024, 8080, 65535]) assert.equal(g.portAllowed(p), true, String(p));
  for (const p of [0, 21, 22, 25, 110, 1023, 65536, NaN]) assert.equal(g.portAllowed(p), false, String(p));
});

// ── Proxyen: hver forbindelse sjekkes, og den kobler til adressen den selv godkjente ──
function viaProxy(proxy, method, target, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, method, path: target, headers: { Host: 'x', ...headers } });
    req.on('response', (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    req.on('connect', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode, body: '' }); });
    req.on('error', reject);
    req.end();
  });
}

test('proxy: avviser interne mål, ulovlige porter og metoder', async () => {
  const proxy = await g.createEgressProxy({});
  try {
    assert.equal((await viaProxy(proxy, 'GET', 'http://127.0.0.1:8080/health')).status, 403);
    assert.equal((await viaProxy(proxy, 'GET', 'http://169.254.169.254/opc/v2/instance/')).status, 403);
    assert.equal((await viaProxy(proxy, 'GET', 'http://localhost:8080/')).status, 403);
    assert.equal((await viaProxy(proxy, 'GET', 'http://[::1]:8080/')).status, 403);
    assert.equal((await viaProxy(proxy, 'CONNECT', '127.0.0.1:443')).status, 403);
    assert.equal((await viaProxy(proxy, 'CONNECT', '10.0.0.1:443')).status, 403);
    assert.equal((await viaProxy(proxy, 'CONNECT', '[fe80::1]:443')).status, 403);
    assert.equal((await viaProxy(proxy, 'CONNECT', '8.8.8.8:22')).status, 403, 'port 22');
    assert.equal((await viaProxy(proxy, 'CONNECT', '8.8.8.8:25')).status, 403, 'port 25');
    assert.equal((await viaProxy(proxy, 'POST', 'http://8.8.8.8/')).status, 405);
    assert.equal((await viaProxy(proxy, 'GET', '/etc/passwd')).status, 400);
    assert.equal(proxy.stats.allowed, 0);
    assert.equal(proxy.stats.denied, 11);
  } finally { await proxy.close(); }
});

test('proxy: DNS-ombinding hjelper ikke – forbindelsen går til adressen som ble godkjent', async () => {
  // «Offentlig» navn som ved FØRSTE oppslag gir en godkjent adresse og deretter 127.0.0.1.
  // En lokal server på 127.0.0.1 er «hemmeligheten» som ikke skal kunne nås.
  let secretHits = 0;
  const secret = http.createServer((req, res) => { secretHits += 1; res.end('HEMMELIG'); });
  await new Promise((r) => secret.listen(0, '127.0.0.1', r));
  const port = secret.address().port;
  let lookups = 0;
  const rebinding = async () => { lookups += 1; return [{ address: lookups === 1 ? '192.0.2.1' : '127.0.0.1', family: 4 }]; };
  const proxy = await g.createEgressProxy({ lookup: rebinding, connectTimeoutMs: 300 });
  try {
    // Oppslag 1 (192.0.2.1 er reservert -> avvist). Oppslag 2 gir 127.0.0.1 -> avvist.
    assert.equal((await viaProxy(proxy, 'GET', `http://ombinder.example:${port}/`)).status, 403);
    assert.equal((await viaProxy(proxy, 'GET', `http://ombinder.example:${port}/`)).status, 403);
    assert.equal(secretHits, 0);
  } finally { await proxy.close(); secret.close(); }

  // Motsatt rekkefølge: godkjent ved sjekk (en offentlig adresse som ikke svarer), intern ved et evt. nytt oppslag.
  // Proxyen gjør bare ETT oppslag per forbindelse og kobler til den adressen -> hemmeligheten nås aldri.
  let n = 0; let hits = 0;
  const secret2 = http.createServer((req, res) => { hits += 1; res.end('HEMMELIG'); });
  await new Promise((r) => secret2.listen(0, '127.0.0.1', r));
  const proxy2 = await g.createEgressProxy({ lookup: async () => { n += 1; return [{ address: n === 1 ? '11.255.255.1' : '127.0.0.1', family: 4 }]; }, connectTimeoutMs: 300 });
  try {
    const r = await viaProxy(proxy2, 'GET', `http://ombinder.example:${secret2.address().port}/`);
    assert.equal(r.status, 502, 'godkjent adresse svarer ikke -> 502, ikke innholdet fra 127.0.0.1');
    assert.equal(n, 1, 'nøyaktig ett oppslag per forbindelse');
    assert.equal(hits, 0);
  } finally { await proxy2.close(); secret2.close(); }
});
