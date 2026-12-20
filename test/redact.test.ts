import assert from 'node:assert/strict'
import { test } from 'node:test'
import { redact, redactJson } from '../src/redact.ts'

test('token counts remain searchable alongside Chinese punctuation and sensitive fields', () => {
  const input = '摘要上限 max_tokens: 2500，正常返回 completion_tokens=123，预算 tokenBudget: 9000，环境是本地。'
  assert.equal(redact(input), input)
  assert.equal(redact('access_token: 123，max_tokens: 2500；tokenBudget=hidden。'),
    'access_token: [REDACTED]，max_tokens: 2500；tokenBudget=[REDACTED]。')
  assert.deepEqual(JSON.parse(redactJson({ token: 123, max_tokens: 2500, tokenBudget: 'abc', access_token: 9 })),
    { token: '[REDACTED]', max_tokens: 2500, tokenBudget: '[REDACTED]', access_token: '[REDACTED]' })
})

test('redacts credentials in environment files, configuration, JSON and headers', () => {
  const cases = [
    ['DB_PASSWORD=hunter2hunter2', 'hunter2hunter2'],
    ['MYSQL_ROOT_PASSWORD: s3cr3tValue99', 's3cr3tValue99'],
    ['JWT_SECRET=abcdef0123456789abcdef', 'abcdef0123456789abcdef'],
    ['CLIENT_SECRET=abcdef0123456789abcdef', 'abcdef0123456789abcdef'],
    ['AWS_SECRET_ACCESS_KEY=' + 'a'.repeat(40), 'a'.repeat(40)],
    ["SECRET_KEY = 'django-insecure-abc123xyz'", 'django-insecure-abc123xyz'],
    ['OPENAI_API_KEY=notaprefix-abcdef0123456789', 'notaprefix-abcdef0123456789'],
    ['export GITHUB_TOKEN=plainvalue0123456789', 'plainvalue0123456789'],
    ['dbPassword: "hunter2hunter2"', 'hunter2hunter2'],
    ['"clientSecret": "abcdef0123456789"', 'abcdef0123456789'],
    ['password: hunter2', 'hunter2'],
    ['Authorization: Bearer ' + 'x'.repeat(26), 'x'.repeat(26)],
    ['--password "one two three"', 'one two three'],
    ['apiKey2="abc\\"def"', 'abc\\"def'],
    [JSON.stringify({ command: 'export DB_PASSWORD="s3cr3t Value"' }), 's3cr3t Value'],
    [JSON.stringify({ command: '{"clientSecret":"inside_value"}' }), 'inside_value'],
    ['PASSWORD=string-secret12', 'string-secret12'],
    ['DB_PASSWORD=$' + '{VAR:-knownSecret}', 'knownSecret'],
    ['https://name:example@host/path?access_token=123abc456', '123abc456'],
  ]
  for (const [text, secret] of cases) {
    const result = redact(text)
    assert.ok(!result.includes(secret), text)
    assert.ok(result.includes('[REDACTED]'), text)
    assert.equal(redact(result), result)
  }
  assert.equal(redact('https://name:example@host/path?user=a@b.com'), 'https://[REDACTED]@host/path?user=a@b.com')
  assert.equal(
    redact('DB_PASSWORD=hunter2\nUSER=dev\nTOKEN=12345678'),
    'DB_PASSWORD=[REDACTED]\nUSER=dev\nTOKEN=[REDACTED]'
  )
})

test('does not turn expressions, type annotations or query-string mailboxes into credentials', () => {
  for (const text of [
    'const token = getToken()',
    'function login(password: string, token: string) {}',
    'const password = settings.dbPassword',
    'const token = sourceToken',
    'if (token === "ok") accept()',
    'const apiKey = process.env.API_KEY',
    'DB_PASSWORD=$MYSQL_ROOT_PASSWORD',
    'CLIENT_SECRET=$' + '{GITHUB_TOKEN}',
    'https://api.example.com?user=a@b.com',
    'https://api.example.com/path#contact=a@b.com',
    'password: string | undefined',
  ])
    assert.equal(redact(text), text)
})
