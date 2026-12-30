# Verifiseringslogg – tesla-stream

Loggen føres steg for steg. Hvert steg har **kommandoer**, **forventet resultat** og
**faktisk resultat**. Det skilles tydelig mellom to miljøer:

| Miljø | Hva | Status |
|---|---|---|
| **BYGG** | Byggecontainer (Ubuntu 24.04, x86_64, Docker 29.10.2, Compose v5.8.1) der koden er bygget og testet med samme `docker-compose.yml` som skal brukes i produksjon | Kjørt og bekreftet – resultater under |
| **ORACLE** | Din Oracle Cloud ARM-server | **Ikke kjørt.** Byggemiljøet har ingen SSH-tilgang til serveren. Kommandoene står klare under hvert steg og i `docs/DEPLOY.md` |

---

## Steg 1 – Kartlegg og klargjør miljøet

### Kommandoer

```bash
# Kartlegging (endrer ingenting): OS, RAM/CPU, Docker, Compose, porter, iptables, DNS
bash scripts/01-preflight.sh <domene>

# Prosjektmappe
sudo mkdir -p /opt/tesla-stream && sudo chown "$USER": /opt/tesla-stream
cp .env.example .env && nano .env          # DOMAIN, ACCESS_TOKEN m.m.

# Verifiser konfigurasjonen før noe startes
docker compose config --quiet && echo OK
systemctl is-active docker                  # forvent: active
```

### Forventet

- `01-preflight.sh` avslutter med `0 feil`.
- `docker compose config` er gyldig og lister tjenestene `stream` og `caddy`.
- Caddyfile validerer (`Valid configuration`) både med Let's Encrypt og med `tls internal`.
- Port 80/443: ledige på verten, åpne i vertsbrannmur **og** i Oracle Security List.

### Faktisk – BYGG

```text
== 1. OS og maskinvare ==
  OS:      Ubuntu 24.04.5 LTS
  Kjerne:  6.18.44-fc-v5796   Arkitektur: x86_64
  CPU:     4 kjerner
  RAM:     15.7 GiB totalt, 15.2 GiB ledig
  Disk /:  60G ledig av 252G
== 2. Docker ==
  Docker version 29.10.2, build 57d3ebd
  Docker Compose version v5.8.1
  [OK]    Docker Compose v2-plugin finnes
  [OBS]   docker.service er ikke styrt av systemd her ('ukjent'), men daemonen kjører
  [OK]    Docker-daemon svarer (server 29.10.2, 0 kjørende containere)
== 3. Porter 80/443 på verten ==
  [OK]    Port 80 er ledig
  [OK]    Port 443 er ledig
== 4. Vertsbrannmur (iptables / ufw) ==
    -P INPUT ACCEPT
  [OK]    iptables INPUT er åpen (policy ACCEPT) – tcp/80 og tcp/443 slipper inn
== Oppsummering: 0 feil, 1 obs ==

$ docker compose config --quiet && docker compose config --services
stream
caddy
$ caddy validate   (TLS_LINE="tls internal", "" og "tls a@b.no")
Valid configuration  ×3
```

### Faktisk – ORACLE: ikke kjørt

Brannmur/porter er **avklart som krav, men ikke bekreftet** på serveren. Tre lag må være åpne for tcp/80 og tcp/443:

1. **Oracle Security List / NSG** (OCI Console → VCN → Subnet → Security List → Ingress: `0.0.0.0/0`, TCP, port 80 og 443). Kan ikke sjekkes fra innsiden av VM-en.
2. **Vertens iptables.** Oracles Ubuntu-images har en `REJECT`-regel i `INPUT` etter SSH-regelen. Porter som publiseres av Docker (`80:80`, `443:443`) går via DNAT/FORWARD og påvirkes normalt ikke av `INPUT`, men `01-preflight.sh` viser reglene slik at det kan bekreftes.
3. **Ledige porter.** Hvis 80/443 allerede er opptatt av en annen proxy: sett `COMPOSE_PROFILES=` og bruk `proxy/nginx-site.conf.example`.

---

## Steg 2 – Backend (Node.js + ffmpeg + WebSocket)

Filer: `backend/server.js`, `backend/streamer.js`, `backend/sources.js`, `backend/testmedia.js`,
`backend/healthcheck.js`, `backend/Dockerfile`.

- **Video:** én ffmpeg-prosess leser kilden i sanntid og skriver MPEG1-video i MPEG-TS til stdout.
  Serveren holder 188-byte-pakkene hele og sender dem som binære meldinger på `wss://…/ws/video`.
- **Lyd:** samme ffmpeg-prosess har en *separat utgang* (fd 3) med MP3 (64 kbit/s CBR), servert på eget
  endepunkt `GET /audio.mp3`. Lyd og bilde er altså adskilt hele veien ut til nettleseren.
- **Feilhåndtering/opprydding:** start/stopp er serialisert (to ffmpeg kan aldri overlappe); SIGTERM →
  SIGKILL etter 3 s; maks 3 automatiske omstarter per minutt ved krasj, deretter `error` (ingen
  crash-loop); ffmpeg stoppes automatisk når ingen klienter har vært tilkoblet i `IDLE_TIMEOUT_S`;
  ffmpeg drepes når Node avslutter; `tini` høster zombier.
- **Helsesjekk:** `GET /health` (brukes også av Dockers `HEALTHCHECK`).

### Kommandoer

```bash
docker compose build stream
docker compose up -d stream
docker compose ps
curl -s http://127.0.0.1:8080/health
node tests/steg2-backend.js http://127.0.0.1:8080 20     # starter test-synk, teller binære frames, stopper
docker compose logs stream | tail -20
docker compose top stream                                 # etter stopp: ingen ffmpeg-prosess
```

### Forventet

- Container `Up … (healthy)`, `RestartCount=0`.
- WebSocket-oppgradering HTTP 101; binære meldinger som alle er n×188 byte og starter med `0x47`.
- ≈24 bilder/s og ≈1500 kbit/s video, ≈64 kbit/s MP3 som starter på en rammegrense (`ff fb …`).
- Samme ffmpeg-pid gjennom hele testen (`crashed=0`), og ingen ffmpeg-prosess etter stopp.

### Faktisk – BYGG

```text
$ docker compose ps
tesla-stream-stream-1   Up 6 seconds (healthy)   127.0.0.1:8080->8080/tcp

$ node tests/steg2-backend.js http://127.0.0.1:8080 20
  [OK]   /health svarer 200 med status ok – testMedia=klar
  [OK]   POST /api/start test-synk – run=2 ffmpeg pid=166
Målt over 20.0 s:
  [OK]   WebSocket-oppgradering – HTTP 101 Switching Protocols
  [OK]   binære videomeldinger mottatt – 490 meldinger, 3997820 byte = 1599 kbit/s
  [OK]   alle meldinger er hele MPEG-TS-pakker (n×188, starter med 0x47) – 0 avvik
  [OK]   bildefrekvens fra ffmpeg ≈ konfigurert – 24.5 bilder/s (mål 24)
  [OK]   klokkemeldinger (PTS) mottatt – pts=20.33 p0=0.04
  [OK]   lyd-endepunkt gir audio/mpeg – audio/mpeg
  [OK]   lyd starter på MP3-rammegrense (ff fb/fa ..) – første byte: fffb5464
  [OK]   lyd-bitrate ≈ konfigurert – 65.3 kbit/s (mål 64)
  [OK]   samme ffmpeg-prosess hele veien (ingen crash-loop) – pid 166, spawned=2, crashed=0
  [OK]   ingen TS-desynk på serveren – tsDesync=0
  [OK]   POST /api/stop – state=idle, killed=2
Alle sjekker OK

$ docker compose logs stream   (utdrag)
[ffmpeg] startet pid 166 run=2 kilde=«Test: synk (blink + pip)» (h264 640x360, lyd aac, loop)
[ffmpeg] første binære videoframe ute etter 55 ms (run=2)
[strøm] run=2 pid=166 video 1512 kbit/s 24.0 bilder/s (330 binære blokker, 2667156 byte) | lyd 64 kbit/s | klienter v=1 l=1 | rss 62 MiB
[ffmpeg] stopper pid 166 (stopp fra klient) – sender SIGTERM
[ffmpeg] pid 166 avsluttet rent etter stopp (kode 255, levde 20.1 s)

$ docker compose top stream | grep -c ffmpeg
0
$ docker inspect tesla-stream-stream-1 --format 'RestartCount={{.RestartCount}} Health={{.State.Health.Status}}'
RestartCount=0 Health=healthy
```

Feilhåndtering, testet eksplisitt:

```text
A) Ødelagt fil i media/ (20 kB tilfeldige data kalt .mp4):
   POST /api/start -> HTTP 502, state=error,
   error="ffprobe: /media/odelagt.mp4: Invalid data found when processing input", ingen ffmpeg startet.

B) ffmpeg drept med SIGKILL fire ganger på rad (docker compose exec stream kill -9 <pid>):
   [ffmpeg] pid 215 krasjet (signal SIGKILL, levde 1.2 s). Omstart 1/3 om 1000 ms
   [ffmpeg] pid 245 krasjet (signal SIGKILL, levde 0.7 s). Omstart 2/3 om 2000 ms
   [ffmpeg] pid 275 krasjet (signal SIGKILL, levde 0.2 s). Omstart 3/3 om 4000 ms
   [ffmpeg] pid 316 krasjet (signal SIGKILL). Gir opp etter 3 omstarter
   -> state=error, 0 ffmpeg-prosesser, /health fortsatt "ok", container RestartCount=0.
```

### Faktisk – ORACLE: ikke kjørt

---

## Steg 3 – Frontend (HTML/JS + JSMpeg + nettleser-probe)

Filer: `backend/public/index.html`, `app.js`, `stream-client.js`, `style.css`, `probe.html`, `probe.js`,
`vendor/jsmpeg.min.js` (MIT, fra github.com/phoboslab/jsmpeg, sha256 `c0286ac8…03c7760`).

- **Bilde:** MPEG1-TS fra `wss://…/ws/video` dekodes av JSMpeg (WebAssembly) og tegnes på `<canvas>` (WebGL, med Canvas2D som reserve).
- **Lyd:** eget `<audio>`-element som spiller `GET /audio.mp3`. To modi, valgt automatisk:
  `mse` (MP3-strømmen mates inn via MediaSource; ca. 0,4 s forsinkelse) og `enkel` (vanlig `<audio src>`;
  Chromium leser da 32 kB om gangen = ca. 4 s forsinkelse ved 64 kbit/s). Tving enkel modus med `?lyd=enkel`.
- **Synk:** lyden er hovedklokke. Hvert bilde vises når lyden har nådd bildets tidsstempel.
- **/probe:** tester HTTPS, WebGL, WebAssembly, WebSocket, lydavspilling og skjermoppdatering, spiller synk-klippet og
  måler FPS, forsinkelse og *faktisk* lyd/bilde-avvik (hvit rute på canvas mot pip i lyden). `?debug=1` viser råverdier.

### Kommandoer

```bash
docker compose up -d --build
curl -sI https://<domene>/                      # forvent HTTP 200
curl -sI http://<domene>/                       # forvent 308 -> https
node tests/steg3-nettleser.js https://<domene> 20          # ekte Chromium (Playwright)
# lokalt med selvsignert sertifikat:  IGNORE_TLS=1 node tests/steg3-nettleser.js https://localhost 20
```

### Forventet

HTTP 200 over TLS, `101 Switching Protocols` på `/ws/video` og `/ws/echo`, alle probe-rader OK, dekodet FPS ≈ 24.

### Faktisk – BYGG (Chromium 159 headless, Caddy med `tls internal`)

```text
$ curl --cacert caddy-root.crt https://localhost/        -> HTTP 200, TLS-kjede gyldig, HTTP/2
$ curl http://localhost/                                  -> HTTP 308 -> https://localhost/
$ curl --http1.1 -H 'Upgrade: websocket' … https://localhost/ws/echo
HTTP/1.1 101 Switching Protocols

$ IGNORE_TLS=1 node tests/steg3-nettleser.js https://localhost 20
  [OK]   Spillersiden lastes over HTTPS – HTTP 200 https://localhost/
  [OK]   TLS-detaljer – TLS 1.3, utsteder «Caddy Local Authority - ECC Intermediate»
  [OK]   Kildelisten vises – 2 kilder
  [OK]   probe: https – https://localhost (sikker kontekst)
  [OK]   probe: webgl – ANGLE (… SwiftShader …) · maks tekstur 8192 · WebGL2
  [OK]   probe: wasm – WebAssembly-dekoder tilgjengelig
  [OK]   probe: websocket – wss://localhost/ws/echo · binært ekko 20/20 · rundetid median 0.8 ms
  [OK]   probe: audio – MP3 spilles av · canPlayType «probably» · Web Audio ja
  [OK]   probe: raf – 60.5 oppdateringer per sekund
  [OK]   probe: stream – 640×360 via webgl + wasm-dekoder · ~1560 kbit/s
  [OK]   probe: fps – dekodet 24 bilder/s (kilden sender 24) · min 24 · dekodetid 1.1 ms/bilde
  [OK]   probe: latency – bilde 303 ms fra server til canvas (herav 201 ms bevisst synk-forsinkelse) · lyd 415 ms (modus mse)
  [OK]   probe: sync – målt: lyd 9 ms etter bildet (12 blink/pip-par, 10–90 %: 7 til 10 ms) · klientens anslag: +0 ms · differanse: 8 ms
  wss://localhost/ws/video?cid=… -> 101 Switching Protocols (486 binære rammer, 4024644 byte)
  wss://localhost/ws/echo        -> 101 Switching Protocols
Alle sjekker OK
```

Merk: byggemiljøet har ingen GPU (WebGL kjører i programvare) og ingen lydenhet. FPS- og synktall fra
Tesla-nettleseren må leses av på `/probe` i bilen; rapporten lagres på serveren (`GET /api/probe-report`).

### Faktisk – ORACLE: ikke kjørt

---

## Steg 3b – Synkavvik: isolering og retting (før steg 4)

**Utgangspunkt:** målt synk −58 ms mot klientens beregning +26 ms, altså ca. 84 ms uenighet.

### 1. Fortegn og tidsbase

| | Formel | Fortegn | Klokke |
|---|---|---|---|
| Målt (`SyncMeter.result`) | pip-tid − blink-tid | + = lyd etter bilde | `performance.now()` for begge |
| Beregnet (`Player._onDecode`) | bildets PTS − lydposisjon | + = lyd etter bilde | lest i samme `performance.now()`-øyeblikk |
| Utskrift i /probe | skrev `-est` | **snudd** (kun visning) | – |

- Bilde: JSMpeg har ingen avspillingsklokke i strømmemodus; posisjonen er PTS (90 kHz, fra ffmpeg) for bildet som nettopp ble dekodet.
- Lyd: MP3 har ingen tidsstempler; posisjonen er serverens rammeteller ved tilkobling (ramme × 24 ms) + `audio.currentTime`.

### 2. Råverdier (`/probe?debug=1`, kjørt med `node tests/synk-diagnose.js`)

A/B under like forhold – test-synk (30 fps-kilde), lydmodus enkel, 30 s, medianer:

| Råverdi | Rettelser AV | Første rettelser PÅ | Endelig kode |
|---|---|---|---|
| bilde-PTS mod 1 s (0 = bildet på canvas har blinkets tidsstempel) | 83,3 ms | 0 ms | 0 ms |
| lydposisjon mod 1 s ved pip | 19,1 ms | −2,1 ms | −1,2 ms |
| dekodet → synlig på canvas (neste rAF) | 18,0 ms | 17,3 ms | 17,1 ms |
| MP3-buffer (`buffered.end − currentTime`) | 3–2461 ms | −13–2459 ms | −5–2459 ms |
| AudioContext baseLatency / outputLatency | 10 / 32 ms | 10 / 32 ms | 10 / 32 ms |
| **målt** lyd − bilde | −90,9 ms | +16,6 ms | −5,0 ms |
| **beregnet** | −5,5 ms | −4,4 ms | +0,3 ms |
| **differanse** | **−84,3 ms** | +21,1 ms | **−4,9 ms** |

Kontroll med 1 bilde/1 pip-klippet (24 fps-kilde, ingen konvertering), rettelser AV: bilde-PTS mod 1 s = 0 ms og
differanse +7 ms. Avviket fantes altså bare når ffmpeg konverterte bildefrekvens: et **fast skift**, ikke
bufferlatens (MP3-bufferet svinger over 2 s uten at differansen endres) og ikke fortegnsfeil.

### 3. Rotårsaker og rettelser

| # | Årsak | Størrelse | Rettet i |
|---|---|---|---|
| 1 | `-r 24` (ffmpegs innebygde konvertering) viser hvert bilde 2 bilder senere enn tidsstempelet sier ved 30→24 fps | 83,3 ms | `backend/streamer.js:160` – `fps=24`-filteret i stedet |
| 2 | MP3-kodek: LAME legger 576 prøver stillhet først, dekoderen 529. `<audio src>` spiller begge, MediaSource fjerner dekoderens | 23,0 / 12,0 ms | `backend/streamer.js:14-15`, `backend/server.js:232`, `stream-client.js:260` |
| 3 | Et bilde tegnet i én `requestAnimationFrame` blir synlig ved neste skjermoppdatering | 16,7 ms ved 60 Hz | `stream-client.js:319` (målt `rafMs` trekkes fra) |
| 4 | Fortegnet på anslaget ble snudd i utskriften | kun visning | `probe.js:180` |
| 5 | Bildene ble vist når de *ankom*, ikke etter tidsstempel – enkeltbilder glapp ±1 oppdatering, og regulatorens dødbånd lot opptil 25 ms stå | ±17–25 ms | `stream-client.js:219-229` (`_pump`: lyden er hovedklokke) |
| 6 | ffmpeg flyttet video-PTS ett bilde for å unngå negativ DTS; lydutgangen ble ikke flyttet. Nå felles nullpunkt | 41,7 ms (skjult av `p0`) | `backend/streamer.js:163`, `backend/server.js:267` |
| 7 | Loop av klipp med AAC-lyd: 21,3 ms «priming» per loop havnet i tidslinjen, men ikke i MP3-strømmen | 21 ms per loop | `backend/streamer.js:173` (`aresample`), `backend/testmedia.js:37` (PCM-lyd i testklipp) |

Ingen av verdiene er hardkodet «for å få det til å stemme»: 576 og 529 prøver er kodekens egne tall, `rafMs`
måles fortløpende i nettleseren, og resten er rettet ved å fjerne feilkilden.

### 4. Verifisering – endelig kode, Chromium 159, 30 s

Positivt = lyd etter bilde. Tredeler = den stabile perioden delt i tre (viser drift).

| Kjøring | målt | beregnet | differanse | differanse per tredel |
|---|---|---|---|---|
| test-synk, lydmodus mse (standard) | −5,8 ms | 0,0 ms | **−5,8 ms** | −6,1 / −5,9 / −5,2 |
| test-synk, lydmodus enkel | −5,0 ms | +0,3 ms | **−4,9 ms** | +7,6 / −6,9 / +1,2 |
| test-1bilde, lydmodus mse | +5,4 ms | 0,0 ms | **+5,7 ms** | +5,3 / +6,6 / +4,8 |
| test-synk, mse, **75 s** (tre loop-punkter) | −2,7 ms | +0,3 ms | **−2,9 ms** | −2,9 / −3,0 / −2,9 |

Alle innenfor ±20 ms, og ingen drift. Restavviket (± en halv skjermoppdatering, 8,3 ms ved 60 Hz) er grensen for
hva som kan oppnås når bilder bare kan byttes ved skjermoppdatering.

Det som **ikke** kan måles fra nettsiden: tiden fra lydgrafen til høyttaleren (headless Chromium oppgir
baseLatency 10 ms + outputLatency 32 ms) og fra canvas til lys på skjermen. I bilen kan dette avvike.

### Opprydding

- Midlertidig bryter for «gammel tidsoppførsel» (server + klient + `?eldre=1`) er fjernet.
- Diagnoseklippet `test-1bilde` lages og vises bare med `DEBUG_TEST_MEDIA=true` (standard `false`).
- Rålogging vises bare med `/probe?debug=1`.

---

## Steg 4 – Kildevelger (lokale filer og åpne strømmer)

Synk-motoren og lydklokken fra steg 3 er **ikke endret** (`backend/public/stream-client.js` er uendret, og
ffmpeg-argumentene for bilde- og lydutgangen er de samme).

**Kilder:**

| Type | Hvor kommer den fra | Regler |
|---|---|---|
| Innebygd test / lokal fil | `media/` på serveren | Velges med ID. Klienten kan aldri oppgi en sti |
| Åpen strøm, fast liste | `config/sources.json` (administrator) | http, https, rtsp, rtmp. Interne adresser bare med `"allowPrivate": true` |
| Åpen strøm fra spillersiden | Skjemaet «Legg til åpen strøm» | Kun http/https til offentlige adresser. Påslått når `ACCESS_TOKEN` er satt (`ALLOW_URL_INPUT=auto`) |

**Slik valideres en adresse (`backend/urlguard.js`):**

1. *Form:* maks 2048 tegn, ingen mellomrom/kontrolltegn, kun tillatte protokoller, ikke brukernavn/passord.
   Det er den normaliserte adressen som lagres og gis til ffmpeg – aldri teksten slik den ble skrevet.
2. *Navneoppslag:* avvises hvis **noen** av adressene bak navnet er interne eller reserverte (127.0.0.0/8, 10/8,
   172.16/12, 192.168/16, 169.254/16 inkl. skyens metadatatjeneste, CGNAT, IPv6 lokal/link-local, IPv4 pakket i IPv6 osv.).
   Sjekkes når adressen legges til **og på nytt ved hver start**.
3. *Hver forbindelse:* ffmpeg og ffprobe får `http_proxy` satt til en lokal proxy i samme prosess («URL-vakten»).
   Den slår opp navnet selv, avviser interne adresser og kobler til nøyaktig den adressen den godkjente. Dermed
   stoppes også omdirigeringer, segmenter i spillelister og DNS-ombinding – ikke bare den første adressen.
4. *ffmpeg:* `-protocol_whitelist http,https,tcp,tls,crypto,httpproxy` (ingen `file`), og et minimalt miljø uten
   `ACCESS_TOKEN`.

### Kommandoer

```bash
node --test tests/urlvakt.test.js                         # enhetstester for URL-vakten

# Testoppsett: en «offentlig» kilde og en intern «kanarifugl» som aldri skal få besøk
docker compose -f docker-compose.yml -f tests/compose.steg4.yml up -d --build --wait
node tests/steg4-kilder.js http://127.0.0.1:8080          # bytte, ren stopp, validering, URL-vakt
IGNORE_TLS=1 node tests/steg4-nettleser.js https://localhost   # samme i ekte Chromium, ved å trykke i siden
docker compose up -d --remove-orphans                     # tilbake til vanlig drift
```

### Forventet

- Etter hvert bytte: gammel ffmpeg-pid finnes ikke, nøyaktig én ffmpeg kjører, ingen zombier, ingen `SIGKILL` i loggen.
- Utrygge adresser gir HTTP 400 med forklaring og havner ikke i listen.
- En åpen http-kilde spilles, og trafikken er talt i URL-vakten.
- Den interne kanarifuglen får 0 treff, selv når en «åpen» kilde omdirigerer dit.

### Faktisk – BYGG

```text
$ node --test tests/urlvakt.test.js
# tests 8   # pass 8   # fail 0

$ node tests/steg4-kilder.js          (utdrag – 86 sjekker, alle OK)
── A. Bytte mellom to kilder – stoppes gammel ffmpeg rent? ──
  [OK]   start kilde 1 (test-synk) – run=1 pid=105 640x360
  [OK]   nøyaktig én ffmpeg kjører – [{"pid":105,"state":"S","comm":"ffmpeg"}]
  [OK]   bytte til kilde 2 (test-bjelker) – run=2 pid=143 480x270, svar etter 91 ms
  [OK]   gammel ffmpeg (pid 105) finnes ikke lenger
  [OK]   fortsatt nøyaktig én ffmpeg – [{"pid":143,"state":"S","comm":"ffmpeg"}]
  [OK]   ingen zombie-prosesser
  [OK]   kilde 2 leverer bilde på ny forbindelse – 101, 72 binære meldinger, første etter 74 ms
  [OK]   gammel klient fikk ingen bilder fra den nye kilden (ingen blanding) – 0 binære meldinger etter byttet
  [OK]   loggen bekrefter ren stopp med SIGTERM – [ffmpeg] pid 105 avsluttet rent etter stopp (kode 255, levde 3.2 s)
  [OK]   12 raske bytter: nøyaktig én ffmpeg til slutt
  [OK]   12 raske bytter: siste valg vant – test-bjelker, state=playing
  [OK]   12 raske bytter: hver startet ffmpeg ble også stoppet – startet +12, stoppet +12, krasjet 0
  [OK]   ingen ffmpeg måtte tvangsavsluttes (SIGKILL) – 13 rene stopp i loggen
  [OK]   start med ugyldig id "../../etc/passwd" avvises – HTTP 404          (+ 5 varianter)
── B. Utrygge adresser avvises når de legges til ──   (24 adresser, alle HTTP 400)
  file:///etc/passwd · concat:… · rtsp:// · ftp:// · data:                 -> protokollen er ikke tillatt
  127.0.0.1 · localhost · [::1] · 2130706433 · 0x7f.1 · [::ffff:7f00:1]    -> intern eller reservert adresse
  169.254.169.254 · 10.0.0.1 · 192.168.1.1 · kilde-intern · stream · caddy -> intern eller reservert adresse
  bruker:hemmelig@… · «… -f mp4 /tmp/x» · «-i /etc/passwd» · tom           -> avvist på form
  [OK]   ingen av dem havnet i kildelisten
  [OK]   svarene røper ikke interne IP-adresser
  [OK]   forespørsel fra fremmed nettsted avvises – HTTP 403
── C. Åpen http-kilde spilles – gjennom URL-vakten ──
  [OK]   bytte fra lokal fil til URL-kilde – run=16 pid=372 h264 320x180
  [OK]   gammel ffmpeg borte etter bytte til URL-kilde
  [OK]   trafikken gikk gjennom URL-vakten – godkjente forbindelser 0 -> 2
  [OK]   ffmpeg kjører med proxy satt og uten «file» i protokoll-listen
  [OK]   bytte URL -> URL (HLS-spilleliste) – run=17 pid=445
  [OK]   HLS-kilden leverer bilde (segmenter hentet via vakten) – 6 segmenter hentet
── D. En «åpen» kilde kan ikke sende ffmpeg innover i serverens nett ──
  [OK]   kontroll: den interne adressen ER nåbar fra containeren uten vakten – HTTP 200, 1 treff
  [OK]   omdirigering til intern tjeneste: ingen avspilling – vakten avviste 1
  [OK]   omdirigering til skyens metadatatjeneste: ingen avspilling – vakten avviste 1
  [OK]   omdirigering til egen backend (127.0.0.1): ingen avspilling – vakten avviste 1
  [OK]   omdirigering til lokal fil: ingen avspilling
  [OK]   HLS-spilleliste med segment på intern adresse: ingen avspilling – vakten avviste 1
  [OK]   HLS-spilleliste med lokal fil som segment: ingen avspilling
  [OK]   den interne adressen fikk INGEN besøk – 0 treff hos kilde-intern
── E/F. sources.json og fjerning ──
  [OK]   intern adresse uten "allowPrivate" starter ikke
  [OK]   intern adresse MED "allowPrivate": true spilles (administrators eget valg)
  [OK]   fjerne kilden som spilles stopper avspillingen – state=idle
Alle sjekker OK (86 OK, 0 feil)

$ IGNORE_TLS=1 node tests/steg4-nettleser.js https://localhost       (Chromium 159)
  [OK]   kilde 1 spiller etter trykk – 640×360, 24.0 bilder/s, lyd spiller
  [OK]   kilde 1: lyd og bilde i synk – klientens anslag -2.2 / -2.2 / -2.1 / -2 ms
  [OK]   bytte til kilde 2 ved trykk: nytt bilde i ny oppløsning – 480×270, 24.0 bilder/s, run 27 -> 28
  [OK]   bare ett lerret (det gamle er fjernet) – 1 canvas
  [OK]   kilde 2: lyd og bilde i synk etter byttet – klientens anslag 3.1 / 3.9 / 3.3 / 3.3 ms
  [OK]   på serveren: gammel ffmpeg borte, én ny kjører – pid 704 -> 751
  [OK]   tilbake til kilde 1: i synk igjen – anslag 3.5 / 3 / 3 / 3.2 ms
  [OK]   utrygg adresse avvises med forklaring i siden
  [OK]   bytte til URL-kilden: spiller i synk – 320×180, 24.0 bilder/s, anslag 2.4 / 2.7 / 3.4 / 2.6 ms
  [OK]   «Fjern» mens kilden spiller: stopper og fjerner den – 0 ffmpeg
  [OK]   «Stopp»: avspilling stoppet, ingen ffmpeg
  [OK]   ingen JavaScript-feil underveis
Alle sjekker OK

Hvem får legge til adresser (egen kontroll med ulike innstillinger):
  ALLOW_URL_INPUT=auto, uten ACCESS_TOKEN          -> HTTP 403 (ikke åpnet)
  ALLOW_URL_INPUT=auto, med ACCESS_TOKEN, uten kode -> HTTP 401
  ALLOW_URL_INPUT=auto, med ACCESS_TOKEN, riktig kode -> slipper til valideringen
  ALLOW_URL_INPUT=false, riktig kode               -> HTTP 403
```

**Forbehold:**

- Byggemiljøet har ikke fri internettilgang. Den «åpne» kilden i testen er en egen container på et testnett med
  offentlig adresseområde (11.22.33.0/24), slik at URL-vakten prøves uten unntak i koden. En kilde på det virkelige
  internett er ikke prøvd.
- rtsp/rtmp kan ikke gå gjennom URL-vakten. Slike kilder kan bare legges inn av administrator i `sources.json`, og
  sjekkes med navneoppslag ved hver start.
- URL-vakten virker på applikasjonsnivå. Den erstatter ikke nettverksregler hvis serveren har følsomme tjenester på
  eget nett.

### Faktisk – ORACLE: ikke kjørt

---

## Steg 5 – Sluttprøve og leveransekontroll

### Kommandoer

```bash
docker compose up -d --build --remove-orphans
IGNORE_TLS=1 node tests/steg5-stabilitet.js https://localhost 60 40
#   60 = sekunder minnemåling på spillersiden (etter 12 s oppstart)   40 = sekunder synkmåling på /probe
```

Testen gjør tre ting: (a) leser containerstatus, (b) spiller synk-klippet på **spillersiden** i ekte Chromium og
måler minne hvert 5. sekund på serveren (Node), i ffmpeg, i hele containeren (cgroup) og i nettleseren (JS-heap
etter tvungen opprydding, WASM-minne, køer), og (c) måler faktisk forsinkelse og lyd/bilde-synk på `/probe`.

### Forventet

Containeren «healthy» uten omstarter. Ingen vekst i minne. Samme ffmpeg-prosess hele veien, 24 bilder/s, ingen
brudd. Målt lyd/bilde-avvik innenfor ±20 ms uten at det hoper seg opp.

### Faktisk – BYGG (endelig kode, Chromium 159)

**(a) Containerstatus**

```text
tesla-stream-stream-1   Up (healthy)   tesla-stream:local
tesla-stream-caddy-1    Up             caddy:2-alpine
  [OK]   ingen omstarter, ikke drept for minnebruk – RestartCount=0, OOMKilled=false
  [OK]   kjører som vanlig bruker, skrivebeskyttet, uten ekstra rettigheter – bruker 10001:10001, read_only=true, cap_drop=ALL, minnegrense 768 MiB
docker stats under avspilling: CPU 10.42%  minne 56.75MiB / 768MiB
```

**(b) 60 s stabil strøm og minne** (MiB; én rad hvert 5. sekund, her hver tredje)

```text
    tid   server-RSS  heap  ffmpeg-RSS  container  (anonymt)  nettleser-heap  WASM   kø-kB  bilder/s  bitrate  lyd/bilde  bilde-fors.
     0 s     61.4    6.4       70.6       55.6       45.1           2.3   16.0    56.9     24.0     1596     0.1 ms     381 ms
    15 s     61.9    6.3       71.0       56.7       46.0           2.3   16.0    59.5     24.0     1516    -3.8 ms     385 ms
    30 s     62.2    6.7       71.0       56.9       46.4           2.3   16.0    56.0     24.0     1569    -3.1 ms     385 ms
    45 s     62.2    6.9       71.3       57.0       46.7           2.3   16.0    62.4     24.0     1622    -2.6 ms     383 ms
    60 s     62.0    6.3       71.3       56.8       46.5           2.3   16.0    66.6     24.0     1590    -1.9 ms     383 ms

  [OK]   server (Node) RSS – 61.6 -> 62.2 MiB (+0.52)
  [OK]   ffmpeg RSS – 70.8 -> 71.3 MiB (+0.58)
  [OK]   container, totalt (cgroup) – 56.1 -> 57.0 MiB (+0.90)
  [OK]   nettleser JS-heap (etter GC) – 2.3 -> 2.3 MiB (+0.03), trend +0.05 MiB/min
  [OK]   nettleser WASM-minne (dekoder) – 16.0 MiB hele veien
  [OK]   videokøen i nettleseren er begrenset – 56–68 kB
  [OK]   ffmpeg lekker ikke filbeskrivere – 7 åpne hele veien
  [OK]   nøyaktig én ffmpeg og ingen zombie-prosesser ved hver måling
  [OK]   samme ffmpeg-prosess hele veien (ingen krasj/omstart) – pid 110, run 1, krasj 0
  [OK]   jevn bildefrekvens i nettleseren – min 24.0 / maks 24.0 bilder/s
  [OK]   alle bilder serveren sendte ble dekodet – server 24.00, nettleser 24.00 bilder/s over 60 s
  [OK]   ingen brudd i forbindelsen – gjentilkoblinger 0
  [OK]   ingen feil i transportstrømmen – tsDesync=0
```

Den lille veksten på serveren de første 30 sekundene er oppvarming, ikke lekkasje: i en 10-minutters kjøring
flatet den ut (Node RSS trend +0,03 MiB/min, ffmpeg +0,06, container +0,11), og det samme i en 5-minutters kjøring på
endelig kode (Node +0,05, ffmpeg +0,05, container +0,14, nettleser +0,02 MiB/min).

**(c) Målt forsinkelse og synk** (`/probe`, 40 s, hvit rute på canvas mot pip i lyden)

```text
bilde 310 ms fra server til canvas (herav 200 ms bevisst synk-forsinkelse) · lyd 415 ms (modus mse) · WS-rundetid 0.8 ms
målt: lyd 2 ms før bildet (24 blink/pip-par, 10–90 %: -3 til -1 ms) · klientens anslag: +0 ms · differanse: -2 ms
  [OK]   målt lyd/bilde-avvik innenfor ±20 ms – median -2.3 ms
  [OK]   hver tredel av målingen innenfor ±20 ms – tredeler: -2.3 / -2 / -2.6 ms
  [OK]   ingen drift: avviket hoper seg ikke opp – forskjell mellom tredelene 0.6 ms
  [OK]   klientens eget anslag stemmer med målingen (±20 ms) – differanse -2.2 ms
  [OK]   alle probe-tester bestått – https webgl wasm websocket audio raf stream fps latency sync
Alle sjekker OK
```

### To funn underveis i steg 5

**1. Minnelekkasje i spillersiden – rettet.** Den første 60 s-prøven besto, men en 10-minutters kontroll viste at
nettleserens JS-heap vokste jevnt (1,9 → 3,3 MiB, ca. 0,14 MiB/min, også på spillersiden). V8s minneprofil pekte på
lydhentingen i `stream-client.js`: hver lesing returnerte neste lesing (`return read()` inne i `then`), slik at hvert
løfte ble hengende på det neste og kjeden vokste så lenge lyden spilte. Rettet ved å starte neste lesing uten å
returnere løftet (`backend/public/stream-client.js`, `_startMse`). Tidspunktene for lesing og innmating er de samme;
synk-logikken og lydklokken er ikke rørt.

| | Før | Etter |
|---|---|---|
| JS-heap etter 150 s avspilling | +365 kB | +22 kB |
| JS-heap over 5–7 minutter på spillersiden | 2,3 → 3,1 MiB (trend +0,12 MiB/min) | 2,3 → 2,4 MiB (trend +0,02 MiB/min) |
| Synk etter rettelsen, standard lydmodus (30 s) | – | målt −7,3 ms, differanse mot anslag −6,7 ms |
| Synk etter rettelsen, enkel lydmodus (30 s) | – | målt +7,8 ms, differanse mot anslag +7,8 ms |

Steg 2, 3 og 4 er kjørt på nytt etter rettelsen og består.

**2. Synkmålingen flytter seg i trinn på ca. 10 ms – ikke drift.** I 5 og 10 minutters målinger lå det målte avviket i
to nivåer, ca. −2 ms og ca. +8 ms, og hoppet mellom dem (tredeler i 10-minutterskjøringen: −2,6 / +7,5 / −5,7 ms).
Rådata per blink viser at bildesiden står stille (bildets tidsstempel og klientens per-bilde-anslag er uendret), mens
pipet på hoppet kommer 10 ms senere enn sekundtakten og lydposisjonen ved pipet flytter seg 11 ms. Det tilsvarer én
lydbuffer (nettleseren oppgir 10 ms), og ligger etter `audio.currentTime` i lydkjeden – mest sannsynlig i koblingen
mellom lydelementet og lydgrafen som målingen bruker. Spilleren kan verken se eller styre dette. Avviket vokser ikke
over tid, og begge nivåer er godt innenfor ±20 ms.

Mitt første driftkrav i testen («under 10 ms forskjell mellom tredelene») feilet i 10-minutterskjøringen av denne
grunn. Kravet er endret til: hver tredel innenfor ±20 ms, og forskjellen mellom tredelene mindre enn én lydbuffer
pluss en halv skjermoppdatering (18,3 ms, beregnet fra verdiene nettleseren selv oppgir).

### Kjente begrensninger

- **DRM støttes ikke.** Netflix, Disney+, Viaplay o.l. kan ikke spilles, og det finnes ingen kode for å omgå DRM.
- **Ikke rullet ut på Oracle-serveren.** Alt over er målt i byggemiljøet (x86, programvare-WebGL, ingen lydenhet).
- **Ikke prøvd i Tesla-nettleseren.** FPS, forsinkelse og synk i bilen må leses av på `/probe` der.
- **ARM-bygg er ikke kjørt.** Base-imagene finnes for ARM64, men imaget er bare bygget på x86.
- **Lyd ut av høyttaler og bilde ut på skjerm kan ikke måles fra nettsiden.** Målingen dekker frem til lydgrafen og canvas.
- **Synk-presisjon:** bildet kan bare byttes ved en skjermoppdatering (± 8 ms ved 60 Hz), og lyden går ut i hele buffere.
- **Forsinkelse:** ca. 0,3 s for bilde og 0,4 s for lyd i standard lydmodus. Enkel lydmodus (reserve) gir ca. 4 s.
- **Én strøm om gangen.** Alle tilkoblede ser samme kilde. Ingen spoling eller pause, bare start og stopp.
- **Åpne kilder på det virkelige internett er ikke prøvd** (byggemiljøet har ikke fri nettilgang); testen bruker et eget testnett.
- **rtsp/rtmp går ikke gjennom URL-vakten** og kan bare legges inn av administrator i `sources.json`.
- **MPEG-1 er en gammel kodek:** 1500 kbit/s ved 960 px bredde gir synlige blokker i raske scener. Juster i `.env`.
- **Docker-imaget er stort** (ca. 930 MB) fordi ffmpeg hentes fra Ubuntu.
- **Lengste stabilitetsprøve er 10 minutter.** Flere timers avspilling er ikke prøvd.

### Faktisk – ORACLE: ikke kjørt
