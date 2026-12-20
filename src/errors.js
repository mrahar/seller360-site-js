/**
 * Errors thrown by the Seller 360 site SDK.
 *
 * Every error the library throws on purpose extends {@link Seller360Error}, so
 * `catch (e) { if (e instanceof Seller360Error) ... }` separates them from bugs.
 *
 * @module seller360-site/errors
 */

/** Base class of every error this library throws on purpose. */
export class Seller360Error extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = new.target.name;
  }
}

/**
 * The API answered `{"status":"error","error":{...}}`.
 *
 * `message` is the formal Persian message exactly as the API sent it.
 */
export class ApiError extends Seller360Error {
  /**
   * @param {object} init
   * @param {string} init.code      The machine-readable error code (for example `invalid_lines`).
   * @param {string} init.message   The Persian message as sent by the API.
   * @param {number} init.status    The HTTP status.
   * @param {string|null} [init.requestId] The API's `request_id`.
   * @param {object|null} [init.context]   The error's `context`, when present.
   * @param {string|null} [init.detail]    The error's `detail`, when present.
   * @param {string|null} [init.docUrl]    The error's `doc_url`.
   */
  constructor({ code, message, status, requestId = null, context = null, detail = null, docUrl = null }) {
    super(message);
    /** @type {string} */
    this.code = code;
    /** @type {number} */
    this.status = status;
    /** @type {string|null} */
    this.requestId = requestId;
    /** @type {object|null} */
    this.context = context;
    /** @type {string|null} */
    this.detail = detail;
    /** @type {string|null} */
    this.docUrl = docUrl;
  }
}

/** HTTP 401 or 403: the key is missing, wrong, revoked or lacks the scope. */
export class AuthenticationError extends ApiError {}

/** HTTP 429 that persisted after every retry. */
export class RateLimitError extends ApiError {
  /**
   * @param {ConstructorParameters<typeof ApiError>[0] & {retryAfter?: number|null}} init
   */
  constructor(init) {
    super(init);
    /** Seconds the API asked to wait (`Retry-After`), or `null`. @type {number|null} */
    this.retryAfter = init.retryAfter ?? null;
  }
}

/** A hold (or confirm) was refused because a line is short (`code == "short"`). */
export class ShortError extends ApiError {
  /** @param {ConstructorParameters<typeof ApiError>[0]} init */
  constructor(init) {
    super(init);
    /**
     * Each line's status (`context.lines`): `{row, quantity, available, why}`.
     * @type {Array<{row: string, quantity: number, available: number|null, why: string}>}
     */
    this.lines = (init.context && Array.isArray(init.context.lines)) ? init.context.lines : [];
  }
}

/** A network failure, a timeout or a non-JSON answer that persisted after every retry. */
export class TransportError extends Seller360Error {
  /**
   * @param {string} message
   * @param {{cause?: unknown, status?: number|null}} [options]
   */
  constructor(message, { cause, status = null } = {}) {
    super(message);
    if (cause !== undefined) this.cause = cause;
    /** The HTTP status when an answer arrived but was not JSON, else `null`. @type {number|null} */
    this.status = status;
  }
}

/** Alias of {@link TransportError} (the name used in the shared SDK specification). */
export const ConnectionError = TransportError;

/** A webhook's `S360-Signature` is missing, malformed, wrong or too old. */
export class SignatureError extends Seller360Error {}

/**
 * A product content answer is over the API's limits (100 products and 500
 * variants per answer). Thrown before anything is sent. The API does not
 * allow splitting one answer into several calls: refuse the request
 * (`Refusal`) or answer with fewer products.
 */
export class ContentLimitError extends Seller360Error {
  /**
   * @param {string} message
   * @param {number} products Products in the answer.
   * @param {number} variants Variants in the answer, summed over the products.
   */
  constructor(message, products, variants) {
    super(message);
    /** @type {number} */
    this.products = products;
    /** @type {number} */
    this.variants = variants;
  }
}

/**
 * Throw this from `onOrderCommand` to refuse a Shipped or Cancel command,
 * from `onProductContent` to refuse a product content request, or from
 * `onCreateProduct` to refuse making a product.
 *
 * The reason is shown to the seller in the panel: write a formal Persian
 * sentence of at most 300 characters.
 */
export class Refusal extends Seller360Error {
  /** @param {string} reason Formal Persian reason, at most 300 characters. */
  constructor(reason) {
    const text = String(reason ?? '').trim();
    if (!text) throw new TypeError('Refusal needs a reason (formal Persian, at most 300 characters).');
    if ([...text].length > 300) throw new RangeError('A refusal reason must be at most 300 characters.');
    super(text);
    /** @type {string} */
    this.reason = text;
  }
}
