import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  computeSignature,
  FileStore,
  MemoryStore,
  Refusal,
  ShortError,
  SignatureError,
  Site,
  toSiteCurrency,
} from '../src/index.js';
import { FakeTransport, fail, makeClient, ok } from './helpers.js';

/** A fake API: `routes["METHOD /path"]` → (request) => response; unknown routes answer `{}`. */
function api(routes = {}) {
  return new FakeTransport((req) => {
    const handler = routes[`${req.method} ${req.path}`];
    return handler ? handler(req) : ok({});
  });
}

function makeSite(routes, callbacks = {}, options = {}) {
  const transport = api(routes);
  const { client } = makeClient(transport);
  const store = new MemoryStore();
  const calls = { stock: [], price: [], command: [], short: [] };
  const site = new Site(client, store, {
    onStock: (row, quantity, version) => { calls.stock.push([row, quantity, version]); },
    ...callbacks,
  }, options);
  return { site, store, transport, calls };
}

// --- syncRows / available -------------------------------------------------------------

test('syncRows chunks 1201 rows into 500/500/201, sums written, keeps the last site counts', async () => {
  const { site, transport } = makeSite({
    'PUT /v1/site/rows': (req) => ok({ written: req.json.rows.length, paired: 1, conflict: 0, unpaired: 2, suggested: 3 }),
  });
  function* rows() { for (let i = 0; i < 1201; i += 1) yield { id: String(i) }; }
  const total = await site.syncRows(rows());
  assert.deepEqual(transport.to('PUT', '/v1/site/rows').map((r) => r.json.rows.length), [500, 500, 201]);
  assert.deepEqual(total, { written: 1201, paired: 1, conflict: 0, unpaired: 2, suggested: 3 });
});

test('available maps rows to int or null, and caches with a TTL', async () => {
  let clock = 0;
  const { site, transport } = makeSite({
    'POST /v1/site/availability': () => ok([
      { row: '1', known: true, paired: true, available: 4 },
      { row: '2', known: false },
      { row: '3', known: true, paired: false, available: null },
    ]),
  }, {}, { availabilityTtl: 10, now: () => clock });
  const first = await site.available(['1', '2', '3']);
  assert.deepEqual([...first], [['1', 4], ['2', null], ['3', null]]);
  clock = 5000;
  await site.available(['1']);
  assert.equal(transport.requests.length, 1);
  clock = 11000;
  await site.available(['1']);
  assert.equal(transport.requests.length, 2);
});

// --- carts ----------------------------------------------------------------------------

test('holdCheckout throws ShortError; observe mode answers observe:true', async () => {
  const lines = [{ row: '1', quantity: 2, available: 0, why: 'short' }];
  const { site } = makeSite({ 'POST /v1/site/carts/c-1/hold': () => fail(409, 'short', 'کسری', { context: { lines } }) });
  await assert.rejects(site.holdCheckout('c-1', [{ row: '1', quantity: 2 }]), (e) => e instanceof ShortError && e.lines[0].why === 'short');

  const { site: observing, transport } = makeSite({
    'POST /v1/site/carts/c-2/hold': () => ok({ held: false, observe: true, lines: [{ row: '1', quantity: 2, available: null, why: '' }] }),
  });
  const answer = await observing.holdCart('c-2', [{ row: '1', quantity: 2 }]);
  assert.equal(answer.observe, true);
  assert.equal(transport.requests[0].json.stage, 'cart');
});

test('confirm, ship and returnUnits use stable idempotency keys', async () => {
  const { site, transport } = makeSite();
  await site.confirm('c-1', '1001', [{ row: '1', quantity: 1, unit_price: 100 }], { total: 100 });
  await site.ship('1001', 's1', [{ row: '1', quantity: 1 }]);
  await site.returnUnits('1001', 'r1', [{ row: '1', quantity: 1 }]);
  await site.cancel('1001', null, 'cancel-55');
  const keys = transport.requests.map((r) => r.headers['Idempotency-Key']);
  assert.deepEqual(keys, ['confirm-1001', 'ship-1001-s1', 'return-1001-r1', 'cancel-55']);
  assert.deepEqual(transport.requests[0].json, { order: '1001', lines: [{ row: '1', quantity: 1, unit_price: 100 }], amounts: { total: 100 } });
  assert.deepEqual(transport.requests[3].json, {});
});

// --- applyStock -----------------------------------------------------------------------

test('applyStock: newer applies and acks; older/equal does not call onStock but acks; last_notice advances', async () => {
  const { site, store, transport, calls } = makeSite();
  assert.deepEqual(await site.applyStock({ row: '1201', version: 3, quantity: 4, notice_id: 77 }), { applied: true });
  assert.deepEqual(calls.stock, [['1201', 4, 3]]);
  assert.equal(await store.get('stock:1201'), 3);
  assert.equal(await store.get('last_notice'), 77);

  assert.deepEqual(await site.applyStock({ row: '1201', version: 3, quantity: 9, notice_id: 78 }), { applied: false });
  assert.deepEqual(await site.applyStock({ row: '1201', version: 2, quantity: 9, notice_id: 70 }), { applied: false });
  assert.equal(calls.stock.length, 1);
  assert.equal(await store.get('last_notice'), 78);

  const acks = transport.to('POST', '/v1/site/stock-notices/ack').map((r) => r.json);
  assert.deepEqual(acks, [{ row: '1201', version: 3 }, { row: '1201', version: 3 }, { row: '1201', version: 2 }]);
});

test('applyPrice passes camelCase rials and acks; toSiteCurrency divides', async () => {
  const prices = [];
  const { site, transport } = makeSite({}, { onPrice: (row, price, version) => { prices.push([row, price, version]); } });
  await site.applyPrice({ row: '1', version: 5, regular_price: 12500000, sale_price: null, sale_from: null, sale_to: null });
  await site.applyPrice({ row: '1', version: 4, regular_price: 1, sale_price: null, sale_from: null, sale_to: null });
  assert.deepEqual(prices, [['1', { regularPrice: 12500000, salePrice: null, saleFrom: null, saleTo: null }, 5]]);
  assert.equal(transport.to('POST', '/v1/site/prices/ack').length, 2);
  assert.equal(toSiteCurrency(12345, 'IRT'), 1234);
  assert.equal(toSiteCurrency(12345, 'IRR'), 12345);
  assert.equal(toSiteCurrency(12345, 'IRHR'), 12);
  assert.equal(toSiteCurrency(12345, 'IRHT'), 1);
  assert.equal(toSiteCurrency(null, 'IRT'), null);
  assert.throws(() => toSiteCurrency(1, 'USD'), RangeError);
});

// --- runCommand -----------------------------------------------------------------------

test('runCommand: ship with lines:null ships remaining units with ref cmd-<id>', async () => {
  const seen = [];
  const { site, transport } = makeSite({
    'GET /v1/site/orders/1001': () => ok({
      order: '1001',
      short: false,
      lines: [
        { row: '1', quantity: 3, shipped: 1, cancelled: 0, returned: 0, short: false, held: true },
        { row: '2', quantity: 2, shipped: 1, cancelled: 1, returned: 0, short: false, held: true },
        { row: '3', quantity: 5, shipped: 0, cancelled: 1, returned: 0, short: false, held: true },
      ],
    }),
  }, { onOrderCommand: (cmd) => { seen.push(cmd); } });
  const result = await site.runCommand({ command: 'cmd_9', order: '1001', action: 'ship', lines: null });
  assert.equal(result, 'done');
  assert.deepEqual(seen, [{ command: 'cmd_9', order: '1001', action: 'ship', lines: null }]);
  const [ship] = transport.to('POST', '/v1/site/orders/1001/ship');
  assert.deepEqual(ship.json, { ref: 'cmd-cmd_9', lines: [{ row: '1', quantity: 2 }, { row: '3', quantity: 4 }] });
  assert.equal(ship.headers['Idempotency-Key'], 'cmd-ship-cmd_9');
  const [res] = transport.to('POST', '/v1/site/order-commands/cmd_9/result');
  assert.deepEqual(res.json, { status: 'done' });
});

test('runCommand: cancel uses cmd-cancel-<id>', async () => {
  const { site, transport } = makeSite({}, { onOrderCommand: () => {} });
  await site.runCommand({ command: 'cmd_2', order: '7', action: 'cancel', lines: [{ row: '1', quantity: 1 }] });
  const [cancel] = transport.to('POST', '/v1/site/orders/7/cancel');
  assert.deepEqual(cancel.json, { lines: [{ row: '1', quantity: 1 }] });
  assert.equal(cancel.headers['Idempotency-Key'], 'cmd-cancel-cmd_2');
});

test('runCommand: Refusal posts refused with the reason, nothing shipped', async () => {
  const reason = 'این سفارش پیش‌تر در سایت لغو شده است.';
  const { site, transport } = makeSite({}, { onOrderCommand: () => { throw new Refusal(reason); } });
  assert.equal(await site.runCommand({ command: 'cmd_3', order: '1001', action: 'ship', lines: null }), 'refused');
  assert.equal(transport.to('POST', '/v1/site/orders/1001/ship').length, 0);
  assert.deepEqual(transport.to('POST', '/v1/site/order-commands/cmd_3/result')[0].json, { status: 'refused', reason });
});

test('runCommand: command_closed is tolerated; other errors propagate', async () => {
  const { site } = makeSite({
    'POST /v1/site/order-commands/cmd_4/result': () => fail(409, 'command_closed', 'بسته شده'),
  }, { onOrderCommand: () => {} });
  assert.equal(await site.runCommand({ command: 'cmd_4', order: '1', action: 'ship', lines: [{ row: '1', quantity: 1 }] }), 'done');

  const { site: broken } = makeSite({}, { onOrderCommand: () => { throw new Error('db down'); } });
  await assert.rejects(broken.runCommand({ command: 'cmd_5', order: '1', action: 'ship', lines: null }), /db down/);
});

// --- recover --------------------------------------------------------------------------

test('recover: stock pages until hasMore is false; prices read all pages, then ack; commands run', async () => {
  const notices = [
    [{ notice_id: 1, row: 'a', version: 1, quantity: 1, acked: false }, { notice_id: 2, row: 'b', version: 1, quantity: 2, acked: false }],
    [{ notice_id: 3, row: 'a', version: 2, quantity: 5, acked: false }],
  ];
  const order = [];
  const { site, store, transport, calls } = makeSite({
    'GET /v1/site/stock-notices': (req) => {
      const page = req.query.after === '0' ? 0 : 1;
      return ok(notices[page], { has_more: page === 0 });
    },
    'GET /v1/site/prices': (req) => {
      order.push(`list:${req.query.page}`);
      const rows = { 1: [{ row: 'a', version: 1 }, { row: 'b', version: 1 }], 2: [{ row: 'c', version: 1 }] }[req.query.page];
      return ok(rows.map((r) => ({ ...r, regular_price: 10, sale_price: null, sale_from: null, sale_to: null })), { pager: { page: Number(req.query.page), item_per_page: 2, total_pages: 2, total_rows: 3 } });
    },
    'POST /v1/site/prices/ack': (req) => { order.push(`ack:${req.json.row}`); return ok({ applied: true, current_version: 1 }); },
    'GET /v1/site/order-commands': () => ok([{ command: 'cmd_1', order: '9', action: 'cancel', lines: null, state: 'pending' }]),
  }, { onPrice: () => {}, onOrderCommand: () => {} });

  const counts = await site.recover();
  assert.deepEqual(counts, { stock: 3, prices: 3, commands: 1 });
  assert.deepEqual(transport.to('GET', '/v1/site/stock-notices').map((r) => r.query), [{ after: '0', limit: '200' }, { after: '2', limit: '200' }]);
  assert.deepEqual(calls.stock, [['a', 1, 1], ['b', 2, 1], ['a', 5, 2]]);
  assert.equal(await store.get('last_notice'), 3);
  assert.deepEqual(order, ['list:1', 'list:2', 'ack:a', 'ack:b', 'ack:c']);
  assert.deepEqual(transport.to('GET', '/v1/site/prices')[0].query, { pending: '1', page: '1', size: '500' });
  assert.equal(transport.to('POST', '/v1/site/orders/9/cancel').length, 1);
});

test('recover skips prices and commands without their callbacks', async () => {
  const { site, transport } = makeSite({ 'GET /v1/site/stock-notices': () => ok([], { has_more: false }) });
  assert.deepEqual(await site.recover(), { stock: 0, prices: 0, commands: 0 });
  assert.deepEqual(transport.requests.map((r) => r.path), ['/v1/site/stock-notices']);
});

// --- webhooks -------------------------------------------------------------------------

const SECRET = 'whsec_test_seller360';
function signed(event, at = Math.floor(Date.now() / 1000)) {
  const body = Buffer.from(JSON.stringify(event));
  return { body, header: `t=${at},v1=${computeSignature(SECRET, at, body)}` };
}

test('handleWebhook verifies, dispatches site.stock and skips a seen event id', async () => {
  const { site, calls, transport } = makeSite();
  const { body, header } = signed({ id: 'evt_1', type: 'site.stock', data: { notice_id: 5, row: '1', version: 2, quantity: 7 } });
  const event = await site.handleWebhook(body, header, SECRET);
  assert.equal(event.id, 'evt_1');
  await site.handleWebhook(body, header, SECRET);
  assert.deepEqual(calls.stock, [['1', 7, 2]]);
  assert.equal(transport.to('POST', '/v1/site/stock-notices/ack').length, 1);
});

test('handleWebhook dispatches order_short, price, order_command; ignores ping and unknown types', async () => {
  const got = [];
  const { site, transport } = makeSite({}, {
    onPrice: (row) => got.push(`price:${row}`),
    onOrderCommand: (c) => got.push(`cmd:${c.command}`),
    onOrderShort: (data, envelope) => got.push(`short:${data.order}:${envelope.id}`),
  });
  const events = [
    { id: 'e1', type: 'site.order_short', data: { order: '1001', lines: [] } },
    { id: 'e2', type: 'site.price', data: { row: '1', version: 1, regular_price: 1, sale_price: null, sale_from: null, sale_to: null } },
    { id: 'e3', type: 'site.order_command', data: { command: 'cmd_7', order: '1', action: 'cancel', lines: null } },
    { id: 'e4', type: 'site.ping', data: { message: 'سلام' } },
    { id: 'e5', type: 'site.future_thing', data: {} },
  ];
  for (const e of events) {
    const { body, header } = signed(e);
    await site.handleWebhook(body.toString('utf8'), header, SECRET);
  }
  assert.deepEqual(got, ['short:1001:e1', 'price:1', 'cmd:cmd_7']);
  assert.equal(transport.to('POST', '/v1/site/order-commands/cmd_7/result').length, 1);
});

test('handleWebhook rejects a bad signature and does not mark a failed event as seen', async () => {
  let fails = true;
  const { site, calls } = makeSite({}, {
    onStock: (row) => { if (fails) throw new Error('shop db down'); calls.stock.push(row); },
  });
  const { body, header } = signed({ id: 'evt_9', type: 'site.stock', data: { notice_id: 1, row: '1', version: 1, quantity: 1 } });
  await assert.rejects(site.handleWebhook(body, header, 'whsec_wrong'), SignatureError);
  await assert.rejects(site.handleWebhook(body, header, SECRET), /shop db down/);
  fails = false;
  await site.handleWebhook(body, header, SECRET);
  assert.deepEqual(calls.stock, ['1']);
});

// --- order history --------------------------------------------------------------------

test('pushOrderHistory chunks by 50 orders and 500 lines and merges results', async () => {
  const { site, transport } = makeSite({
    'PUT /v1/site/order-history': (req) => ok({
      orders: req.json.orders.map((o) => ({ ref: o.ref, result: 'saved' })),
      counts: { saved: req.json.orders.length, duplicate: 0 },
    }),
  });
  const orders = [];
  for (let i = 0; i < 60; i += 1) orders.push({ ref: String(i), lines: [{ line_id: 'x', quantity: 1 }] });
  for (let i = 60; i < 63; i += 1) orders.push({ ref: String(i), lines: Array.from({ length: 200 }, () => ({ line_id: 'y', quantity: 1 })) });
  const merged = await site.pushOrderHistory(orders);
  const sizes = transport.to('PUT', '/v1/site/order-history').map((r) => [r.json.orders.length, r.json.orders.reduce((n, o) => n + o.lines.length, 0)]);
  assert.deepEqual(sizes, [[50, 50], [12, 410], [1, 200]]);
  assert.equal(merged.orders.length, 63);
  assert.deepEqual(merged.counts, { saved: 63, duplicate: 0 });
});

// --- stores ---------------------------------------------------------------------------

test('MemoryStore lock serialises the same key and keeps the last 1000 event ids', async () => {
  const store = new MemoryStore();
  const order = [];
  await Promise.all([
    store.lock('k', async () => { order.push('a1'); await new Promise((r) => setImmediate(r)); order.push('a2'); }),
    store.lock('k', async () => { order.push('b1'); }),
  ]);
  assert.deepEqual(order, ['a1', 'a2', 'b1']);
  for (let i = 0; i < 1001; i += 1) store.markSeen(`event:${i}`);
  assert.equal(store.seen('event:0'), false);
  assert.equal(store.seen('event:1000'), true);
});

test('FileStore keeps values and seen ids on disk and serialises locks', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 's360-'));
  try {
    const store = new FileStore(dir);
    assert.equal(await store.get('stock:1'), null);
    await store.set('stock:1', 4);
    await store.markSeen('event:evt_1');
    const again = new FileStore(dir);
    assert.equal(await again.get('stock:1'), 4);
    assert.equal(await again.seen('event:evt_1'), true);
    const order = [];
    await Promise.all([
      store.lock('stock:1', async () => { order.push('a1'); await new Promise((r) => setTimeout(r, 20)); order.push('a2'); }),
      again.lock('stock:1', async () => { order.push('b1'); }),
    ]);
    // Either holder may win, but the other never runs inside the first one's critical section.
    assert.ok(order.join() === 'a1,a2,b1' || order.join() === 'b1,a1,a2', order.join());
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.set(`k${i}`, i)));
    for (let i = 0; i < 20; i += 1) assert.equal(await store.get(`k${i}`), i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Site needs onStock', () => {
  const { client } = makeClient(api());
  assert.throws(() => new Site(client, new MemoryStore(), {}), /onStock/);
});
