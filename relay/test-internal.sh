#!/bin/sh
# Verify an idle, isolated deployment. Never trust the test CA outside this one-off client.
set -eu
cd "$(dirname "$0")"
[ -f verify.mjs ] || { echo 'Run this from the extracted relay bundle.' >&2; exit 1; }
stack() { docker compose -f compose.yaml -f compose.internal.yaml "$@"; }
# Validate the *public* TLS profile without contacting a CA or opening a port.
site=$(sed -n 's/^COBOT_DOMAIN=//p' .env)
mode=$(sed -n 's/^COBOT_TLS_MODE=//p' .env)
stack exec -T -e COBOT_DOMAIN="$site" -e COBOT_TLS_MODE="${mode:-domain}" caddy \
  caddy validate --config /etc/caddy/Caddyfile
umask 077
ca=$(mktemp)
trap 'rm -f "$ca"' EXIT
stack exec -T caddy cat /data/caddy/pki/authorities/local/root.crt > "$ca"
# The public CA certificate must be readable by the unprivileged test container.
chmod 644 "$ca"
probe() {
  stack run --rm --no-deps -T -v "$ca:/tmp/cobot-ca.crt:ro" \
    -v "$PWD/verify.mjs:/tmp/verify.mjs:ro" \
    -e NODE_EXTRA_CA_CERTS=/tmp/cobot-ca.crt -e COBOT_RELAY_URL=wss://relay.cobot.internal/v1/link \
    --entrypoint node relay "$@"
}
probe --input-type=module <<'JS'
import assert from 'node:assert/strict'
const url = 'https://relay.cobot.internal'
const health = await fetch(url + '/healthz')
assert.equal(health.status, 200)
assert.equal(await health.text(), 'ok\n')
for (const name of ['', 'index.html', 'app.js', 'app.css', 'icon.png', 'manifest.webmanifest', 'unsupported']) {
  assert.equal((await fetch(url + '/' + name)).status, 404, name)
}
console.log('PASS HTTPS, verified test CA, health, no static web routes')
JS
sed -n 's/^COBOT_RELAY_TOKEN=//p' .env | probe /tmp/verify.mjs
