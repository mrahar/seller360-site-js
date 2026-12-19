/**
 * The transport: the one place the library touches the network.
 *
 * A transport is any object with `send(request) → Promise<response>`. Tests
 * pass a fake one; production uses {@link FetchTransport} (global `fetch`).
 *
 * @module seller360-site/transport
 */

/**
 * @typedef {object} TransportRequest
 * @property {string} method   HTTP method (`GET`, `POST`, `PUT`).
 * @property {string} url      Absolute URL, query string included.
 * @property {Record<string, string>} headers Request headers.
 * @property {string|null} body JSON text, or `null` when there is no body.
 * @property {number} timeout  Seconds before the request is aborted.
 */

/**
 * @typedef {object} TransportResponse
 * @property {number} status   HTTP status.
 * @property {Record<string, string>} headers Response headers (names in lower case).
 * @property {string} body     Raw response text.
 */

/**
 * @typedef {object} Transport
 * @property {(request: TransportRequest) => Promise<TransportResponse>} send
 *   Send one request. Throw (any error) on a network failure or timeout; the
 *   client treats a throw as retryable.
 */

/** The default transport, built on Node's global `fetch` with an `AbortController` timeout. */
export class FetchTransport {
  /**
   * @param {{fetch?: typeof fetch}} [options] `fetch` replaces the global one (for proxies or tests).
   */
  constructor(options = {}) {
    const impl = options.fetch ?? globalThis.fetch;
    if (typeof impl !== 'function') {
      throw new Error('seller360: global fetch is not available; use Node.js 18 or newer, or pass a transport.');
    }
    /** @private */
    this._fetch = impl;
  }

  /**
   * @param {TransportRequest} request
   * @returns {Promise<TransportResponse>}
   */
  async send(request) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(0, request.timeout) * 1000);
    try {
      const res = await this._fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body ?? undefined,
        signal: controller.signal,
      });
      const body = await res.text();
      /** @type {Record<string, string>} */
      const headers = {};
      res.headers.forEach((value, name) => { headers[name.toLowerCase()] = value; });
      return { status: res.status, headers, body };
    } finally {
      clearTimeout(timer);
    }
  }
}
