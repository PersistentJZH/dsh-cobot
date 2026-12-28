#!/bin/sh
# Same validator in both archives. The web archive never receives a token.
set -eu
cd "$(dirname "$0")"
validate() {
  domain=$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')
  case "$domain" in
    ''|*[!a-z0-9.-]*|*.localhost|*.local|*.invalid|*.test|*.example|example.com|*.example.com|example.org|*.example.org|example.net|*.example.net)
      echo 'Use a public DNS name or public IPv4 address you control.' >&2
      exit 1 ;;
  esac
  mode=domain
  if printf '%s\n' "$domain" | grep -Eq '^[0-9.]+$'; then
    if ! printf '%s\n' "$domain" | awk -F. '
      NF != 4 {exit 1}
      {for (i=1;i<=4;i++) if ($i !~ /^(0|[1-9][0-9]?[0-9]?)$/ || $i>255) exit 1}
      $1==0 || $1==10 || $1==127 || $1>=224 || ($1==100 && $2>=64 && $2<=127) ||
      ($1==169 && $2==254) || ($1==172 && $2>=16 && $2<=31) ||
      ($1==192 && ($2==168 || ($2==0 && ($3==0 || $3==2)) || ($2==88 && $3==99))) ||
      ($1==198 && ($2==18 || $2==19 || ($2==51 && $3==100))) || ($1==203 && $2==0 && $3==113) {exit 1}'; then
      echo 'Enter a public IPv4 address in dotted decimal notation.' >&2
      exit 1
    fi
    mode=ip
  elif [ "${#domain}" -gt 253 ] || ! printf '%s\n' "$domain" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'; then
    echo 'Enter only the DNS name or public IPv4 address, without scheme, port or path.' >&2
    exit 1
  fi
}

if [ "$#" -gt 2 ]; then echo 'Expected this host and optionally its peer host.' >&2; exit 1; fi
peer=
if [ "$#" -eq 2 ]; then
  validate "$2"
  peer=$domain
fi
validate "${1:-}"
umask 077
set -C

if [ -f index.template.html ]; then
  [ -n "$peer" ] && [ ! -e main.js ] || { echo 'Run sh setup.sh WEB_HOST RELAY_HOST in the separate web bundle.' >&2; exit 1; }
  config=$(printf 'COBOT_DOMAIN=%s\nCOBOT_TLS_MODE=%s\nCOBOT_RELAY_HOST=%s' "$domain" "$mode" "$peer")
  if [ -L .env ] || { [ -e .env ] && [ "$(cat .env)" != "$config" ]; }; then
    echo 'Existing web configuration differs. Use a new directory to change hosts.' >&2
    exit 1
  fi
  [ -e .env ] || printf '%s\n' "$config" >.env
  # The HTML and the CSP are both issued by the trusted web host. Nothing
  # from the relay, query string or invitation can choose the WSS target.
  page=$(mktemp web/.index.XXXXXXXX)
  trap 'rm -f "$page"' EXIT
  # On an existing personal same-host deployment the owner must explicitly
  # trust the HTTPS publisher as well as the desktop. Never infer this from IP.
  trust=off
  if [ "${COBOT_DEVICE_TRUST:-}" = personal ] && [ "$domain" = "$peer" ]; then trust=personal; fi
  awk -v host="$peer" -v trust="$trust" '/<\/head>/ {
    print "  <meta name=\"cobot-relay\" content=\"wss://" host "/v1/link\">"
    if (trust == "personal") print "  <meta name=\"cobot-device-trust\" content=\"personal\">"
  } {print}' index.template.html >|"$page"
  grep -q 'name="cobot-relay"' "$page"
  chmod 644 "$page"
  mv -f "$page" web/index.html
  printf 'Phone URL  https://%s/\nRelay URL  wss://%s/v1/link\n' "$domain" "$peer"
  exit 0
fi

if [ -e .env ] || [ -L .env ]; then
  echo 'Existing .env left untouched. Review it before starting Compose.' >&2
  exit 1
fi
token=$(openssl rand -hex 32)
[ "${#token}" -eq 64 ]
printf 'COBOT_DOMAIN=%s\nCOBOT_TLS_MODE=%s\nCOBOT_RELAY_TOKEN=%s\n' "$domain" "$mode" "$token" >.env
if [ -n "$peer" ]; then
  printf 'COBOT_WEB_ORIGIN=https://%s\n' "$peer" >>.env
fi
printf 'Configuration saved to .env. Keep it private.\nDesktop URL  wss://%s/v1/link\n' "$domain"
