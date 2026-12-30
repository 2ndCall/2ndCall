// Brukes av Docker HEALTHCHECK: avslutter 0 hvis /health svarer 200 med status "ok".
const http = require('http');
const req = http.get({ host: '127.0.0.1', port: process.env.PORT || 8080, path: '/health', timeout: 3000 }, (res) => {
  let body = '';
  res.on('data', (d) => (body += d));
  res.on('end', () => {
    try { process.exit(res.statusCode === 200 && JSON.parse(body).status === 'ok' ? 0 : 1); }
    catch { process.exit(1); }
  });
});
req.on('timeout', () => { req.destroy(); process.exit(1); });
req.on('error', () => process.exit(1));
