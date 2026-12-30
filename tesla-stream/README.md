# tesla-stream

Selvhostet strømmespiller for innebygde Chromium-nettlesere (f.eks. Tesla): bildet sendes som MPEG1-TS over
WebSocket og tegnes på `<canvas>` med JSMpeg, lyden går som egen MP3-strøm over HTTP. Lyden er hovedklokke,
og hvert bilde vises når lyden har nådd bildets tidsstempel.

Kun egne mediefiler og åpne kilder. **DRM-beskyttede tjenester (Netflix, Disney+ osv.) støttes ikke, og det
finnes ingen kode for å omgå DRM.**

```
nettleser ──HTTPS/WSS──> Caddy ──> stream (Node.js) ──> ffmpeg ──> fil i media/ eller åpen URL
              /ws/video   binær MPEG1-TS + klokkemeldinger
              /audio.mp3  MP3 64 kbit/s
              /probe      måler FPS, forsinkelse og lyd/bilde-synk i nettleseren
```

| Mappe | Innhold |
|---|---|
| `backend/` | `server.js` (HTTP/WS/API), `streamer.js` (ffmpeg), `sources.js` (kildeliste), `urlguard.js` (URL-vakt), `public/` (spillerside og probe) |
| `proxy/` | Caddyfile, og eksempel for eksisterende Nginx |
| `scripts/01-preflight.sh` | Kartlegger serveren før utrulling (endrer ingenting) |
| `tests/` | Automatiske tester for steg 2–5 |
| `docs/DEPLOY.md` | Utrulling, stopp/oppdatering, innstillinger |
| `docs/VERIFISERING.md` | Hva som er testet, med kommandoer og faktiske resultater |

Hurtigstart lokalt: `cp .env.example .env`, sett `DOMAIN=localhost` og `TLS_MODE=internal`, `docker compose up -d --build`,
åpne `https://localhost/`.

JSMpeg (`backend/public/vendor/jsmpeg.min.js`) er MIT-lisensiert, se `JSMPEG-LICENSE.txt` samme sted.
