#!/bin/sh
# Admin-only, local to the deployment directory. Never source .env and never
# pass a secret on the command line, print it, or create a plaintext backup.
set -eu
cd "$(dirname "$0")"
umask 077
unset COBOT_RELAY_TOKEN
fail() { echo "$1" >&2; exit 1; }
case "$*" in
  status|rotate|'rotate --config-only') ;;
  *) fail 'Usage: sh token.sh status | rotate [--config-only]' ;;
esac
[ -f .env ] && [ ! -L .env ] &&
  [ -n "$(find .env -type f -user "$(id -un)" -perm 600 -links 1 -print)" ] ||
  fail 'Expected a private, owned, regular .env file with mode 600.'
mkdir .env.rotate.lock 2>/dev/null || fail 'Another token operation may be in progress.'
tmp=
cleanup() { if [ -n "$tmp" ]; then rm -f "$tmp"; fi; rmdir .env.rotate.lock; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
check() {
  [ "$(grep -Ec '^[[:space:]]*(export[[:space:]]+)?COBOT_RELAY_TOKEN[[:space:]]*=' "$1")" = 1 ] &&
    grep -Eq '^COBOT_RELAY_TOKEN=[0-9a-f]{64}$' "$1" ||
    fail 'Expected one COBOT_RELAY_TOKEN entry in canonical format.'
}
status() {
  id=$(sed -n 's/^COBOT_RELAY_TOKEN=//p' .env | tr -d '\n' | openssl dgst -sha256 -binary | od -An -tx1 -N6 | tr -d ' \n')
  [ "${#id}" = 12 ] || fail 'Could not read token ID.'
  printf 'Configured token ID  %s\n' "$id"
}
check .env
if [ "$1" = status ]; then status; exit 0; fi
if [ "$#" = 1 ]; then
  docker compose config --quiet >/dev/null 2>&1 || fail 'Check Compose configuration before rotating. No change made.'
fi
tmp=$(mktemp .env.rotate.XXXXXXXX)
openssl rand -hex 32 | awk '
  NR==1 {token=$0; next}
  /^COBOT_RELAY_TOKEN=/ {$0="COBOT_RELAY_TOKEN=" token}
  {print}
' - .env > "$tmp"
check "$tmp"
mv -f "$tmp" .env
tmp=
status
if [ "$#" = 1 ]; then
  docker compose up -d --no-deps --force-recreate --wait relay >/dev/null 2>&1 ||
    fail 'New token saved. Restart was not confirmed. Stop the old relay and restart with the new .env before reconnecting.'
  echo 'Relay recreated. Update the desktop token before reconnecting.'
else
  echo 'Configuration updated only. Restart the relay to retire the old token.'
fi
