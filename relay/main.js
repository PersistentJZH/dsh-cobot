import { createRelay } from './server.js'
import { isIPv4 } from 'node:net'

function validateDomain(domain) {
  if (isIPv4(domain) && !/^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01])|2(?:2[4-9]|[3-5]\d))\./.test(domain)) return
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
  const dnsName = new RegExp('^(?:' + label + '\\.)+[a-z]{2,63}$', 'i')
  const reserved = /(?:^|\.)(?:localhost|local|test|invalid|example|example\.(?:net|org|com))$/i
  if (!domain || domain.length > 253 || !dnsName.test(domain) || reserved.test(domain)) {
    throw new Error('Set COBOT_DOMAIN to a public DNS name or IPv4 address without scheme, port or path')
  }
}

try {
  validateDomain(process.env.COBOT_DOMAIN)
  const server = createRelay({
    token: process.env.COBOT_RELAY_TOKEN,
    webOrigin: process.env.COBOT_WEB_ORIGIN,
    nativeOrigin: 'https://' + process.env.COBOT_DOMAIN.toLowerCase(),
  })
  const address = process.env.COBOT_RELAY_BIND === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'
  server.on('error', () => {
    console.error('Relay listener failed')
    process.exitCode = 1
    server.close()
  })
  server.listen(8787, address)
  const stop = () => server.close()
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
