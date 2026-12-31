#!/usr/bin/env bash
# Steg 1 – kartlegging av Oracle-serveren. Skriptet ENDRER INGENTING; det bare leser og rapporterer.
# Bruk:  bash scripts/01-preflight.sh [domene]
set -u
DOMAIN="${1:-}"
if [ -z "$DOMAIN" ] && [ -f "$(dirname "$0")/../.env" ]; then
  DOMAIN="$(grep -E '^DOMAIN=' "$(dirname "$0")/../.env" | tail -1 | cut -d= -f2-)"
fi
ok()   { printf '  [OK]    %s\n' "$*"; }
warn() { printf '  [OBS]   %s\n' "$*"; WARN=$((WARN+1)); }
bad()  { printf '  [FEIL]  %s\n' "$*"; FAIL=$((FAIL+1)); }
WARN=0; FAIL=0
SUDO=""; [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null && SUDO="sudo -n"

echo "== 1. OS og maskinvare =="
. /etc/os-release 2>/dev/null && echo "  OS:      ${PRETTY_NAME:-ukjent}"
echo "  Kjerne:  $(uname -r)   Arkitektur: $(uname -m)"
echo "  CPU:     $(nproc) kjerner"
awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} END{printf "  RAM:     %.1f GiB totalt, %.1f GiB ledig\n", t/1048576, a/1048576}' /proc/meminfo
df -h / | awk 'NR==2{printf "  Disk /:  %s ledig av %s\n", $4, $2}'
case "$(uname -m)" in aarch64|arm64) ok "ARM64 – base-images (ubuntu, node, caddy) finnes for arm64";; x86_64) ok "x86_64";; *) warn "Uvanlig arkitektur: $(uname -m)";; esac
MEM_AVAIL_MB=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
[ "$MEM_AVAIL_MB" -ge 1024 ] && ok "Nok ledig RAM (${MEM_AVAIL_MB} MiB; tjenesten bruker ca. 150–300 MiB)" || warn "Lite ledig RAM (${MEM_AVAIL_MB} MiB)"

echo "== 2. Docker =="
if command -v docker >/dev/null; then
  echo "  $(docker --version)"
  if docker compose version >/dev/null 2>&1; then echo "  $(docker compose version)"; ok "Docker Compose v2-plugin finnes"
  else bad "Mangler 'docker compose' (v2-plugin). Installer: sudo apt-get install docker-compose-plugin"; fi
  if command -v systemctl >/dev/null; then
    ST="$(systemctl is-active docker 2>/dev/null)"; EN="$(systemctl is-enabled docker 2>/dev/null)"
    if [ "$ST" = "active" ]; then ok "docker.service: active (enabled ved boot: $EN)"
    elif docker info >/dev/null 2>&1; then warn "docker.service er ikke styrt av systemd her ('${ST:-ukjent}'), men daemonen kjører"
    else bad "docker.service er '${ST:-ukjent}' – start: sudo systemctl enable --now docker"; fi
  fi
  if docker info >/dev/null 2>&1; then ok "Docker-daemon svarer (server $(docker info --format '{{.ServerVersion}}'), $(docker ps -q | wc -l) kjørende containere)"
  else bad "Får ikke kontakt med Docker-daemon (er brukeren i 'docker'-gruppen? prøv sudo)"; fi
else
  bad "Docker er ikke installert. Se https://docs.docker.com/engine/install/ubuntu/"
fi

echo "== 3. Porter 80/443 på verten =="
# Lytter noe på porten? Bruker ss når det finnes, ellers Dockers egen oversikt over publiserte porter.
listening() {
  if command -v ss >/dev/null; then
    $SUDO ss -ltnpH "sport = :$1" 2>/dev/null | awk '{print $NF}' | head -1 | grep . \
      || ss -ltnH "sport = :$1" 2>/dev/null | awk '{print "ukjent prosess (kjør med sudo for navn)"}' | head -1 | grep .
  else
    docker ps --filter "publish=$1" --format 'containeren {{.Names}}' 2>/dev/null | head -1 | grep .
  fi
}
command -v ss >/dev/null || warn "ss (iproute2) mangler – ser bare porter som Docker har publisert"
for P in 80 443; do
  L="$(listening "$P")"
  if [ -z "$L" ]; then ok "Port $P er ledig"
  else warn "Port $P er allerede i bruk: $L"; USED=1; fi
done
APP_PORT="$(grep -E '^APP_PORT=' "$(dirname "$0")/../.env" 2>/dev/null | tail -1 | cut -d= -f2-)"; APP_PORT="${APP_PORT:-8080}"
if [ -z "$(listening "$APP_PORT")" ]; then ok "Port $APP_PORT (kun 127.0.0.1, for /health) er ledig"
else PS="$(docker ps --filter "publish=$APP_PORT" --format '{{.Names}}' 2>/dev/null | head -1)"
  if [ "${PS#tesla-stream}" != "$PS" ]; then ok "Port $APP_PORT brukes av tesla-stream selv ($PS)"
  else warn "Port $APP_PORT er opptatt${PS:+ av containeren $PS} – sett en annen APP_PORT i .env"; fi
fi
if [ "${USED:-0}" = 1 ]; then
  PROXY="$(docker ps --filter publish=443 --format '{{.Names}}' 2>/dev/null | head -1)"
  if [ -n "$PROXY" ] && [ "${PROXY#tesla-stream}" != "$PROXY" ]; then
    echo "          -> Det er tesla-streams egen Caddy-container ($PROXY). Ingen konflikt."
  elif [ -n "$PROXY" ]; then
    NETS="$(docker inspect "$PROXY" --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' 2>/dev/null)"
    echo "          -> Port 80/443 eies av Docker-containeren «$PROXY» ($(docker inspect "$PROXY" --format '{{.Config.Image}}' 2>/dev/null)), nett: ${NETS:-ukjent}"
    echo "             IKKE start den medfølgende Caddy-containeren. Bruk den eksisterende proxyen:"
    echo "               .env:  COMPOSE_PROFILES=    COMPOSE_FILE=docker-compose.yml:proxy/compose.eksisterende-proxy.yml"
    echo "                      PROXY_NETWORK=<ett av nettene over>"
    echo "               og legg blokken fra proxy/Caddyfile.blokk.example inn i proxyens konfigurasjon."
  else
    echo "          -> Serveren har alt en webserver/proxy direkte på verten. Sett COMPOSE_PROFILES= (tom) i .env"
    echo "             og bruk proxy/nginx-site.conf.example (eller tilsvarende) mot 127.0.0.1:$APP_PORT."
  fi
fi

echo "== 4. Vertsbrannmur (iptables / ufw) =="
if command -v iptables >/dev/null; then
  RULES="$($SUDO iptables -S INPUT 2>/dev/null)"
  if [ -z "$RULES" ]; then warn "Kunne ikke lese iptables (kjør skriptet med sudo for denne sjekken)"
  else
    echo "$RULES" | sed 's/^/    /' | head -20
    POLICY="$(echo "$RULES" | awk '/^-P INPUT/{print $3}')"
    HASREJ="$(echo "$RULES" | grep -cE -- '-j (REJECT|DROP)')"
    # ufw legger reglene sine i egne kjeder, ikke direkte i INPUT.
    UFWRULES="$($SUDO iptables -S ufw-user-input 2>/dev/null)"
    for P in 80 443; do
      if echo "$RULES" | grep -qE -- "--dports? ([0-9,]*,)?$P(,|\\b).*-j ACCEPT"; then ok "iptables INPUT slipper inn tcp/$P"
      elif echo "$UFWRULES" | grep -qE -- "-p tcp .*--dports? ([0-9,]*,)?$P(,|\\b).*-j ACCEPT"; then ok "ufw slipper inn tcp/$P"
      elif [ "$POLICY" = "ACCEPT" ] && [ "$HASREJ" = 0 ]; then ok "iptables INPUT er åpen (policy ACCEPT) – tcp/$P slipper inn"
      else warn "Ingen ACCEPT-regel for tcp/$P i INPUT. Docker-publiserte porter går utenom INPUT (via DNAT/FORWARD),"
           echo "          men bruker du proxy direkte på verten må regelen legges inn (se docs/DEPLOY.md, avsnitt Brannmur)."; fi
    done
  fi
fi
command -v ufw >/dev/null && echo "  ufw: $($SUDO ufw status 2>/dev/null | head -1)"

echo "== 5. Offentlig IP, DNS og Oracle Security List =="
PUBIP="$(curl -s -m 4 -H 'Authorization: Bearer Oracle' http://169.254.169.254/opc/v2/vnics/ 2>/dev/null | grep -oE '"publicIp" *: *"[0-9.]+"' | grep -oE '[0-9.]+' | head -1)"
[ -z "$PUBIP" ] && PUBIP="$(curl -s -m 5 https://api.ipify.org 2>/dev/null)"
echo "  Offentlig IP: ${PUBIP:-ukjent}"
if [ "$DOMAIN" = "localhost" ]; then
  ok "DOMAIN=localhost (lokal test med selvsignert sertifikat – DNS-sjekk hoppes over)"
elif [ -n "$DOMAIN" ] && [ "$DOMAIN" != "stream.example.com" ]; then
  DNSIP="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1; exit}')"
  echo "  $DOMAIN -> ${DNSIP:-(løses ikke)}"
  if [ -n "$DNSIP" ] && [ "$DNSIP" = "$PUBIP" ]; then ok "DNS peker til denne serveren"
  else bad "DNS for $DOMAIN peker ikke til $PUBIP – Let's Encrypt vil feile til dette er rettet"; fi
else
  warn "DOMAIN er ikke satt – oppgi domene som argument eller i .env"
fi
cat <<'TXT'
  Oracle Security List / NSG kan IKKE sjekkes fra innsiden av VM-en. Avklar slik:
    OCI Console -> Networking -> VCN -> Subnet -> Security List -> Ingress Rules:
      Source 0.0.0.0/0, TCP, Destination Port 80
      Source 0.0.0.0/0, TCP, Destination Port 443
    Test UTENFRA (f.eks. fra mobilnett) etter oppstart:
      curl -sI http://<domene>/   (forvent 308 -> https)      curl -sI https://<domene>/health   (forvent 200)
TXT

echo
echo "== Oppsummering: $FAIL feil, $WARN obs =="
[ "$FAIL" -eq 0 ] && echo "Klar for neste steg (se eventuelle [OBS] over)." || echo "Rett [FEIL] over før du går videre."
exit "$FAIL"
