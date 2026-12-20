/**
 * Layer 1 and 2: the core client and one method per operation of `spec/site.yaml`.
 *
 * The client handles the key, idempotency keys, retries with backoff,
 * `Retry-After`, answer unwrapping and typed errors. Every network call goes
 * through `options.transport`.
 *
 * @module seller360-site/client
 */

import { randomUUID } from 'node:crypto';

import {
  ApiError,
  AuthenticationError,
  RateLimitError,
  ShortError,
  TransportError,
} from './errors.js';
import { FetchTransport } from './transport.js';

/** The library version, also sent in the User-Agent. */
export const VERSION = '0.2.0';

/** The User-Agent sent with every request. */
export const USER_AGENT = `seller360-site-js/${VERSION}`;

const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const RETRY_AFTER_CAP = 60;
const AVAILABILITY_PATH = '/v1/site/availability';

/**
 * A fresh random idempotency key (UUID4 as 32 hex characters).
 * @returns {string}
 */
export function newIdempotencyKey() {
  return randomUUID().replace(/-/g, '');
}

/** @param {number} ms */
function realSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Seconds from a `Retry-After` header (delta seconds or an HTTP date), or `null`.
 * @param {string|undefined} value
 * @returns {number|null}
 */
function parseRetryAfter(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text);
  const when = Date.parse(text);
  if (Number.isNaN(when)) return null;
  return Math.max(0, Math.ceil((when - Date.now()) / 1000));
}

/**
 * @param {Record<string, string>} headers
 * @param {string} name lower-case name
 */
function header(headers, name) {
  if (!headers) return undefined;
  if (name in headers) return headers[name];
  const found = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return found === undefined ? undefined : headers[found];
}

/** @param {string} value */
const seg = (value) => encodeURIComponent(String(value));

/**
 * @typedef {object} ClientOptions
 * @property {string} [baseUrl='https://api.seller360.ir'] API host.
 * @property {number} [timeout=15] Seconds per attempt.
 * @property {number} [maxRetries=3] Retries after the first attempt.
 * @property {import('./transport.js').Transport} [transport] Replaces {@link FetchTransport}.
 * @property {(ms: number) => Promise<void>} [sleep] Replaces the real sleep (tests).
 * @property {() => number} [random] Replaces `Math.random` for the backoff jitter (tests).
 */

/** The Seller 360 site channel API client (server-side only). */
export class Client {
  /**
   * @param {string} key The site connection key. Keep it on the server; never send it to a browser.
   * @param {ClientOptions} [options]
   */
  constructor(key, options = {}) {
    if (typeof process === 'undefined' || !process.versions) {
      throw new Error(
        'seller360: this library is server-side only. The site connection key must never reach a browser; '
        + 'call Seller 360 from your server.',
      );
    }
    if (typeof key !== 'string' || key.trim() === '') {
      throw new TypeError('seller360: a site connection key is required.');
    }
    /** @private */
    this._key = key.trim();
    /** @type {string} */
    this.baseUrl = String(options.baseUrl ?? 'https://api.seller360.ir').replace(/\/+$/, '');
    /** @type {number} */
    this.timeout = options.timeout ?? 15;
    /** @type {number} */
    this.maxRetries = options.maxRetries ?? 3;
    /** @type {import('./transport.js').Transport} */
    this.transport = options.transport ?? new FetchTransport();
    /** @private */
    this._sleep = options.sleep ?? realSleep;
    /** @private */
    this._random = options.random ?? Math.random;
  }

  // --- Layer 1: request ---------------------------------------------------------------

  /**
   * Send one API request and return its `data`.
   *
   * Writes (`POST`/`PUT`, except `POST /v1/site/availability`) carry an
   * `Idempotency-Key`: the given one, or a random one generated once and reused
   * on every retry. Network errors, timeouts and HTTP 429/502/503/504 are
   * retried (backoff 0.5 s, 1 s, 2 s plus up to 250 ms jitter; 429 waits
   * `Retry-After`, capped at 60 s).
   *
   * When the answer also carries `has_more` or `pager`, the result is
   * `{data, hasMore?, pager?}`; otherwise it is `data` itself.
   *
   * @param {string} method
   * @param {string} path  Path starting with `/v1/site/` (already encoded).
   * @param {Record<string, unknown>|null} [query]  `undefined`/`null` values are left out.
   * @param {unknown} [body] Sent as JSON when not `undefined`.
   * @param {string|null} [idempotencyKey]
   * @returns {Promise<any>}
   * @throws {ApiError|TransportError}
   */
  async request(method, path, query = null, body = undefined, idempotencyKey = null) {
    const verb = String(method).toUpperCase();
    const url = this._url(path, query);
    /** @type {Record<string, string>} */
    const headers = {
      Authorization: `Bearer ${this._key}`,
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    };
    const payload = body === undefined ? null : JSON.stringify(body);
    if (payload !== null) headers['Content-Type'] = 'application/json';
    const isWrite = (verb === 'POST' || verb === 'PUT') && path.split('?')[0] !== AVAILABILITY_PATH;
    if (isWrite) headers['Idempotency-Key'] = idempotencyKey || newIdempotencyKey();

    for (let attempt = 0; ; attempt += 1) {
      const last = attempt >= this.maxRetries;
      let res;
      try {
        res = await this.transport.send({ method: verb, url, headers: { ...headers }, body: payload, timeout: this.timeout });
      } catch (err) {
        if (last) throw new TransportError(`seller360: ${verb} ${path} failed: ${err?.message ?? err}`, { cause: err });
        await this._sleep(this._backoff(attempt));
        continue;
      }
      // A 409 with Retry-After is «idempotency_in_progress»: the same key is still running.
      const busy = res.status === 409 && header(res.headers, 'retry-after') != null;
      if ((RETRY_STATUSES.has(res.status) || busy) && !last) {
        const wait =
          res.status === 429 || busy ? parseRetryAfter(header(res.headers, 'retry-after')) : null;
        await this._sleep(wait === null ? this._backoff(attempt) : Math.min(wait, RETRY_AFTER_CAP) * 1000);
        continue;
      }
      return this._answer(verb, path, res);
    }
  }

  /** @private @param {number} attempt zero-based */
  _backoff(attempt) {
    return 500 * 2 ** attempt + Math.floor(this._random() * 250);
  }

  /** @private */
  _url(path, query) {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null) continue;
      params.append(name, typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
    }
    const text = params.toString();
    return this.baseUrl + path + (text ? `?${text}` : '');
  }

  /** @private */
  _answer(verb, path, res) {
    let json;
    try {
      json = JSON.parse(res.body);
    } catch (err) {
      throw new TransportError(`seller360: ${verb} ${path} answered HTTP ${res.status} without JSON.`, { cause: err, status: res.status });
    }
    const ok = res.status >= 200 && res.status < 300;
    if (ok && json && json.status === 'ok') {
      if (!('has_more' in json) && !('pager' in json)) return json.data;
      const out = { data: json.data };
      if ('has_more' in json) out.hasMore = Boolean(json.has_more);
      if ('pager' in json) out.pager = json.pager;
      return out;
    }
    throw this._error(res, json);
  }

  /** @private */
  _error(res, json) {
    const raw = (json && typeof json.error === 'object' && json.error) || {};
    const init = {
      code: raw.code || `http_${res.status}`,
      message: raw.message || `HTTP ${res.status}`,
      status: res.status,
      requestId: raw.request_id ?? null,
      context: raw.context ?? null,
      detail: raw.detail ?? null,
      docUrl: raw.doc_url ?? null,
    };
    if (init.code === 'short') return new ShortError(init);
    if (res.status === 429) return new RateLimitError({ ...init, retryAfter: parseRetryAfter(header(res.headers, 'retry-after')) });
    if (res.status === 401 || res.status === 403) return new AuthenticationError(init);
    return new ApiError(init);
  }

  // --- Layer 2: site ------------------------------------------------------------------

  /** `GET /v1/site/me` (getSiteMe): the site, hold settings, observe mode and counts. */
  me() {
    return this.request('GET', '/v1/site/me');
  }

  /**
   * `PUT /v1/site/me` (putSiteMe): declare what the site applies: `price`,
   * `order_command`, `content` (the site answers product content requests)
   * and/or `product_command` (it makes draft products on request).
   * @param {Array<'price'|'order_command'|'content'|'product_command'>} accepts
   * @param {string} [currency] IRR, IRT, IRHR or IRHT; omit to keep, `''` to clear.
   * @param {string} [key] Idempotency key.
   */
  declare(accepts, currency, key) {
    const body = { accepts: [...accepts] };
    if (currency !== undefined && currency !== null) body.currency = currency;
    return this.request('PUT', '/v1/site/me', null, body, key);
  }

  /**
   * `POST /v1/site/disconnect` (disconnectSite): revoke the keys. The key stops working.
   * @param {string} [key] Idempotency key.
   */
  disconnect(key) {
    return this.request('POST', '/v1/site/disconnect', null, {}, key);
  }

  // --- Layer 2: rows and availability -------------------------------------------------

  /**
   * `GET /v1/site/rows` (listSiteRows): registered rows → `{data, pager}`.
   * @param {'paired'|'unpaired'} [status]
   * @param {number} [page]
   * @param {number} [size] 1 to 500 (server default 50).
   */
  listRows(status, page, size) {
    return this.request('GET', '/v1/site/rows', { status, page, size });
  }

  /**
   * `PUT /v1/site/rows` (putSiteRows): register or update up to 500 rows (raw).
   * @param {Array<object>} rows
   * @param {string} [key] Idempotency key.
   */
  putRows(rows, key) {
    return this.request('PUT', '/v1/site/rows', null, { rows: [...rows] }, key);
  }

  /**
   * `POST /v1/site/availability` (siteAvailability): up to 500 row ids → `[{row, known, paired, available}]`.
   * A read: no idempotency key is sent.
   * @param {string[]} rows
   */
  availabilityRaw(rows) {
    return this.request('POST', AVAILABILITY_PATH, null, { rows: [...rows].map(String) });
  }

  // --- Layer 2: carts -----------------------------------------------------------------

  /**
   * `GET /v1/site/carts/{cart}` (getSiteCart).
   * @param {string} cart The cart's key on the site.
   */
  getCart(cart) {
    return this.request('GET', `/v1/site/carts/${seg(cart)}`);
  }

  /**
   * `POST /v1/site/carts/{cart}/hold` (holdSiteCart). Throws {@link ShortError} when a line is short.
   * @param {string} cart
   * @param {'cart'|'checkout'} stage
   * @param {Array<{row: string, quantity: number}>} lines
   * @param {string} [key] Idempotency key.
   */
  holdRaw(cart, stage, lines, key) {
    return this.request('POST', `/v1/site/carts/${seg(cart)}/hold`, null, { stage, lines: [...lines] }, key);
  }

  /**
   * `POST /v1/site/carts/{cart}/release` (releaseSiteCart).
   * @param {string} cart
   * @param {string[]|null} [rows] Omit to release every row of the cart.
   * @param {string} [key] Idempotency key.
   */
  release(cart, rows, key) {
    const body = rows === undefined || rows === null ? {} : { rows: [...rows].map(String) };
    return this.request('POST', `/v1/site/carts/${seg(cart)}/release`, null, body, key);
  }

  /**
   * `POST /v1/site/carts/{cart}/confirm` (confirmSiteCart): record the payment.
   * @param {string} cart
   * @param {{order: string, lines: Array<{row: string, quantity: number, unit_price?: number}>, amounts?: object}} body
   * @param {string} [key] Idempotency key.
   */
  confirmRaw(cart, body, key) {
    return this.request('POST', `/v1/site/carts/${seg(cart)}/confirm`, null, body, key);
  }

  // --- Layer 2: orders ----------------------------------------------------------------

  /**
   * `GET /v1/site/orders/{ref}` (getSiteOrder).
   * @param {string} ref The order number on the site.
   */
  getOrder(ref) {
    return this.request('GET', `/v1/site/orders/${seg(ref)}`);
  }

  /**
   * `POST /v1/site/orders/{order}/ship` (shipSiteOrder).
   * @param {string} order The order number.
   * @param {string} ref   The site's id for this shipment (not the order number).
   * @param {Array<{row: string, quantity: number}>} lines
   * @param {string} [key] Idempotency key.
   */
  shipRaw(order, ref, lines, key) {
    return this.request('POST', `/v1/site/orders/${seg(order)}/ship`, null, { ref, lines: [...lines] }, key);
  }

  /**
   * `POST /v1/site/orders/{order}/return` (returnSiteOrder).
   * @param {string} order The order number.
   * @param {string} ref   The site's id for this return.
   * @param {Array<{row: string, quantity: number}>} lines
   * @param {string} [key] Idempotency key.
   */
  returnRaw(order, ref, lines, key) {
    return this.request('POST', `/v1/site/orders/${seg(order)}/return`, null, { ref, lines: [...lines] }, key);
  }

  /**
   * `POST /v1/site/orders/{order}/cancel` (cancelSiteOrder).
   * @param {string} order The order number.
   * @param {Array<{row: string, quantity: number}>|null} [lines] Omit to cancel every unshipped unit.
   * @param {string} [key] Idempotency key (pass a stable one, such as your cancellation id).
   */
  cancelRaw(order, lines, key) {
    const body = lines === undefined || lines === null ? {} : { lines: [...lines] };
    return this.request('POST', `/v1/site/orders/${seg(order)}/cancel`, null, body, key);
  }

  // --- Layer 2: stock notices ---------------------------------------------------------

  /**
   * `GET /v1/site/stock-notices` (listSiteStockNotices) → `{data, hasMore}`.
   * @param {number} [after=0] The largest `notice_id` already seen.
   * @param {number} [limit] 1 to 500 (server default 200).
   */
  listStockNotices(after = 0, limit) {
    return this.request('GET', '/v1/site/stock-notices', { after: after ?? 0, limit });
  }

  /**
   * `POST /v1/site/stock-notices/ack` (ackSiteStockNotice).
   * @param {string} row
   * @param {number} version
   * @param {string} [key] Idempotency key.
   */
  ackStock(row, version, key) {
    return this.request('POST', '/v1/site/stock-notices/ack', null, { row: String(row), version }, key);
  }

  // --- Layer 2: prices ----------------------------------------------------------------

  /**
   * `GET /v1/site/prices` (listSitePrices) → `{data, pager}`.
   * @param {boolean|'0'|'1'} [pending] Only versions not acknowledged yet.
   * @param {number} [page]
   * @param {number} [size] 1 to 500 (server default 50).
   */
  listPrices(pending, page, size) {
    const flag = pending === undefined || pending === null ? undefined : (pending === true || pending === '1' || pending === 1 ? '1' : '0');
    return this.request('GET', '/v1/site/prices', { pending: flag, page, size });
  }

  /**
   * `POST /v1/site/prices/ack` (ackSitePrice).
   * @param {string} row
   * @param {number} version
   * @param {string} [key] Idempotency key.
   */
  ackPrice(row, version, key) {
    return this.request('POST', '/v1/site/prices/ack', null, { row: String(row), version }, key);
  }

  // --- Layer 2: order history and commands --------------------------------------------

  /**
   * `PUT /v1/site/order-history` (putSiteOrderHistory): 1 to 50 past orders, ≤ 500 lines (raw).
   * @param {Array<object>} orders
   * @param {string} [key] Idempotency key.
   */
  putOrderHistory(orders, key) {
    return this.request('PUT', '/v1/site/order-history', null, { orders: [...orders] }, key);
  }

  /**
   * `GET /v1/site/order-commands` (listSiteOrderCommands): pending commands.
   * @param {'pending'} [state]
   */
  listOrderCommands(state) {
    return this.request('GET', '/v1/site/order-commands', { state });
  }

  /**
   * `POST /v1/site/order-commands/{command}/result` (postSiteOrderCommandResult).
   * @param {string} command
   * @param {'done'|'refused'} status
   * @param {string} [reason] Formal Persian reason (≤ 300 characters), for `refused`.
   * @param {string} [key] Idempotency key.
   */
  postCommandResult(command, status, reason, key) {
    const body = { status };
    if (reason !== undefined && reason !== null) body.reason = reason;
    return this.request('POST', `/v1/site/order-commands/${seg(command)}/result`, null, body, key);
  }

  // --- Layer 2: product commands ------------------------------------------------------

  /**
   * `GET /v1/site/product-commands` (listSiteProductCommands): product commands
   * not answered yet, oldest first. Two actions: `send_content` (the full
   * content of the products of the command's `rows`; for a site that declared
   * `content`) and `create_product` (make one draft product from `payload`;
   * for a site that declared `product_command`, only while observe mode is off
   * and editing the site from Seller 360 is on). There is no webhook, so poll
   * (see `Site.recover()`).
   * @param {'pending'} [state]
   */
  listProductCommands(state) {
    return this.request('GET', '/v1/site/product-commands', { state });
  }

  /**
   * `POST /v1/site/product-commands/{command}/result` (postSiteProductCommandResult).
   * For `send_content` with `done`, pass the products' content
   * (`SiteProductContent`: `group`, `title`, `description`, `brand`,
   * `categories`, `images`, `attributes`, `weight`, `dimensions`, `url`,
   * `variants`); at most 100 products and 500 variants. For `create_product`
   * with `done`, pass the answer object `{product: {group, url}, rows: [{key,
   * id}]}` (the made product and the row made for each variant `key`). With
   * `refused`, pass the formal Persian reason. Sending the same answer again
   * with the same key returns the same result.
   * @param {string} command
   * @param {'done'|'refused'} status
   * @param {object[]|{product?: object, rows?: object[]}|string} [answer]
   *   Products (`send_content`) or `{product, rows}` (`create_product`) for
   *   `done`, the reason for `refused`.
   * @param {string} [key] Idempotency key.
   * @returns {Promise<object>} The command row, with `outcome` (`collected`,
   *   `missing`, `dropped`; for `create_product`: `paired`, `held`, `product`).
   */
  postProductCommandResult(command, status, answer, key) {
    const body = { status };
    if (typeof answer === 'string') body.reason = answer;
    else if (Array.isArray(answer)) body.products = [...answer];
    else if (answer && typeof answer === 'object') {
      if (answer.product !== undefined) body.product = answer.product;
      if (answer.rows !== undefined) body.rows = [...answer.rows];
    }
    return this.request('POST', `/v1/site/product-commands/${seg(command)}/result`, null, body, key);
  }
}

/**
 * operationId (from `spec/site.yaml`) → client method name.
 * @type {Readonly<Record<string, string>>}
 */
export const OPERATIONS = Object.freeze({
  getSiteMe: 'me',
  putSiteMe: 'declare',
  listSiteRows: 'listRows',
  putSiteRows: 'putRows',
  siteAvailability: 'availabilityRaw',
  getSiteCart: 'getCart',
  holdSiteCart: 'holdRaw',
  releaseSiteCart: 'release',
  confirmSiteCart: 'confirmRaw',
  getSiteOrder: 'getOrder',
  shipSiteOrder: 'shipRaw',
  returnSiteOrder: 'returnRaw',
  cancelSiteOrder: 'cancelRaw',
  listSiteStockNotices: 'listStockNotices',
  ackSiteStockNotice: 'ackStock',
  disconnectSite: 'disconnect',
  listSitePrices: 'listPrices',
  ackSitePrice: 'ackPrice',
  putSiteOrderHistory: 'putOrderHistory',
  listSiteOrderCommands: 'listOrderCommands',
  postSiteOrderCommandResult: 'postCommandResult',
  listSiteProductCommands: 'listProductCommands',
  postSiteProductCommandResult: 'postProductCommandResult',
});
