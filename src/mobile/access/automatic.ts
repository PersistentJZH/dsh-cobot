import { createPrivateKey, generateKeyPair, randomBytes, X509Certificate } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import forge from '#cobot-forge'
import { directory, readText, writeText } from '../../state.ts'
import { lanAddresses, prepareLanPem } from './lan.ts'

const day = 86_400_000
const generate = promisify(generateKeyPair)
const { asn1, pki } = forge

// RFC 5280 §4.2.1.10. Apply critical name constraints to the *intermediate*,
// since platforms may skip constraints on a manually trusted root. Restrict
// DNS names to a reserved suffix, and IP addresses to the three LAN ranges.
function constraints() {
  const subtree = (type: number, value: string) => asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
    asn1.create(asn1.Class.CONTEXT_SPECIFIC, type, false, value),
  ])
  const ip = (...octets: number[]) => subtree(7, String.fromCharCode(...octets))
  const permitted = asn1.create(asn1.Class.CONTEXT_SPECIFIC, 0, true, [
    subtree(2, 'cobot.invalid'),
    ip(10, 0, 0, 0, 255, 0, 0, 0),
    ip(172, 16, 0, 0, 255, 240, 0, 0),
    ip(192, 168, 0, 0, 255, 255, 0, 0),
  ])
  return { id: '2.5.29.30', critical: true,
    value: asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [permitted]) }
}

async function keys() {
  const pair = await generate('rsa', { modulusLength: 2048 })
  return {
    publicKey: pki.publicKeyFromPem(pair.publicKey.export({ format: 'pem', type: 'spki' }).toString()),
    pem: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  }
}

type Issuer = { certificate: forge.pki.Certificate; pem: string }

function issue(pair: Awaited<ReturnType<typeof keys>>, name: string, until: number, issuer?: Issuer, ip?: string) {
  const cert = pki.createCertificate()
  cert.publicKey = pair.publicKey
  cert.serialNumber = '01' + randomBytes(16).toString('hex')
  cert.validity.notBefore = new Date(Date.now() - 5 * 60_000)
  cert.validity.notAfter = new Date(until)
  cert.setSubject([{ name: 'commonName', value: name }])
  cert.setIssuer((issuer?.certificate ?? cert).subject.attributes)
  cert.setExtensions([
    { name: 'subjectKeyIdentifier' },
    { name: 'authorityKeyIdentifier', keyIdentifier: (issuer?.certificate ?? cert).generateSubjectKeyIdentifier().getBytes() },
    ...(ip ? [
      { name: 'basicConstraints', critical: true, cA: false },
      { name: 'keyUsage', critical: true, digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [{ type: 7, ip }] },
    ] : [
      { name: 'basicConstraints', critical: true, cA: true, pathLenConstraint: issuer ? 0 : 1 },
      { name: 'keyUsage', critical: true, keyCertSign: true, cRLSign: true },
      ...(issuer ? [constraints(), { name: 'extKeyUsage', serverAuth: true }] : []),
    ]),
  ])
  cert.sign(pki.privateKeyFromPem(issuer?.pem ?? pair.pem), forge.md.sha256.create())
  return cert
}

async function createAuthority() {
  const [root, signing] = await Promise.all([keys(), keys()])
  const id = randomBytes(5).toString('hex').toUpperCase()
  const expires = Date.now() + 3 * 365 * day
  const certificate = issue(root, 'CoBot LAN ' + id, expires)
  const intermediate = issue(signing, 'CoBot LAN TLS ' + id, expires, { certificate, pem: root.pem })
  // The unrestricted root signing key is never saved. Only the constrained
  // issuer can be reused when DHCP assigns this computer a different IP.
  return JSON.stringify({ root: pki.certificateToPem(certificate),
    issuer: pki.certificateToPem(intermediate), pem: signing.pem })
}

function readAuthority(path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return
  if (!file.isFile() || file.nlink !== 1 || file.size > 32 * 1024 ||
      (process.platform !== 'win32' && (file.uid !== process.getuid?.() || file.mode & 0o077))) throw Error()
  const saved = JSON.parse(readText(path)!)
  const root = new X509Certificate(saved.root)
  const issuer = new X509Certificate(saved.issuer)
  const now = Date.now()
  if (!root.ca || !issuer.ca || !root.verify(root.publicKey) || !issuer.checkIssued(root) ||
      !issuer.verify(root.publicKey) || !issuer.checkPrivateKey(createPrivateKey(saved.pem)) ||
      +root.validFromDate > now || +issuer.validFromDate > now) throw Error()
  if (Math.min(+root.validToDate, +issuer.validToDate) <= now) return
  const certificate = pki.certificateFromPem(issuer.toString())
  const scope = certificate.extensions.find(ext => ext.id === '2.5.29.30')
  if (!scope?.critical || scope.value !== asn1.toDer(constraints().value).getBytes()) throw Error()
  return { root, issuer, signing: { certificate, pem: saved.pem as string } }
}

async function authority(base: string) {
  const folder = directory(base, 'mobile-lan')
  const info = lstatSync(folder)
  if (process.platform !== 'win32' && (info.uid !== process.getuid?.() || info.mode & 0o077)) throw Error()
  const path = join(folder, 'issuer.json')
  const current = readAuthority(path)
  if (current) return current
  const contents = await createAuthority()
  // A concurrent first start may have finished while generating keys.
  const ready = readAuthority(path)
  if (ready) return ready
  writeText(path, contents)
  return readAuthority(path)!
}

export async function prepareAutomatic(base: string, address: string) {
  if (!lanAddresses().includes(address)) throw Error('lan_address')
  try {
    const [ca, pair] = await Promise.all([authority(base), keys()])
    const until = Math.min(+ca.root.validToDate, +ca.issuer.validToDate, Date.now() + 30 * day)
    // Some verifiers check the common name against DNS constraints even
    // when the only subjectAltName is an IP address.
    const leaf = issue(pair, 'device.cobot.invalid', until, ca.signing, address)
    const cert = Buffer.from(pki.certificateToPem(leaf) + ca.issuer.toString() + '\n')
    return { ...prepareLanPem(address, cert, Buffer.from(pair.pem)), root: ca.root }
  } catch {
    throw Error('lan_automatic')
  }
}
