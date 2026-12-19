/**
 * Webhook signatures: `S360-Signature: t=<unix>,v1=<hex>[,v1=<hex>]`.
 *
 * Expected = hex HMAC-SHA256(secret, `t + "." + rawBody`). A message is valid
 * when any `v1` matches (constant-time) and `|now - t| ≤ tolerance`. During a
 * secret rotation the header carries two `v1` values; all are kept.
 *
 * @module seller360-site/signature
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

import { SignatureError } from './errors.js';

/** The header name Seller 360 signs webhooks with. */
export const SIGNATURE_HEADER = 'S360-Signature';

/** Default tolerance between the header's `t` and now, in seconds. */
export const DEFAULT_TOLERANCE = 300;

/**
 * @param {string|Uint8Array} rawBody
 * @returns {Buffer}
 */
function toBytes(rawBody) {
  if (typeof rawBody === 'string') return Buffer.from(rawBody, 'utf8');
  if (rawBody instanceof Uint8Array) return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  throw new TypeError(
    'seller360: the webhook body must be the raw bytes (Buffer) or text exactly as received, '
    + 'not a parsed object. In Express use express.raw({ type: "application/json" }) on this route.',
  );
}

/**
 * Hex HMAC-SHA256 of `"<timestamp>." + rawBody` with `secret`.
 * @param {string} secret
 * @param {number|string} timestamp Unix seconds.
 * @param {string|Uint8Array} rawBody
 * @returns {string}
 */
export function computeSignature(secret, timestamp, rawBody) {
  return createHmac('sha256', secret)
    .update(`${timestamp}.`, 'utf8')
    .update(toBytes(rawBody))
    .digest('hex');
}

/**
 * Parse an `S360-Signature` value into its timestamp and every `v1` signature.
 * @param {string} value
 * @returns {{timestamp: number, signatures: string[]}}
 * @throws {SignatureError}
 */
export function parseSignatureHeader(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new SignatureError('Missing S360-Signature header.');
  let timestamp = null;
  const signatures = [];
  for (const part of value.split(',')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    const item = part.slice(at + 1).trim();
    if (name === 't' && /^\d+$/.test(item)) timestamp = Number(item);
    else if (name === 'v1' && item) signatures.push(item.toLowerCase());
  }
  if (timestamp === null || signatures.length === 0) throw new SignatureError('Malformed S360-Signature header.');
  return { timestamp, signatures };
}

/**
 * Verify a webhook. Returns `true` or throws {@link SignatureError}.
 *
 * @param {string|Uint8Array} rawBody The body exactly as received.
 * @param {string} header The `S360-Signature` header value.
 * @param {string|string[]} secret The webhook secret (an array accepts any of several).
 * @param {{tolerance?: number, now?: number}} [options] `now` in unix seconds (tests).
 * @returns {true}
 * @throws {SignatureError}
 */
export function verifySignature(rawBody, header, secret, options = {}) {
  const secrets = (Array.isArray(secret) ? secret : [secret]).filter((s) => typeof s === 'string' && s !== '');
  if (secrets.length === 0) throw new SignatureError('No webhook secret configured.');
  const { timestamp, signatures } = parseSignatureHeader(header);
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > tolerance) throw new SignatureError('Webhook timestamp is outside the tolerance.');
  for (const s of secrets) {
    const expected = Buffer.from(computeSignature(s, timestamp, rawBody), 'utf8');
    for (const given of signatures) {
      const candidate = Buffer.from(given, 'utf8');
      if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) return true;
    }
  }
  throw new SignatureError('Webhook signature does not match.');
}
