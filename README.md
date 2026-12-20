# seller360-site-js

<div dir="rtl">

کتابخانه‌ی رسمی Node.js برای اتصال سایت به سلر ۳۶۰ به‌عنوان یک کانال فروش: موجودی، رزرو سبد خرید، سفارش‌ها، قیمت‌ها، فرمان‌های سفارش و وبهوک‌های امضاشده. این کتابخانه فقط برای سمت سرور است و کلید اتصال سایت هرگز نباید به مرورگر برسد. راهنمای کامل فارسی در [docs.seller360.ir/site](https://docs.seller360.ir/site/) در دسترس است.

</div>

The Node.js library for the Seller 360 **site channel API** (`/v1/site/` on
`https://api.seller360.ir`). It does most of the integration work: you wire a
few callbacks to your shop, and the library handles keys, idempotency,
retries, webhook signatures, versions, acknowledgements, recovery and order
commands. The full low-level API stays available next to it.

- Node.js ≥ 18, ESM, **zero dependencies**, TypeScript definitions included.
- The contract is [`spec/site.yaml`](spec/site.yaml) (OpenAPI 3.1).
- Money is **integer rials** everywhere.

> **Server-side only.** The site connection key («کلید اتصال سایت») opens your
> panel's stock, orders and prices. Keep it in an environment variable on your
> server; never put it in front-end code, a browser bundle or a public repo.
> `new Client()` throws when it runs where `process` is undefined.

## Install

```sh
npm install github:mrahar/seller360-site-js
```

## Quick start

```js
import { Client } from 'seller360-site';

const client = new Client(process.env.S360_SITE_KEY);

const me = await client.me();
console.log(me.name, me.observe ? '(observe mode)' : '');

await client.declare(['price', 'order_command', 'content'], 'IRT');
```

Options: `new Client(key, { baseUrl, timeout: 15, maxRetries: 3, transport })`.

Every method of the API is on `Client` (one per operation of `spec/site.yaml`):
`me`, `declare`, `listRows`, `putRows`, `availabilityRaw`, `getCart`, `holdRaw`,
`release`, `confirmRaw`, `getOrder`, `shipRaw`, `returnRaw`, `cancelRaw`,
`listStockNotices`, `ackStock`, `disconnect`, `listPrices`, `ackPrice`,
`putOrderHistory`, `listOrderCommands`, `postCommandResult`,
`listProductCommands`, `postProductCommandResult`, and the low-level
`request(method, path, query, body, idempotencyKey)`.

### What the client does for you

- **Idempotency.** Every write (`POST`/`PUT`, except the read-only
  `POST /v1/site/availability`) sends an `Idempotency-Key`. If you pass none, a
  random key is generated once and reused on every retry of that call.
- **Retries.** Network errors, timeouts and HTTP 429/502/503/504 are retried up
  to `maxRetries` times (0.5 s, 1 s, 2 s plus up to 250 ms jitter). On 429 it
  waits `Retry-After` (at most 60 s). A 409 with `Retry-After`
  (`idempotency_in_progress`: the same key is still running) waits and repeats
  the same key. Other 4xx are never retried.
- **Errors.** `ApiError` (`code`, `message` — the Persian message as sent —,
  `status`, `requestId`, `context`, `detail`) with subclasses
  `AuthenticationError` (401/403), `RateLimitError` (`retryAfter`) and
  `ShortError` (`lines`). Network or non-JSON failures after retries throw
  `TransportError` (alias `ConnectionError`). A product content answer over
  the API's limits throws `ContentLimitError` before anything is sent.
- **Lists.** `listStockNotices` returns `{data, hasMore}`; `listPrices` and
  `listRows` return `{data, pager}`.

## The `Site` helper

```js
import { Client, FileStore, Refusal, Site, toSiteCurrency } from 'seller360-site';

const client = new Client(process.env.S360_SITE_KEY);
const store = new FileStore('/var/lib/myshop/seller360'); // outside the web root

export const site = new Site(client, store, {
  // Required: write the site's stock for a row (product or variation id).
  async onStock(row, quantity, version) {
    await db.products.setStock(row, quantity);
  },

  // Optional: prices arrive in rials; null clears a field.
  async onPrice(row, price, version) {
    await db.products.setPrice(row, {
      regular: toSiteCurrency(price.regularPrice, 'IRT'),
      sale: toSiteCurrency(price.salePrice, 'IRT'),
      from: price.saleFrom,
      to: price.saleTo,
    });
  },

  // Optional: Shipped («ارسال شد») and Cancel («لغو») commands from the panel.
  async onOrderCommand({ command, order, action, lines }) {
    if (await db.orders.isCancelled(order)) {
      throw new Refusal('این سفارش پیش‌تر در سایت لغو شده است.');
    }
    await db.orders.setStatus(order, action === 'ship' ? 'completed' : 'cancelled');
  },

  // Optional: an order was paid after its hold expired and part of it was sold elsewhere.
  async onOrderShort({ order, lines }) {
    await notifySeller(order, lines);
  },

  // Optional: product content requests from the panel (see below).
  async onProductContent(rows) {
    return productContent(rows);
  },
}, { availabilityTtl: 0 });
```

| Method | What it does |
|---|---|
| `syncRows(rows)` | Registers rows (any iterable) in chunks of 500; returns `{written, paired, conflict, unpaired, suggested}`: `written` summed over the calls, the other four for the whole site after the last call. |
| `available(rows)` | `Map` of row → sellable units, `null` when unknown, unpaired or independent. Optional cache: `availabilityTtl` seconds. |
| `holdCheckout(cart, lines)` / `holdCart(cart, lines)` | Holds units; throws `ShortError` with each line. In observe mode the answer has `observe: true`. |
| `confirm(cart, order, lines, amounts)` | Records the payment with key `confirm-<order>`, so a doubled payment callback never confirms twice. |
| `ship(order, ref, lines)` / `returnUnits(order, ref, lines)` | Keys `ship-<order>-<ref>` / `return-<order>-<ref>`. |
| `cancel(order, lines?, key?)` | Cancels unshipped units (see below about `key`). |
| `handleWebhook(rawBody, signature, secret)` | Verifies, then under `store.lock("event:<id>")` skips a duplicate, dispatches and marks the id seen (only after success), so two deliveries at once dispatch once. |
| `applyStock(notice)` / `applyPrice(data)` | Apply a newer version under a lock, then acknowledge. |
| `runCommand(command)` | Under `store.lock("command:<id>")`: runs `onOrderCommand` once (stores `command_done:<id>`), reports the units, posts the result. |
| `runProductCommand(command)` | Under `store.lock("product_command:<id>")`: calls `onProductContent` with the rows, checks the limits (100 products, 500 variants), posts `done` (key `pcmd-result-<id>`) or `refused` on `Refusal` (key `pcmd-refused-<id>`). Returns the server's answer with `outcome`. |
| `recover()` | Catches up on everything missed and answers pending product commands; returns `{stock, prices, commands, productCommands}`. |
| `pushOrderHistory(orders)` | Imports past orders in chunks of ≤ 50 orders and ≤ 500 lines. |

**Stock and prices are versioned.** `applyStock` calls `onStock` only when the
version is newer than the one stored for that row, then always acknowledges
(acknowledging a stale version is harmless). It does not move `last_notice`:
only `recover()` does, to each notice it read and applied in order. If an
earlier notice was lost and a later one arrives by webhook, `recover()` still
fetches the lost one (re-reading the later one is harmless: stale, acked again).

**Order commands.** For `ship` with `lines: null` the helper reads the order and
ships each line's remaining units (`quantity - shipped - cancelled`) with ref
`cmd-<command>`; `cancel` cancels with key `cmd-cancel-<command>`; then it posts
`done`. Throwing `Refusal(reason)` posts `refused` with your formal Persian reason
(≤ 300 characters). Any other error propagates, so the webhook answers 5xx and
Seller 360 (or `recover()`) tries again.

**Why `cancel` wants a stable key.** An idempotency key is what makes a retried
request safe. `ship` and `returnUnits` build theirs from your shipment or return
id, but a cancellation has no natural id in the API. Pass your shop's own
cancellation id as `key` (for example `cancel-<order>-<refund id>`); without one
a random key is used, and a cancellation retried by your own code (not by the
library) would be applied twice.

## Webhook endpoint (Express)

The signature covers the exact bytes Seller 360 sent, so the route must read
the **raw body** with `express.raw` (not `express.json`):

```js
import express from 'express';
import { SignatureError } from 'seller360-site';
import { site } from './seller360-site.js';

const app = express();

app.post('/seller360/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    await site.handleWebhook(req.body, req.get('S360-Signature'), process.env.S360_WEBHOOK_SECRET);
    res.sendStatus(200);
  } catch (err) {
    if (err instanceof SignatureError) return res.sendStatus(400);
    console.error(err);
    res.sendStatus(500); // Seller 360 retries; recover() also catches up.
  }
});
```

`handleWebhook` verifies `S360-Signature` (any `v1` may match, so secret rotation
works; the timestamp must be within 300 seconds), skips an event id it has
already handled, dispatches `site.stock`, `site.price`, `site.order_command` and
`site.order_short`, ignores `site.ping` and unknown types, and returns the event.
Answering 2xx is your job. A framework-free version is in
[`examples/node-http-webhook.js`](examples/node-http-webhook.js).

## Recovery cron

Webhooks can be missed (deploys, outages). Run `recover()` every few minutes:

```js
// recover.js — */5 * * * * node /srv/shop/recover.js
import { site } from './seller360-site.js';

console.log(await site.recover()); // { stock: 3, prices: 0, commands: 1, productCommands: 0 }
```

It pages stock notices after `last_notice` (moving it after each applied
notice), reads **all** pending price
pages before acknowledging any (the pending list shrinks with each
acknowledgement), runs pending order commands, and (with `onProductContent`
or `onCreateProduct`) answers pending product commands of those actions.

## Product content requests

In the panel the seller can ask for the full content of some of the site's
products («درخواست دریافت اطلاعات»). Declare `content` to receive these
requests. There is no webhook for them: `recover()` polls
`GET /v1/site/product-commands` and answers each pending one, so the cron
above is all you need.

```js
const site = new Site(client, store, {
  onStock,
  async onProductContent(rows) {
    // rows: the requested row ids. Return one object per product.
    if (!(await catalogueAvailable())) {
      throw new Refusal('اطلاعات کالاها در حال حاضر در دسترس نیست.');
    }
    return [
      // A simple product: `group` is the row's own id; no variants.
      { group: '77', title: 'چسب برق', brand: 'برند نمونه',
        images: ['https://shop.example.ir/77.jpg'], weight: 40,
        url: 'https://shop.example.ir/product/77' },
      // A variable product: `group` is the product id, each variant a row.
      { group: '120', title: 'کلید کولر', categories: [['لوازم برقی', 'کلید و پریز']],
        dimensions: { length: 12, width: 8, height: 4 },
        variants: [
          { id: '1201', title: 'کلید کولر سفید', sku: 'PE1', attributes: { رنگ: 'سفید' } },
          { id: '1202', title: 'کلید کولر مشکی', sku: 'PE2', attributes: { رنگ: 'مشکی' } },
        ] },
    ];
  },
});
await client.declare(['price', 'order_command', 'content']);
```

One answer holds at most 100 products and 500 variants (and 30 images per
product), and the API does not allow splitting it: over the limits,
`runProductCommand()` throws `ContentLimitError` before sending anything;
refuse such a request instead. The answer's `outcome` lists the rows
`collected`, the rows `missing`, and the fields `dropped` per row.

## Creating products from Seller 360

The seller can move a product from Seller 360 to the site («انتقال کالا»): the
site makes it as a **draft** (never published), one variant per item of
`payload.variants`. Declare `product_command` to receive these requests; they
arrive only while observe mode is off and editing the site from Seller 360
(«ویرایش سایت از سلر ۳۶۰») is on, and they do not expire. Like content
requests they have no webhook: `recover()` polls for them.

```js
const site = new Site(client, store, {
  onStock,
  async onCreateProduct(payload, command) {
    // IDEMPOTENT PER COMMAND: a request read again after a lost answer must be
    // answered with the product already made for it, never a second product.
    const existing = await shop.findProductByMeta('s360_command', command);
    if (existing) return existing.answer();

    if (!(await shop.canCreateProducts())) {
      throw new Refusal('ساخت کالا در این سایت امکان‌پذیر نیست.');
    }
    const product = await shop.createDraft({
      title: payload.product.title,
      description: payload.product.description,
      brand: payload.product.brand,
      categories: payload.product.categories, // paths, top down
      images: payload.product.images,          // full URLs, the first is the main one
      meta: { s360_command: command },         // keep the command ID on what you make
    });
    const rows = [];
    for (const v of payload.variants) {
      const variant = await product.addVariant({
        title: v.title, sku: v.sku, barcode: v.barcode, attributes: v.attributes,
        image: v.image, weight: v.weight, dimensions: v.dimensions,
        price: toSiteCurrency(v.regular_price, 'IRT'), // rials → shop currency; null stays null
      });
      rows.push({ key: v.key, id: variant.id });     // key: the Seller 360 variant code (SV)
    }
    return { product: { group: product.id, url: product.editUrl }, rows };
  },
});
await client.declare(['price', 'order_command', 'content', 'product_command']);
```

**The callback must be idempotent per `command`.** Keep the command ID on the
product you make (a meta field, a column) and look it up first: if the answer
was lost and the same request is read again, return the product already made.
The helper runs the callback under `store.lock("product_command:<id>")` and
answers with key `pcmd-result-<id>` (`refused`: `pcmd-refused-<id>`), so two
runs at once do not overlap and the same answer gives the same result.

Return `{product: {group, url}, rows: [{key, id}]}`: `group` is the made
product's ID (the group of its rows), `url` its address (a draft's edit page),
and one row per variant `key`. Seller 360 pairs each row with its variant; the
answer's `outcome` lists `paired` rows, `held` rows (their variant was paired
with another row meanwhile, left for the seller) and the `product`. A `key`
that was not asked for is ignored. `regular_price` is in rials (or `null`):
convert it with `toSiteCurrency`. The raw call is
`client.postProductCommandResult(command, 'done', { product, rows }, key)`.

## Checkout: hold and confirm

```js
import { ShortError } from 'seller360-site';

// The buyer enters checkout.
try {
  const answer = await site.holdCheckout(cartId, [{ row: '1201', quantity: 2 }]);
  if (answer.observe) {
    // Observe mode: nothing was held or refused.
  }
} catch (err) {
  if (err instanceof ShortError) {
    showShortLines(err.lines); // [{row, quantity, available, why}]
  } else throw err;
}

// The payment gateway calls back (maybe twice): confirm is idempotent per order.
const confirmed = await site.confirm(cartId, '1001', [{ row: '1201', quantity: 2, unit_price: 1250000 }], {
  total: 2600000,
  subtotal: 2500000,
  shipping_total: 100000,
});
const shortLines = confirmed.lines.filter((l) => l.short);

// The cart is abandoned.
await client.release(cartId);
```

Amounts are integer rials. Convert from your shop's unit before sending, and use
`toSiteCurrency(rials, currency)` (IRR ×1, IRT ÷10, IRHR ÷1000, IRHT ÷10000,
rounded down) for prices you receive.

## Stores: writing your own

The helper keeps a little state: the applied version of each row
(`stock:<row>`, `price:<row>`), `last_notice`, and handled webhook ids
(`event:<id>`). `MemoryStore` is for tests; `FileStore(dir)` keeps one JSON file
written through a temporary file and a rename, and uses exclusive lock files:
the holder touches its lock file every 10 s while `fn` runs, and a lock file
not touched for 10 minutes (`staleAfter`) is treated as left by a dead process
and removed. Both remember the last 1000 event ids.

A store's `lock` must allow a different key to be locked inside it: the
webhook lock `event:<id>` holds `stock:<row>`, `price:<row>` or
`command:<id>` inside it.

In production, put the state in your shop's database. A store is any object
with these methods (sync or async):

```js
const store = {
  async get(key) { /* → integer or null */ },
  async set(key, value) { /* upsert an integer */ },
  async lock(key, fn) { /* mutual exclusion across processes while fn runs; return fn's result */ },
  async seen(eventId) { /* → boolean */ },
  async markSeen(eventId) { /* remember; keep 7 days if you can expire rows */ },
};
```

A PostgreSQL version with advisory locks is in
[`examples/custom-store.js`](examples/custom-store.js) (a nested lock takes a
second pool connection, so keep the pool larger than the number of webhook
requests handled at once). On MySQL use
`SELECT ... FOR UPDATE` inside a transaction; on SQLite `BEGIN IMMEDIATE`.

## Testing your integration

Every network call goes through one transport (`{ send(request) → response }`).
Pass a fake one to test without the network:

```js
const transport = {
  async send(request) {
    return { status: 200, headers: {}, body: JSON.stringify({ status: 'ok', data: { panel_id: 1 } }) };
  },
};
const client = new Client('test-key', { transport });
```

Run this library's own tests with `node --test`.

## Licence

MIT © Seller 360
