import { timingSafeEqual } from 'node:crypto'

export const pairingCodeDecisions = Object.freeze({
  authDisabled: 'auth-disabled',
  notSubmitted: 'not-submitted',
  rateLimited: 'rate-limited',
  accepted: 'accepted',
  rejected: 'rejected',
})

export function normalizeEnvValue(value) {
  return String(value || '').trim().toLowerCase()
}

export function isTruthyEnv(value) {
  return ['1', 'true', 'yes', 'on'].includes(normalizeEnvValue(value))
}

export function shouldRequireTokenAuth(env) {
  return !isTruthyEnv(env.WINBRIDGE_AUTH_DISABLED)
}

export function isSixDigitPairingCode(value) {
  return /^\d{6}$/.test(String(value || '').trim())
}

export function formatPairingCode(value) {
  if (!Number.isInteger(value) || value < 0 || value > 999999) {
    throw new Error('Pairing code source must be an integer between 0 and 999999')
  }
  return String(value).padStart(6, '0')
}

export function secureMatches(expectedValue, providedValue) {
  const expected = Buffer.from(String(expectedValue || ''))
  const provided = Buffer.from(String(providedValue || ''))
  return expected.length > 0 && expected.length === provided.length && timingSafeEqual(expected, provided)
}

export function resolveCredentialAuthorization({
  authRequired,
  expectedToken,
  headerToken,
  bearerToken,
  queryToken,
  cookieToken,
}) {
  if (!authRequired) return true
  return [headerToken, bearerToken, queryToken, cookieToken].some((candidate) =>
    secureMatches(expectedToken, candidate),
  )
}

export function resolvePairingCodeDecision({ authRequired, hasCode, codeMatches, rateLimited }) {
  if (!authRequired) return pairingCodeDecisions.authDisabled
  if (!hasCode) return pairingCodeDecisions.notSubmitted
  if (rateLimited) return pairingCodeDecisions.rateLimited
  return codeMatches ? pairingCodeDecisions.accepted : pairingCodeDecisions.rejected
}
