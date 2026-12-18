import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatPairingCode,
  isSixDigitPairingCode,
  pairingCodeDecisions,
  resolveCredentialAuthorization,
  resolvePairingCodeDecision,
  shouldRequireTokenAuth,
} from '../lib/auth.mjs'

test('token authentication is secure by default and has an explicit bypass', () => {
  assert.equal(shouldRequireTokenAuth({}), true)
  assert.equal(shouldRequireTokenAuth({ MACBRIDGE_AUTH_DISABLED: '1' }), false)
})

test('six-digit pairing codes preserve leading zeroes', () => {
  assert.equal(formatPairingCode(42), '000042')
  assert.equal(isSixDigitPairingCode('000042'), true)
  assert.equal(isSixDigitPairingCode('42'), false)
  assert.equal(isSixDigitPairingCode('12345x'), false)
})

test('strong credentials authorize through each supported transport', () => {
  const base = { authRequired: true, expectedToken: 'strong-token' }
  for (const source of ['headerToken', 'bearerToken', 'queryToken', 'cookieToken']) {
    assert.equal(resolveCredentialAuthorization({ ...base, [source]: 'strong-token' }), true, source)
  }
  assert.equal(resolveCredentialAuthorization({ ...base, headerToken: 'wrong' }), false)
  assert.equal(resolveCredentialAuthorization({ authRequired: false }), true)
})

test('pairing decisions cover every mutually exclusive outcome', () => {
  const cases = [
    [{ authRequired: false }, pairingCodeDecisions.authDisabled],
    [{ authRequired: true, hasCode: false }, pairingCodeDecisions.notSubmitted],
    [{ authRequired: true, hasCode: true, codeMatches: true, rateLimited: true }, pairingCodeDecisions.rateLimited],
    [{ authRequired: true, hasCode: true, codeMatches: true, rateLimited: false }, pairingCodeDecisions.accepted],
    [{ authRequired: true, hasCode: true, codeMatches: false, rateLimited: false }, pairingCodeDecisions.rejected],
  ]
  for (const [input, expected] of cases) {
    assert.equal(resolvePairingCodeDecision(input), expected)
  }
})
