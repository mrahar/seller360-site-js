/**
 * Seller 360 site channel SDK for Node.js (server-side only).
 *
 * - {@link Client}: the core client and one method per API operation.
 * - {@link Site}: the integration helper (callbacks, webhooks, recovery, order and
 *   product commands).
 * - Stores, webhook signatures, money conversion and typed errors.
 *
 * @module seller360
 */

export { Client, OPERATIONS, USER_AGENT, VERSION, newIdempotencyKey } from './client.js';
export { Site } from './site.js';
export { FetchTransport } from './transport.js';
export { MemoryStore, FileStore, SEEN_LIMIT } from './stores.js';
export {
  SIGNATURE_HEADER,
  DEFAULT_TOLERANCE,
  computeSignature,
  parseSignatureHeader,
  verifySignature,
} from './signature.js';
export { toSiteCurrency, CURRENCY_DIVISORS } from './currency.js';
export {
  Seller360Error,
  ApiError,
  AuthenticationError,
  RateLimitError,
  ShortError,
  TransportError,
  ConnectionError,
  SignatureError,
  Refusal,
  ContentLimitError,
} from './errors.js';
