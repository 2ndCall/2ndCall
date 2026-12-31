# Utrulling og drift – tesla-stream

Gjelder Oracle Cloud-serveren (Ubuntu på ARM). **Ingenting her er kjørt på serveren ennå** – alt er
bygget og testet i et eget byggemiljø (se `docs/VERIFISERING.md`). Kjør stegene i rekkefølge og
sammenlign med «Forventet» i verifiseringsloggen.

## 1. Første gangs utrulling

```bash
# På serveren
sudo mkdir -p /opt/tesla-stream && sudo chown "$USER": /opt/tesla-stream
git clone --branch claude/beautiful-brown-azw0i9 https://github.com/2ndCall/2ndCall.git /tmp/2ndcall
cp -a /tmp/2ndcall/tesla-stream/. /opt/tesla-stream/ && cd /opt/tesla-stream

bash scripts/01-preflight.sh <domene>      # kartlegging, endrer ingenting. Skal ende med «0 feil»

cp .env.example .env
nano .env                                  # DOMAIN=<domene>   ACCESS_TOKEN=$(openssl rand -hex 24)

docker compose config --quiet && echo OK
docker compose up -d --build               # første bygg tar noen minutter (ffmpeg installeres)
docker compose ps                          # forvent: stream «healthy», caddy «Up»
```

Åpne deretter `https://<domene>/?token=<ACCESS_TOKEN>` én gang (setter en cookie), og `https://<domene>/probe`
i bilen for å måle FPS og synk der.

### Brannmur (avsnitt Brannmur)

Tre lag må slippe inn tcp/80 og tcp/443:

1. **Oracle Security List / NSG:** OCI Console → Networking → VCN → Subnet → Security List → Ingress Rule:
   kilde `0.0.0.0/0`, TCP, målport 80 og 443. Dette kan ikke sjekkes fra innsiden av serveren.
2. **Vertens iptables:** Oracles Ubuntu-images har en `REJECT`-regel i `INPUT`. Porter Docker publiserer
   går via `FORWARD` og slipper normalt gjennom. Kjører du proxy direkte på verten (ikke i Docker):

   ```bash
   sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
   sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
   sudo netfilter-persistent save
   ```
3. **DNS:** domenet må peke (A-record) til serverens offentlige IP før Caddy kan hente sertifikat.

### Serveren har allerede en reverse proxy på 80/443

Start da **ikke** den medfølgende Caddy-containeren. `scripts/01-preflight.sh` forteller hvilken variant du har.

**Proxyen kjører i Docker (f.eks. en felles Caddy-container):** koble `stream` på proxyens Docker-nett.

```bash
# .env
COMPOSE_PROFILES=
COMPOSE_FILE=docker-compose.yml:proxy/compose.eksisterende-proxy.yml
PROXY_NETWORK=web          # proxyens nett, se: docker network ls
```

```bash
docker compose up -d --build                       # starter bare «stream»; proxyen når den som tesla-stream:8080
# Legg blokken fra proxy/Caddyfile.blokk.example (med riktig domene) inn i proxyens Caddyfile. Ta kopi først.
docker exec <proxy> caddy validate --config /etc/caddy/Caddyfile
docker exec <proxy> caddy reload   --config /etc/caddy/Caddyfile      # reload, ikke restart: andre nettsteder berøres ikke
```

Port 8080 er fortsatt bare åpen på `127.0.0.1` på verten (for `/health`), aldri mot internett.

**Proxyen kjører direkte på verten (Nginx):** sett `COMPOSE_PROFILES=` i `.env` og bruk
`proxy/nginx-site.conf.example` mot `127.0.0.1:8080`.

### Verifisering på serveren

```bash
curl -s http://127.0.0.1:8080/health                      # "status":"ok"
curl -sI https://<domene>/                                # HTTP 200 (401 uten tilgangskode)
# Steg 2-testen uten å installere Node på verten:
docker run --rm --network host -v "$PWD/tests:/tests:ro" -e ACCESS_TOKEN="<kode>" \
  tesla-stream:local node /tests/steg2-backend.js http://127.0.0.1:8080 15
```

Nettlesertestene (`steg3-nettleser.js`, `steg4-nettleser.js`, `steg5-stabilitet.js`) trenger Node + Playwright.
`steg3` kan kjøres fra en annen maskin mot `https://<domene>`. `steg4` og `steg5` leser også prosesser og minne
i containeren og må kjøres på serveren.

## 2. Stoppe, starte og oppdatere

| Hva | Kommando (i `/opt/tesla-stream`) |
|---|---|
| Status | `docker compose ps` og `curl -s localhost:8080/health` |
| Logg | `docker compose logs -f --tail 100 stream` |
| Stoppe (beholder alt) | `docker compose stop` |
| Starte igjen | `docker compose up -d` |
| Stoppe og fjerne containere (beholder sertifikat og egne adresser) | `docker compose down` |
| Oppdatere til ny versjon | `git -C /tmp/2ndcall pull && cp -a /tmp/2ndcall/tesla-stream/. . && docker compose up -d --build` |
| Endret `.env` | `docker compose up -d` (containeren lages på nytt) |
| Fjerne alt, også sertifikat og lagrede adresser | `docker compose down -v --rmi local` |

Tjenesten starter selv etter omstart av serveren (`restart: unless-stopped`), så lenge Docker starter ved oppstart
(`sudo systemctl enable docker`).

## 3. Kilder

- **Egne filer:** legg videofiler i `media/` (undermapper går bra). De dukker opp når du trykker «Oppdater liste».
- **Åpne strømmer, fast liste:** kopier `config/sources.example.json` til `config/sources.json`. http, https, rtsp og
  rtmp er tillatt. En adresse på eget nett (f.eks. et kamera) må ha `"allowPrivate": true`.
- **Åpne strømmer fra spillersiden:** skjemaet «Legg til åpen strøm» vises når `ACCESS_TOKEN` er satt
  (eller `ALLOW_URL_INPUT=true`). Kun http/https til offentlige adresser. Lagres i Docker-volumet `stream_data`.
- **DRM-beskyttede tjenester støttes ikke**, og det finnes ingen kode for å omgå DRM.

## 4. Innstillinger (`.env`)

| Variabel | Standard | Betydning |
|---|---|---|
| `DOMAIN` | – | Domenet Caddy henter sertifikat for |
| `TLS_MODE` | tom | tom = Let's Encrypt, `internal` = selvsignert (kun lokal test) |
| `ACCESS_TOKEN` | tom | Tilgangskode. Sterkt anbefalt på åpent internett |
| `ALLOW_URL_INPUT` | `auto` | Legge til adresser fra spillersiden: `auto` = bare med tilgangskode |
| `VIDEO_WIDTH` / `VIDEO_FPS` / `VIDEO_BITRATE` | 960 / 24 / 1500k | Senk ved hakking i bilen eller dårlig dekning |
| `AUDIO_BITRATE` | 64k | MP3-bitrate |
| `IDLE_TIMEOUT_S` | 60 | ffmpeg stoppes når ingen har sett på så lenge |
| `MAX_CLIENTS` | 4 | Maks samtidige seere |
| `DEBUG_TEST_MEDIA` | false | Ekstra diagnoseklipp (1 bilde / 1 pip) for synkmåling |

## 5. Feilsøking

| Symptom | Sjekk |
|---|---|
| Siden laster ikke | `docker compose ps`, deretter brannmurlagene over. `docker compose logs caddy` viser sertifikatfeil |
| Bilde, men ingen lyd | Trykk «Lyd på» (nettlesere krever et trykk). `/probe` viser om lydavspilling virker |
| Hakkete bilde | `/probe` → «fps». Senk `VIDEO_WIDTH` til 640 og `VIDEO_BITRATE` til 1000k |
| Lyd og bilde i utakt | `/probe` → «sync». Legg ved probe-rapporten (se under) ved feilmelding |
| «Kunne ikke spille kilden» | Feilteksten vises i siden. Detaljer: `docker compose logs stream \| grep -E "ffmpeg\|urlvakt"` |

### Lese ut probe-rapporten

Siste rapport fra `/probe` lagres på serveren (også gjennom omstart). Med tilgangskode satt må den sendes med:

```bash
cd /opt/tesla-stream
curl -s -H "Authorization: Bearer $(grep '^ACCESS_TOKEN=' .env | cut -d= -f2-)" http://localhost:8080/api/probe-report
```
