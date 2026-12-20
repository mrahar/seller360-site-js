/**
 * Layer 3: the integration helper. Wire a few callbacks to your shop and the
 * helper handles chunking, versions, acknowledgements, webhooks, recovery,
 * order commands, product content requests and draft products made on request.
 *
 * @module seller360-site/site
 */

import { ApiError, ContentLimitError, Refusal } from './errors.js';
import { verifySignature, DEFAULT_TOLERANCE } from './signature.js';

const ROWS_CHUNK = 500;
const HISTORY_ORDERS = 50;
const HISTORY_LINES = 500;
const NOTICES_PAGE = 200;
const PRICES_PAGE = 500;
const CONTENT_PRODUCTS = 100;
const CONTENT_VARIANTS = 500;
const SEND_CONTENT = 'send_content';
const CREATE_PRODUCT = 'create_product';
const ROW_COUNTS = ['written', 'paired', 'conflict', 'unpaired', 'suggested'];

/**
 * Split any (async) iterable into arrays of at most `size` items.
 * @template T
 * @param {Iterable<T>|AsyncIterable<T>} items
 * @param {number} size
 * @returns {AsyncGenerator<T[]>}
 */
async function* chunks(items, size) {
  let batch = [];
  for await (const item of items) {
    batch.push(item);
    if (batch.length === size) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

/** @param {unknown} err @param {string} code */
const isCode = (err, code) => err instanceof ApiError && err.code === code;

/** A product command's action (`send_content` when `action` is absent). */
const actionOf = (command) => command?.action ?? SEND_CONTENT;

/**
 * Normalise what `onCreateProduct` returned into the `done` answer body
 * `{product: {group, url?}, rows: [{key, id}]}`, with IDs as strings.
 * @param {unknown} made
 * @returns {{product: {group: string, url?: string}, rows: Array<{key: string, id: string}>}}
 */
function createdAnswer(made) {
  const group = made?.product?.group;
  if (group === undefined || group === null || group === '') {
    throw new TypeError('onCreateProduct must return {product: {group, url}, rows: [{key, id}]}; product.group is missing.');
  }
  const product = { group: String(group) };
  if (made.product.url !== undefined && made.product.url !== null) product.url = String(made.product.url);
  const rows = (Array.isArray(made.rows) ? made.rows : []).map((r) => ({ key: String(r.key), id: String(r.id) }));
  return { product, rows };
}

/**
 * Throw `ContentLimitError` when products are over 100 or variants over 500.
 * @param {object[]} products
 */
function checkContentLimits(products) {
  // A product without variants is one variant (its own row), as the server counts it.
  const variants = products.reduce((sum, p) => sum + (Array.isArray(p?.variants) && p.variants.length ? p.variants.length : 1), 0);
  const advice = 'The API does not allow splitting it: refuse the request or send fewer products.';
  if (products.length > CONTENT_PRODUCTS) {
    throw new ContentLimitError(
      `A product content answer holds at most ${CONTENT_PRODUCTS} products; this one has ${products.length}. ${advice}`,
      products.length,
      variants,
    );
  }
  if (variants > CONTENT_VARIANTS) {
    throw new ContentLimitError(
      `A product content answer holds at most ${CONTENT_VARIANTS} variants; this one has ${variants}. ${advice}`,
      products.length,
      variants,
    );
  }
}

/**
 * @typedef {object} SiteCallbacks
 * @property {(row: string, quantity: number, version: number) => unknown} onStock
 *   Required. Write the site's stock for `row`.
 * @property {(row: string, price: {regularPrice: number|null, salePrice: number|null, saleFrom: string|null, saleTo: string|null}, version: number) => unknown} [onPrice]
 *   Write the row's price (rials; `null` = clear). Convert with `toSiteCurrency`.
 * @property {(command: {command: string, order: string, action: 'ship'|'cancel', lines: Array<{row: string, quantity: number}>|null}) => unknown} [onOrderCommand]
 *   Change the order's status in the shop. Return for done; throw `Refusal(reason)` to refuse.
 * @property {(event: {order: string, lines: Array<{row: string, quantity: number, short: boolean}>}, envelope: object) => unknown} [onOrderShort]
 *   Notify the seller or buyer of a stock shortfall.
 * @property {(rows: string[]) => object[]|Promise<object[]>} [onProductContent]
 *   Return the content of the products of `rows` (`SiteProductContent` objects:
 *   `group`, `title`, `description`, `brand`, `categories`, `images`,
 *   `attributes`, `weight`, `dimensions`, `url`, `variants`); throw
 *   `Refusal(reason)` to refuse. Declare `content` to receive requests.
 * @property {(payload: {product: object, variants: object[]}, command: string) => {product: {group: string|number, url?: string}, rows: Array<{key: string, id: string|number}>}|Promise<object>} [onCreateProduct]
 *   Make one draft product from `payload` (`product`: title, description,
 *   brand, categories, images, status `draft`; `variants`: key, title, sku,
 *   barcode, attributes, image, weight, dimensions, regular_price in rials or
 *   null) and return `{product: {group, url}, rows: [{key, id}]}`: the made
 *   product and the row made for each variant `key`. Throw `Refusal(reason)`
 *   to refuse. **Must be idempotent per `command`**: keep the command ID on
 *   what you make and, when a product was already made for it, return that
 *   product instead of making another. Declare `product_command` to receive
 *   requests.
 */

/**
 * @typedef {object} SiteOptions
 * @property {number} [availabilityTtl=0] Seconds to cache `available()` answers in memory (0 = off).
 * @property {number} [tolerance=300] Webhook timestamp tolerance in seconds.
 * @property {() => number} [now] Clock in milliseconds (tests).
 */

/** The integration helper. */
export class Site {
  /**
   * @param {import('./client.js').Client} client
   * @param {import('./stores.js').MemoryStore|object} store Any object with the store interface.
   * @param {SiteCallbacks} callbacks
   * @param {SiteOptions} [options]
   */
  constructor(client, store, callbacks, options = {}) {
    if (!client) throw new TypeError('Site needs a Client.');
    if (!store) throw new TypeError('Site needs a store (MemoryStore, FileStore or your own).');
    if (!callbacks || typeof callbacks.onStock !== 'function') throw new TypeError('Site needs an onStock callback.');
    /** @type {import('./client.js').Client} */
    this.client = client;
    /** @type {object} */
    this.store = store;
    /** @type {SiteCallbacks} */
    this.callbacks = callbacks;
    /** @private */
    this._ttl = (options.availabilityTtl ?? 0) * 1000;
    /** @private */
    this._tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
    /** @private */
    this._now = options.now ?? Date.now;
    /** @private @type {Map<string, {value: number|null, until: number}>} */
    this._cache = new Map();
  }

  // --- Rows and availability ----------------------------------------------------------

  /**
   * Register or update rows in chunks of 500; returns `written` summed and the
   * other counts of the whole site from the last answer.
   * @param {Iterable<object>|AsyncIterable<object>} rows
   * @returns {Promise<{written: number, paired: number, conflict: number, unpaired: number, suggested: number}>}
   */
  async syncRows(rows) {
    // `written` counts this call's rows; the other counts are the whole site's
    // after each call, so the last answer's are kept, never summed.
    const total = Object.fromEntries(ROW_COUNTS.map((k) => [k, 0]));
    for await (const batch of chunks(rows, ROWS_CHUNK)) {
      const answer = await this.client.putRows(batch);
      for (const k of ROW_COUNTS) {
        const value = Number(answer?.[k] ?? 0);
        total[k] = k === 'written' ? total[k] + value : value;
      }
    }
    return total;
  }

  /**
   * Sellable units per row: a `Map` of row → integer, or `null` when the row is
   * unknown, unpaired or has independent stock.
   * @param {Iterable<string>} rows
   * @returns {Promise<Map<string, number|null>>}
   */
  async available(rows) {
    const ids = [...new Set([...rows].map(String))];
    const now = this._now();
    /** @type {Map<string, number|null>} */
    const out = new Map();
    const missing = [];
    for (const id of ids) {
      const hit = this._ttl > 0 ? this._cache.get(id) : undefined;
      if (hit && hit.until > now) out.set(id, hit.value);
      else missing.push(id);
    }
    for await (const batch of chunks(missing, ROWS_CHUNK)) {
      const answer = await this.client.availabilityRaw(batch);
      for (const item of answer ?? []) {
        const value = item.known && item.paired && Number.isInteger(item.available) ? item.available : null;
        out.set(String(item.row), value);
        if (this._ttl > 0) this._cache.set(String(item.row), { value, until: now + this._ttl });
      }
    }
    return new Map(ids.map((id) => [id, out.has(id) ? out.get(id) : null]));
  }

  // --- Carts and orders ---------------------------------------------------------------

  /**
   * Hold a cart at checkout. Throws `ShortError` (with `lines`) when a line is short;
   * in observe mode the answer has `observe: true`.
   * @param {string} cart
   * @param {Array<{row: string, quantity: number}>} lines
   */
  holdCheckout(cart, lines) {
    return this.client.holdRaw(cart, 'checkout', lines);
  }

  /**
   * Hold a cart at add-to-cart (`stage: cart`).
   * @param {string} cart
   * @param {Array<{row: string, quantity: number}>} lines
   */
  holdCart(cart, lines) {
    return this.client.holdRaw(cart, 'cart', lines);
  }

  /**
   * Record a successful payment. The idempotency key is `confirm-<order>`, so a
   * doubled payment callback never confirms twice. Lines with `short: true` in
   * the answer were paid after their hold expired and their stock was sold.
   * @param {string} cart
   * @param {string} order
   * @param {Array<{row: string, quantity: number, unit_price?: number}>} lines
   * @param {object} [amounts] Rials: `{total, subtotal, shipping_total, ...}`.
   */
  confirm(cart, order, lines, amounts) {
    const body = { order: String(order), lines: [...lines] };
    if (amounts !== undefined && amounts !== null) body.amounts = amounts;
    return this.client.confirmRaw(cart, body, `confirm-${order}`);
  }

  /**
   * Ship units; idempotency key `ship-<order>-<ref>`.
   * @param {string} order @param {string} ref @param {Array<{row: string, quantity: number}>} lines
   */
  ship(order, ref, lines) {
    return this.client.shipRaw(order, ref, lines, `ship-${order}-${ref}`);
  }

  /**
   * Return shipped units; idempotency key `return-<order>-<ref>`.
   * @param {string} order @param {string} ref @param {Array<{row: string, quantity: number}>} lines
   */
  returnUnits(order, ref, lines) {
    return this.client.returnRaw(order, ref, lines, `return-${order}-${ref}`);
  }

  /**
   * Cancel unshipped units. Pass a stable `key` (your cancellation id): without
   * one a random key is used, and a retried cancellation could cancel twice.
   * @param {string} order
   * @param {Array<{row: string, quantity: number}>|null} [lines] Omit to cancel all unshipped units.
   * @param {string} [key]
   */
  cancel(order, lines, key) {
    return this.client.cancelRaw(order, lines ?? null, key);
  }

  // --- Webhooks -----------------------------------------------------------------------

  /**
   * Verify, deduplicate and dispatch one webhook; returns the parsed event.
   *
   * Answer HTTP 2xx when this resolves; answer 400 on `SignatureError` and 5xx
   * on any other error so Seller 360 retries. An event id already handled is
   * skipped (the event is still returned).
   *
   * The duplicate check, the dispatch and marking the id seen run under
   * `store.lock("event:<id>")`, so two deliveries of the same event at once
   * dispatch it only once. The id is marked seen only after the dispatch
   * succeeded, so a failed handler is retried on the next delivery.
   *
   * @param {string|Uint8Array} rawBody The body exactly as received.
   * @param {string} signatureHeader The `S360-Signature` header.
   * @param {string|string[]} secret The webhook secret.
   * @returns {Promise<object>}
   * @throws {import('./errors.js').SignatureError}
   */
  async handleWebhook(rawBody, signatureHeader, secret) {
    verifySignature(rawBody, signatureHeader, secret, {
      tolerance: this._tolerance,
      now: Math.floor(this._now() / 1000),
    });
    const text = typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8');
    const event = JSON.parse(text);
    const id = event?.id;
    if (!id) {
      await this._dispatch(event);
      return event;
    }
    await this._locked(`event:${id}`, async () => {
      if (await this.store.seen(`event:${id}`)) return;
      await this._dispatch(event);
      await this.store.markSeen(`event:${id}`);
    });
    return event;
  }

  /**
   * @private Run `fn` under `store.lock(key)` and throw its error only after
   * the lock is released. A transactional store rolls back what `fn` wrote
   * when `fn` throws; the values written here record work already done on
   * the shop (an applied version, a command whose callback ran), so they must
   * stay: the error is carried out of the lock, which then commits.
   */
  async _locked(key, fn) {
    let failure = null;
    const result = await this.store.lock(key, async () => {
      try {
        return await fn();
      } catch (err) {
        failure = { err };
        return undefined;
      }
    });
    if (failure) throw failure.err;
    return result;
  }

  /** @private */
  async _dispatch(event) {
    const data = event?.data ?? {};
    switch (event?.type) {
      case 'site.stock':
        return this.applyStock(data);
      case 'site.price':
        return this.applyPrice(data);
      case 'site.order_command':
        return this.runCommand(data);
      case 'site.order_short':
        return this.callbacks.onOrderShort?.(data, event);
      default:
        return undefined; // site.ping and future types: nothing to do.
    }
  }

  // --- Stock, prices and commands -----------------------------------------------------

  /**
   * Apply a stock notice if newer than the stored version, then acknowledge it
   * (even when stale). It does not move `last_notice`: only `recover()` does,
   * after it applied a notice it read in order. A webhook may arrive while an
   * earlier notice was lost; moving the cursor past it would skip the lost one.
   * @param {{row: string, version: number, quantity: number, notice_id?: number}} notice
   * @returns {Promise<{applied: boolean}>}
   */
  async applyStock(notice) {
    const row = String(notice.row);
    const version = Number(notice.version);
    const applied = await this.store.lock(`stock:${row}`, async () => {
      const held = await this.store.get(`stock:${row}`);
      if (held !== null && held !== undefined && version <= held) return false;
      await this.callbacks.onStock(row, Number(notice.quantity), version);
      await this.store.set(`stock:${row}`, version);
      return true;
    });
    this._cache.delete(row);
    await this.client.ackStock(row, version);
    return { applied };
  }

  /** @private Raise `last_notice` to `noticeId` if it is larger. */
  async _advanceLastNotice(noticeId) {
    await this.store.lock('last_notice', async () => {
      const last = (await this.store.get('last_notice')) ?? 0;
      if (noticeId > last) await this.store.set('last_notice', noticeId);
    });
  }

  /**
   * Apply a price version if newer than the stored one, then acknowledge it.
   * Does nothing without an `onPrice` callback.
   * @param {{row: string, version: number, regular_price: number|null, sale_price: number|null, sale_from: string|null, sale_to: string|null}} data
   * @returns {Promise<{applied: boolean}>}
   */
  async applyPrice(data) {
    if (typeof this.callbacks.onPrice !== 'function') return { applied: false };
    const row = String(data.row);
    const version = Number(data.version);
    const applied = await this.store.lock(`price:${row}`, async () => {
      const held = await this.store.get(`price:${row}`);
      if (held !== null && held !== undefined && version <= held) return false;
      const price = {
        regularPrice: data.regular_price ?? null,
        salePrice: data.sale_price ?? null,
        saleFrom: data.sale_from ?? null,
        saleTo: data.sale_to ?? null,
      };
      await this.callbacks.onPrice(row, price, version);
      await this.store.set(`price:${row}`, version);
      return true;
    });
    await this.client.ackPrice(row, version);
    return { applied };
  }

  /**
   * Carry out a Shipped or Cancel command: call `onOrderCommand`, report the
   * units (`ship` with ref `cmd-<command>`, or `cancel`), then post `done`.
   * A `Refusal` posts `refused`. `command_closed` counts as success.
   *
   * The whole command runs under `store.lock("command:<command>")`. Once the
   * callback returned, `command_done:<command>` is stored; a later run
   * (webhook retry or `recover()`) after a failed report skips the callback
   * and only finishes the reports with the same idempotency keys
   * (`cmd-ship-<command>`, `cmd-cancel-<command>`, `cmd-result-<status>-<command>`).
   * Does nothing without an `onOrderCommand` callback.
   * @param {{command: string, order: string, action: 'ship'|'cancel', lines: Array<{row: string, quantity: number}>|null}} data
   * @returns {Promise<'done'|'refused'|null>}
   */
  async runCommand(data) {
    if (typeof this.callbacks.onOrderCommand !== 'function') return null;
    const { command, order, action } = data;
    const lines = Array.isArray(data.lines) && data.lines.length ? data.lines : null;
    const doneKey = `command_done:${command}`;
    return this._locked(`command:${command}`, async () => {
      const done = await this.store.get(doneKey);
      if (done === null || done === undefined) {
        try {
          await this.callbacks.onOrderCommand({ command, order, action, lines });
        } catch (err) {
          if (!(err instanceof Refusal)) throw err;
          await this._result(command, 'refused', err.reason);
          return 'refused';
        }
        await this.store.set(doneKey, 1);
      }
      if (action === 'ship') {
        const toShip = lines ?? await this._remaining(order);
        if (toShip.length) await this.client.shipRaw(order, `cmd-${command}`, toShip, `cmd-ship-${command}`);
      } else if (action === 'cancel') {
        await this.client.cancelRaw(order, lines, `cmd-cancel-${command}`);
      }
      await this._result(command, 'done');
      return 'done';
    });
  }

  /** @private Units of each line not yet shipped or cancelled. */
  async _remaining(order) {
    const found = await this.client.getOrder(order);
    return (found?.lines ?? [])
      .map((l) => ({ row: String(l.row), quantity: (l.quantity ?? 0) - (l.shipped ?? 0) - (l.cancelled ?? 0) }))
      .filter((l) => l.quantity > 0);
  }

  /** @private */
  async _result(command, status, reason) {
    try {
      await this.client.postCommandResult(command, status, reason, `cmd-result-${status}-${command}`);
    } catch (err) {
      if (!isCode(err, 'command_closed')) throw err;
    }
  }

  // --- Product commands ---------------------------------------------------------------

  /**
   * Answer one product command (an item of `client.listProductCommands()`),
   * by its `action` (absent = `send_content`). Any other action is skipped.
   *
   * `send_content`: under `store.lock("product_command:<command>")`, calls
   * `onProductContent` with the command's `rows` and posts `done` with the
   * returned products (key `pcmd-result-<command>`); a `Refusal` posts
   * `refused` with its reason (key `pcmd-refused-<command>`). Before sending,
   * only the hard limits are checked: more than 100 products or 500 variants
   * throws `ContentLimitError` and nothing is sent (the API does not allow
   * splitting an answer).
   *
   * `create_product`: under the same lock, calls `onCreateProduct(payload,
   * command)` and posts `done` with the returned `{product, rows}` (key
   * `pcmd-result-<command>`), or `refused` on a `Refusal` (key
   * `pcmd-refused-<command>`). The callback must be idempotent per command:
   * a command read again after a lost answer must return the product already
   * made for it. A return without `product.group` throws `TypeError` and
   * nothing is sent.
   *
   * A `command_closed` answer counts as success. There are no product command
   * webhooks: `recover()` polls for them.
   * @param {{command: string, action?: string, rows?: string[], payload?: object|null}} data
   * @returns {Promise<object|null>} The server's command row (with `outcome`
   *   after `done`), or `null` when the command was already closed, for an
   *   unknown action, or without the action's callback.
   */
  async runProductCommand(data) {
    const action = actionOf(data);
    if (action === SEND_CONTENT) return this._sendContent(data);
    if (action === CREATE_PRODUCT) return this._createProduct(data);
    return null;
  }

  /** @private Whether this site answers the command's action (its callback is set). */
  _answers(data) {
    const action = actionOf(data);
    if (action === SEND_CONTENT) return typeof this.callbacks.onProductContent === 'function';
    if (action === CREATE_PRODUCT) return typeof this.callbacks.onCreateProduct === 'function';
    return false;
  }

  /** @private Answer a `send_content` command with `onProductContent`. */
  async _sendContent(data) {
    if (typeof this.callbacks.onProductContent !== 'function') return null;
    const command = String(data.command);
    const rows = (data.rows ?? []).map(String);
    return this._locked(`product_command:${command}`, async () => {
      let products;
      try {
        products = await this.callbacks.onProductContent([...rows]);
      } catch (err) {
        if (!(err instanceof Refusal)) throw err;
        return this._productResult(command, 'refused', err.reason, `pcmd-refused-${command}`);
      }
      const list = Array.isArray(products) ? [...products] : [];
      checkContentLimits(list);
      return this._productResult(command, 'done', list, `pcmd-result-${command}`);
    });
  }

  /** @private Answer a `create_product` command with `onCreateProduct`. */
  async _createProduct(data) {
    if (typeof this.callbacks.onCreateProduct !== 'function') return null;
    const command = String(data.command);
    const payload = data.payload ?? {};
    return this._locked(`product_command:${command}`, async () => {
      let made;
      try {
        made = await this.callbacks.onCreateProduct(payload, command);
      } catch (err) {
        if (!(err instanceof Refusal)) throw err;
        return this._productResult(command, 'refused', err.reason, `pcmd-refused-${command}`);
      }
      return this._productResult(command, 'done', createdAnswer(made), `pcmd-result-${command}`);
    });
  }

  /** @private Post a product command answer; `command_closed` is success (`null`). */
  async _productResult(command, status, answer, key) {
    try {
      return await this.client.postProductCommandResult(command, status, answer, key);
    } catch (err) {
      if (!isCode(err, 'command_closed')) throw err;
      return null;
    }
  }

  // --- Recovery and history -----------------------------------------------------------

  /**
   * Catch up on anything a missed webhook did not deliver (run it every few minutes).
   * Stock notices are read after `last_notice`, which moves to each notice's
   * id once it is applied (only here, never from a webhook). With
   * `onProductContent` or `onCreateProduct`, pending product commands of the
   * actions it answers are run too (they have no webhook; this is how they
   * arrive).
   * @returns {Promise<{stock: number, prices: number, commands: number, productCommands: number}>}
   */
  async recover() {
    const counts = { stock: 0, prices: 0, commands: 0, productCommands: 0 };
    let after = (await this.store.get('last_notice')) ?? 0;
    for (;;) {
      const page = await this.client.listStockNotices(after, NOTICES_PAGE);
      const notices = page?.data ?? [];
      for (const notice of notices) {
        await this.applyStock(notice);
        counts.stock += 1;
        if (Number.isInteger(notice.notice_id) && notice.notice_id > after) {
          after = notice.notice_id;
          await this._advanceLastNotice(after);
        }
      }
      if (!page?.hasMore || notices.length === 0) break;
    }
    if (typeof this.callbacks.onPrice === 'function') {
      // The pending list shrinks with every ack: read every page first, then apply.
      const pending = [];
      for (let number = 1; ; number += 1) {
        const page = await this.client.listPrices(true, number, PRICES_PAGE);
        pending.push(...(page?.data ?? []));
        if (!page?.data?.length || number >= (page?.pager?.total_pages ?? 0)) break;
      }
      for (const price of pending) {
        await this.applyPrice(price);
        counts.prices += 1;
      }
    }
    if (typeof this.callbacks.onOrderCommand === 'function') {
      for (const cmd of (await this.client.listOrderCommands()) ?? []) {
        await this.runCommand(cmd);
        counts.commands += 1;
      }
    }
    if (typeof this.callbacks.onProductContent === 'function' || typeof this.callbacks.onCreateProduct === 'function') {
      for (const cmd of (await this.client.listProductCommands('pending')) ?? []) {
        if ((cmd?.state ?? 'pending') !== 'pending' || !this._answers(cmd)) continue;
        await this.runProductCommand(cmd);
        counts.productCommands += 1;
      }
    }
    return counts;
  }

  /**
   * Import past orders in chunks of at most 50 orders and 500 lines; returns
   * every order's result and the summed counts.
   * @param {Iterable<object>|AsyncIterable<object>} orders
   * @returns {Promise<{orders: Array<{ref: string|null, result: string, code?: string}>, counts: Record<string, number>}>}
   */
  async pushOrderHistory(orders) {
    const merged = { orders: [], counts: {} };
    const send = async (batch) => {
      const answer = await this.client.putOrderHistory(batch);
      merged.orders.push(...(answer?.orders ?? []));
      for (const [k, v] of Object.entries(answer?.counts ?? {})) merged.counts[k] = (merged.counts[k] ?? 0) + Number(v);
    };
    let batch = [];
    let lines = 0;
    for await (const order of orders) {
      const size = Array.isArray(order?.lines) ? order.lines.length : 0;
      if (batch.length && (batch.length === HISTORY_ORDERS || lines + size > HISTORY_LINES)) {
        await send(batch);
        batch = [];
        lines = 0;
      }
      batch.push(order);
      lines += size;
    }
    if (batch.length) await send(batch);
    return merged;
  }
}
