// Type definitions for seller360-site 0.2.0 (hand-written; the source is plain JavaScript in src/).
// Server-side only: the site connection key must never reach a browser.

// --- Transport ---------------------------------------------------------------------------

export interface TransportRequest {
  method: string;
  /** Absolute URL, query string included. */
  url: string;
  headers: Record<string, string>;
  /** JSON text, or `null` when there is no body. */
  body: string | null;
  /** Seconds before the request is aborted. */
  timeout: number;
}

export interface TransportResponse {
  status: number;
  /** Response headers; names in lower case. */
  headers: Record<string, string>;
  /** Raw response text. */
  body: string;
}

/** Anything that sends one HTTP request. Throw on a network failure or timeout (it is retried). */
export interface Transport {
  send(request: TransportRequest): Promise<TransportResponse>;
}

export class FetchTransport implements Transport {
  constructor(options?: { fetch?: typeof fetch });
  send(request: TransportRequest): Promise<TransportResponse>;
}

// --- Errors ------------------------------------------------------------------------------

export class Seller360Error extends Error {}

export interface ApiErrorInit {
  code: string;
  message: string;
  status: number;
  requestId?: string | null;
  context?: Record<string, unknown> | null;
  detail?: string | null;
  docUrl?: string | null;
}

/** The API answered `{"status":"error"}`. `message` is the Persian message as sent. */
export class ApiError extends Seller360Error {
  constructor(init: ApiErrorInit);
  code: string;
  status: number;
  requestId: string | null;
  context: Record<string, unknown> | null;
  detail: string | null;
  docUrl: string | null;
}

/** HTTP 401 or 403. */
export class AuthenticationError extends ApiError {}

/** HTTP 429 after every retry. */
export class RateLimitError extends ApiError {
  constructor(init: ApiErrorInit & { retryAfter?: number | null });
  retryAfter: number | null;
}

/** `code == "short"`: a line could not be held. */
export class ShortError extends ApiError {
  lines: Verdict[];
}

/** Network failure, timeout or non-JSON answer after every retry. */
export class TransportError extends Seller360Error {
  constructor(message: string, options?: { cause?: unknown; status?: number | null });
  status: number | null;
}

/** Alias of {@link TransportError}. */
export const ConnectionError: typeof TransportError;
export type ConnectionError = TransportError;

/** A webhook signature is missing, malformed, wrong or too old. */
export class SignatureError extends Seller360Error {}

/**
 * Throw from `onOrderCommand` or `onProductContent` to refuse a command or a
 * product content request (formal Persian, ≤ 300 characters).
 */
export class Refusal extends Seller360Error {
  constructor(reason: string);
  reason: string;
}

/**
 * A product content answer is over 100 products or 500 variants; thrown
 * before anything is sent (the API does not allow splitting an answer).
 */
export class ContentLimitError extends Seller360Error {
  constructor(message: string, products: number, variants: number);
  /** Products in the answer. */
  products: number;
  /** Variants in the answer, summed over the products. */
  variants: number;
}

// --- API shapes (from spec/site.yaml) ----------------------------------------------------

/**
 * `content`: the site answers product content requests; `product_command`: it
 * makes draft products on request (both read from `GET /v1/site/product-commands`).
 */
export type Accept = 'price' | 'order_command' | 'content' | 'product_command';
export type ShopCurrency = 'IRR' | 'IRT' | 'IRHR' | 'IRHT';

export interface Pager {
  page: number;
  item_per_page: number;
  total_pages: number;
  total_rows: number;
}

export interface Page<T> {
  data: T[];
  pager: Pager;
}

export interface SiteMe {
  panel_id: number;
  panel_name?: string;
  name: string;
  site_url: string;
  host: string;
  holds: { hold_from: 'checkout' | 'cart'; cart_minutes: number; checkout_minutes: number };
  observe: boolean;
  integration_trial: boolean;
  writes_enabled: boolean;
  accepts: Accept[];
  currency?: string | null;
  not_accepted?: Record<string, { code: 'unknown_currency'; message: string }>;
  counts: { rows: number; paired: number; unpaired: number; suggested: number; conflict: number; orders: number };
  last_request_at?: string | null;
  last_webhook_at?: string | null;
  account?: { name: string };
  panel_url?: string | null;
  history_before?: string | null;
  history_days?: number;
  plugin_latest?: string | null;
  [extra: string]: unknown;
}

export interface PriceInput {
  regular_price?: number | null;
  sale_price?: number | null;
  sale_from?: string | null;
  sale_to?: string | null;
  /** Version of the Seller 360 price the site last applied (0: none). */
  version: number;
}

export interface RowInput {
  id: string;
  group?: string;
  title?: string;
  sku?: string;
  image?: string;
  active?: boolean;
  price?: PriceInput;
}

export interface SiteRow {
  id: string;
  group: string | null;
  title: string;
  sku: string;
  image: string;
  active: boolean;
  paired: boolean;
  stock: number | null;
  stock_version: number;
}

export interface RowsWritten {
  written: number;
  paired: number;
  conflict: number;
  unpaired: number;
  suggested: number;
}

export interface Availability {
  row: string;
  known: boolean;
  paired?: boolean;
  available?: number | null;
  independent?: boolean;
}

export interface Line {
  row: string;
  quantity: number;
}

export interface PricedLine extends Line {
  /** Unit price in rials. */
  unit_price?: number;
}

export interface Verdict {
  row: string;
  quantity: number;
  /** `null` only in observe mode (not measured; not zero). */
  available: number | null;
  why: '' | 'short' | 'unpaired' | 'unknown_row' | 'oversold';
}

export interface HoldAnswer {
  held: boolean;
  observe?: true;
  expires_at?: string;
  lines: Verdict[];
}

export interface OrderAmounts {
  total?: number;
  subtotal?: number;
  discount_total?: number;
  shipping_total?: number;
  tax_total?: number;
  fee_total?: number;
  payment_method?: string;
  payment_title?: string;
  shipping_method?: string;
}

export interface ConfirmBody {
  order: string;
  lines: PricedLine[];
  amounts?: OrderAmounts;
}

export interface ConfirmAnswer {
  order: string;
  lines: Array<Verdict & { short: boolean }>;
}

export interface Cart {
  key: string;
  lines: Array<{
    row: string;
    quantity: number;
    stage: 'cart' | 'checkout' | 'order' | 'closed' | 'expired';
    expires_at: string | null;
    order: string | null;
  }>;
}

export interface OrderLine {
  row: string;
  quantity: number | null;
  shipped: number;
  cancelled: number;
  returned: number;
  short: boolean;
  held: boolean;
}

export interface Order {
  order: string;
  short: boolean;
  lines: OrderLine[];
  amounts: OrderAmounts;
}

export interface MoveAnswer {
  order: string;
  ref: string;
  kind: 'ship' | 'return';
}

export interface CancelAnswer {
  order: string;
  cancelled: Record<string, number>;
}

export interface StockNotice {
  notice_id: number;
  row: string;
  version: number;
  quantity: number;
  at: string;
  acked: boolean;
}

/** The data of a `site.stock` webhook (no `acked`). */
export interface StockEvent {
  notice_id?: number;
  row: string;
  version: number;
  quantity: number;
  at?: string;
}

export interface AckAnswer {
  applied: boolean;
  current_version: number | null;
}

export interface SitePrice {
  row: string;
  version: number;
  regular_price: number | null;
  sale_price: number | null;
  sale_from: string | null;
  sale_to: string | null;
}

export interface OrderCommand {
  command: string;
  order: string;
  action: 'ship' | 'cancel';
  /** `null` (or empty) means every remaining unit. */
  lines: Line[] | null;
}

export interface OrderCommandRow extends OrderCommand {
  state: 'pending' | 'done' | 'refused' | 'voided';
  reason: string | null;
  created_at: string;
}

/** A product command (`SiteProductCommandRow`): `send_content` or `create_product`. */
export interface ProductCommandRow {
  /** The command ID, prefixed `pcmd_`. */
  command: string;
  action: 'send_content' | 'create_product';
  /** The IDs of the rows whose content is requested (`send_content`; empty for `create_product`). */
  rows: string[];
  /** `create_product` only: the product to make; otherwise `null`. */
  payload?: CreateProductPayload | null;
  state: 'pending' | 'done' | 'refused' | 'expired';
  reason: string | null;
  /** The result of a `done` answer. */
  outcome: {
    collected?: string[];
    missing?: string[];
    /** Row ID → the names of the fields whose values were dropped. */
    dropped?: Record<string, string[]>;
    /** `create_product`: the made rows paired with their variants. */
    paired?: string[];
    /** `create_product`: the made rows left for the seller to pair. */
    held?: string[];
    /** `create_product`: the made product. */
    product?: CreatedProduct;
  } | null;
  created_at: string;
}

/** `create_product`: the product to make, always as a draft. */
export interface CreateProductPayload {
  product: {
    title: string;
    description: string;
    brand: string;
    /** Category paths, top down. */
    categories: string[][];
    /** Full image URLs; the first is the main one. */
    images: string[];
    status: 'draft';
  };
  variants: CreateProductVariant[];
}

/** One variant to make; answer with its `key`. */
export interface CreateProductVariant {
  /** The Seller 360 variant code (SV). */
  key: string;
  title: string;
  sku: string;
  barcode: string;
  attributes: Record<string, string>;
  image: string;
  /** Grams. */
  weight: number | null;
  /** Centimetres. */
  dimensions: SiteDimensions | null;
  /** Rials, or `null`; convert with `toSiteCurrency`. */
  regular_price: number | null;
}

/** The made product: its ID (the group of its rows) and address (a draft's edit page). */
export interface CreatedProduct {
  group: string;
  url?: string;
}

/** The `done` answer to `create_product`: the made product and the row made for each variant `key`. */
export interface CreatedProductAnswer {
  product: CreatedProduct;
  rows: Array<{ key: string; id: string }>;
}

/** The package size in centimetres; all three are required. */
export interface SiteDimensions {
  length: number;
  width: number;
  height: number;
}

/** One variant of a product (`SiteVariantContent`). */
export interface SiteVariantContent {
  /** The row ID (the same `id` as in `PUT /v1/site/rows`). */
  id: string;
  title?: string;
  sku?: string;
  barcode?: string;
  /** The full URL of this variant's picture. */
  image?: string;
  /** This variant's own attributes, name → value (for example colour or size). */
  attributes?: Record<string, string>;
  /** Grams. */
  weight?: number;
  dimensions?: SiteDimensions;
}

/**
 * The full content of one product (`SiteProductContent`). Every field except
 * `group` is optional; for a simple product leave out `variants` or send one
 * variant whose `id` is the row's own ID.
 */
export interface SiteProductContent {
  /** The product's ID on the site (the rows' `group`; for a simple product, the row's own ID). */
  group: string;
  title?: string;
  description?: string;
  brand?: string;
  /** Category paths, each from the top category down; the first path is used. */
  categories?: string[][];
  /** Full URLs (at most 30); the first is the main picture. */
  images?: string[];
  attributes?: Record<string, string>;
  /** Grams. */
  weight?: number;
  dimensions?: SiteDimensions;
  /** The product's page on the site. */
  url?: string;
  variants?: SiteVariantContent[];
}

export interface OrderShortEvent {
  order: string;
  lines: Array<{ row: string; quantity: number; short: boolean }>;
}

export interface PastOrder {
  ref: string;
  version: number;
  status: string;
  created_at: string;
  paid_at?: string | null;
  completed_at?: string | null;
  modified_at?: string | null;
  currency?: string;
  amounts?: Record<string, number | string | null>;
  lines: Array<{
    line_id: string;
    row?: string | null;
    group?: string | null;
    sku?: string;
    title?: string;
    quantity: number;
    subtotal?: number | null;
    total?: number | null;
  }>;
  refunds?: Array<{ id?: string; amount?: number | null; created_at?: string; lines?: Array<{ line_id: string; quantity: number }> }>;
}

export type PastOrderResult = 'saved' | 'duplicate' | 'stale' | 'live_wins' | 'invalid';

export interface PastOrdersWritten {
  orders: Array<{ ref: string | null; result: PastOrderResult; code?: string }>;
  counts: Partial<Record<PastOrderResult, number>>;
}

export interface WebhookEvent<T = unknown> {
  id: string;
  type: 'site.stock' | 'site.price' | 'site.order_command' | 'site.order_short' | 'site.ping' | (string & {});
  created_at: string;
  panel_id: number;
  livemode: boolean;
  data: T;
}

// --- Client ------------------------------------------------------------------------------

export interface ClientOptions {
  /** Default `https://api.seller360.ir`. */
  baseUrl?: string;
  /** Seconds per attempt; default 15. */
  timeout?: number;
  /** Retries after the first attempt; default 3. */
  maxRetries?: number;
  /** Default {@link FetchTransport}. */
  transport?: Transport;
  /** Replaces the real sleep (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Replaces `Math.random` for the backoff jitter (tests). */
  random?: () => number;
}

export const VERSION: '0.2.0';
export const USER_AGENT: string;
/** operationId → client method name. */
export const OPERATIONS: Readonly<Record<string, string>>;
/** A random idempotency key (UUID4 as 32 hex characters). */
export function newIdempotencyKey(): string;

export class Client {
  /** Throws when constructed where `process` is undefined (a browser). */
  constructor(key: string, options?: ClientOptions);
  readonly baseUrl: string;
  readonly timeout: number;
  readonly maxRetries: number;
  readonly transport: Transport;

  /** Low-level call. Returns `data`, or `{data, hasMore?, pager?}` when the answer carries them. */
  request<T = any>(
    method: string,
    path: string,
    query?: Record<string, unknown> | null,
    body?: unknown,
    idempotencyKey?: string | null,
  ): Promise<T>;

  me(): Promise<SiteMe>;
  declare(accepts: Accept[], currency?: ShopCurrency | string | null, key?: string): Promise<SiteMe>;
  disconnect(key?: string): Promise<{ disconnected: boolean }>;

  listRows(status?: 'paired' | 'unpaired', page?: number, size?: number): Promise<Page<SiteRow>>;
  putRows(rows: RowInput[], key?: string): Promise<RowsWritten>;
  availabilityRaw(rows: string[]): Promise<Availability[]>;

  getCart(cart: string): Promise<Cart>;
  holdRaw(cart: string, stage: 'cart' | 'checkout', lines: Line[], key?: string): Promise<HoldAnswer>;
  release(cart: string, rows?: string[] | null, key?: string): Promise<{ released: number }>;
  confirmRaw(cart: string, body: ConfirmBody, key?: string): Promise<ConfirmAnswer>;

  getOrder(ref: string): Promise<Order>;
  shipRaw(order: string, ref: string, lines: Line[], key?: string): Promise<MoveAnswer>;
  returnRaw(order: string, ref: string, lines: Line[], key?: string): Promise<MoveAnswer>;
  cancelRaw(order: string, lines?: Line[] | null, key?: string): Promise<CancelAnswer>;

  listStockNotices(after?: number, limit?: number): Promise<{ data: StockNotice[]; hasMore: boolean }>;
  ackStock(row: string, version: number, key?: string): Promise<AckAnswer>;

  listPrices(pending?: boolean | '0' | '1', page?: number, size?: number): Promise<Page<SitePrice>>;
  ackPrice(row: string, version: number, key?: string): Promise<AckAnswer>;

  putOrderHistory(orders: PastOrder[], key?: string): Promise<PastOrdersWritten>;
  listOrderCommands(state?: 'pending'): Promise<OrderCommandRow[]>;
  postCommandResult(command: string, status: 'done' | 'refused', reason?: string | null, key?: string): Promise<OrderCommandRow>;
  /** Product commands not answered yet; there is no webhook, so poll. */
  listProductCommands(state?: 'pending'): Promise<ProductCommandRow[]>;
  /**
   * `done` with the products (`send_content`; ≤ 100 products, ≤ 500 variants) or
   * with `{product, rows}` (`create_product`), or `refused` with the reason.
   */
  postProductCommandResult(command: string, status: 'done', products: SiteProductContent[], key?: string): Promise<ProductCommandRow>;
  postProductCommandResult(command: string, status: 'done', answer: CreatedProductAnswer, key?: string): Promise<ProductCommandRow>;
  postProductCommandResult(command: string, status: 'refused', reason: string, key?: string): Promise<ProductCommandRow>;
}

// --- Stores ------------------------------------------------------------------------------

type MaybePromise<T> = T | Promise<T>;

/** State kept on the site. Every method may be sync or async. */
export interface Store {
  get(key: string): MaybePromise<number | null>;
  set(key: string, value: number): MaybePromise<void>;
  /**
   * Mutual exclusion across processes while `fn` runs; returns `fn`'s result.
   * Must allow a different key to be locked inside `fn` (the webhook lock
   * `event:<id>` holds `stock:<row>`, `price:<row>` or `command:<id>`).
   */
  lock<T>(key: string, fn: () => MaybePromise<T>): MaybePromise<T>;
  seen(eventId: string): MaybePromise<boolean>;
  markSeen(eventId: string): MaybePromise<void>;
}

export const SEEN_LIMIT: number;

export class MemoryStore implements Store {
  get(key: string): number | null;
  set(key: string, value: number): void;
  lock<T>(key: string, fn: () => MaybePromise<T>): Promise<T>;
  seen(eventId: string): boolean;
  markSeen(eventId: string): void;
}

export class FileStore implements Store {
  /**
   * Seconds: `staleAfter` (600) is the age of a lock file's modification time
   * after which it is treated as left by a dead process; `waitFor` (60) is
   * the longest wait for a lock; `refreshEvery` (10) is how often a holder
   * touches its lock file while `fn` runs.
   */
  constructor(dir: string, options?: { staleAfter?: number; waitFor?: number; refreshEvery?: number });
  readonly dir: string;
  get(key: string): Promise<number | null>;
  set(key: string, value: number): Promise<void>;
  lock<T>(key: string, fn: () => MaybePromise<T>): Promise<T>;
  seen(eventId: string): Promise<boolean>;
  markSeen(eventId: string): Promise<void>;
}

// --- Signatures and money ----------------------------------------------------------------

export const SIGNATURE_HEADER: 'S360-Signature';
export const DEFAULT_TOLERANCE: number;
export function computeSignature(secret: string, timestamp: number | string, rawBody: string | Uint8Array): string;
export function parseSignatureHeader(value: string): { timestamp: number; signatures: string[] };
/** Returns `true` or throws {@link SignatureError}. `now` in unix seconds. */
export function verifySignature(
  rawBody: string | Uint8Array,
  header: string,
  secret: string | string[],
  options?: { tolerance?: number; now?: number },
): true;

export const CURRENCY_DIVISORS: Readonly<Record<ShopCurrency, number>>;
/** Integer rials → shop currency, truncated (rounded down); `null` stays `null`. */
export function toSiteCurrency(rials: number, currency: ShopCurrency): number;
export function toSiteCurrency(rials: null | undefined, currency: ShopCurrency): null;
export function toSiteCurrency(rials: number | null | undefined, currency: ShopCurrency): number | null;

// --- Site --------------------------------------------------------------------------------

/** A price in rials; `null` = clear. */
export interface Price {
  regularPrice: number | null;
  salePrice: number | null;
  saleFrom: string | null;
  saleTo: string | null;
}

export interface SiteCallbacks {
  /** Required: write the site's stock for `row`. */
  onStock(row: string, quantity: number, version: number): MaybePromise<unknown>;
  onPrice?(row: string, price: Price, version: number): MaybePromise<unknown>;
  /** Return for done; throw `Refusal(reason)` to refuse. */
  onOrderCommand?(command: OrderCommand): MaybePromise<unknown>;
  onOrderShort?(event: OrderShortEvent, envelope: WebhookEvent<OrderShortEvent>): MaybePromise<unknown>;
  /** Return the content of the products of `rows`; throw `Refusal(reason)` to refuse. */
  onProductContent?(rows: string[]): MaybePromise<SiteProductContent[]>;
  /**
   * Make one draft product from `payload`; return the made product and the row
   * made for each variant `key`; throw `Refusal(reason)` to refuse.
   * Must be idempotent per `command`: keep the command ID on what you make and,
   * when a product was already made for it, return that product again.
   */
  onCreateProduct?(
    payload: CreateProductPayload,
    command: string,
  ): MaybePromise<{ product: { group: string | number; url?: string }; rows: Array<{ key: string; id: string | number }> }>;
}

export interface SiteOptions {
  /** Seconds to cache `available()` answers in memory; 0 (default) = off. */
  availabilityTtl?: number;
  /** Webhook timestamp tolerance in seconds; default 300. */
  tolerance?: number;
  /** Clock in milliseconds (tests). */
  now?: () => number;
}

export class Site {
  constructor(client: Client, store: Store, callbacks: SiteCallbacks, options?: SiteOptions);
  readonly client: Client;
  readonly store: Store;
  readonly callbacks: SiteCallbacks;

  syncRows(rows: Iterable<RowInput> | AsyncIterable<RowInput>): Promise<RowsWritten>;
  /** row → sellable units, or `null` when unknown, unpaired or independent. */
  available(rows: Iterable<string>): Promise<Map<string, number | null>>;

  holdCheckout(cart: string, lines: Line[]): Promise<HoldAnswer>;
  holdCart(cart: string, lines: Line[]): Promise<HoldAnswer>;
  /** Idempotency key `confirm-<order>`. */
  confirm(cart: string, order: string, lines: PricedLine[], amounts?: OrderAmounts): Promise<ConfirmAnswer>;
  /** Idempotency key `ship-<order>-<ref>`. */
  ship(order: string, ref: string, lines: Line[]): Promise<MoveAnswer>;
  /** Idempotency key `return-<order>-<ref>`. */
  returnUnits(order: string, ref: string, lines: Line[]): Promise<MoveAnswer>;
  /** Pass a stable key (your cancellation id); without one a random key is used. */
  cancel(order: string, lines?: Line[] | null, key?: string): Promise<CancelAnswer>;

  /**
   * Verify, deduplicate and dispatch; returns the event. Throws `SignatureError`.
   * The duplicate check, dispatch and `markSeen` run under `store.lock("event:<id>")`.
   */
  handleWebhook(rawBody: string | Uint8Array, signatureHeader: string, secret: string | string[]): Promise<WebhookEvent>;
  /** Apply if newer, then ack. Does not move `last_notice` (only `recover()` does). */
  applyStock(notice: StockEvent): Promise<{ applied: boolean }>;
  applyPrice(data: SitePrice): Promise<{ applied: boolean }>;
  /**
   * Under `store.lock("command:<id>")`; stores `command_done:<id>` after
   * `onOrderCommand` returns, so a retry after a failed report does not call it again.
   */
  runCommand(data: OrderCommand): Promise<'done' | 'refused' | null>;
  /**
   * Dispatches by `action`. Under `store.lock("product_command:<id>")`: calls
   * `onProductContent` (`send_content`) or `onCreateProduct` (`create_product`),
   * then posts `done` (key `pcmd-result-<id>`) or, on `Refusal`, `refused` (key
   * `pcmd-refused-<id>`). Throws `ContentLimitError` before sending when over
   * 100 products or 500 variants. `null` when closed, an unknown action, or no callback.
   */
  runProductCommand(data: { command: string; action?: string; rows?: string[]; payload?: CreateProductPayload | null }): Promise<ProductCommandRow | null>;
  recover(): Promise<{ stock: number; prices: number; commands: number; productCommands: number }>;
  pushOrderHistory(orders: Iterable<PastOrder> | AsyncIterable<PastOrder>): Promise<PastOrdersWritten>;
}
