import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ApiError, ContentLimitError, MemoryStore, Refusal, Seller360Error, Site } from '../src/index.js';
import { FakeTransport, fail, makeClient, ok, queue } from './helpers.js';

/** A MemoryStore that records the keys it was locked with. */
class LockRecordingStore extends MemoryStore {
  constructor() {
    super();
    this.locks = [];
  }

  lock(key, fn) {
    this.locks.push(key);
    return super.lock(key, fn);
  }
}

/** A fake API: `routes["METHOD /path"]` → (request) => response; unknown routes fail the test. */
function api(routes) {
  return new FakeTransport((req) => {
    const handler = routes[`${req.method} ${req.path}`];
    if (!handler) throw new Error(`unexpected ${req.method} ${req.path}`);
    return handler(req);
  });
}

function contentSite(transport, onProductContent, store = new MemoryStore()) {
  const { client } = makeClient(transport);
  const callbacks = { onStock: () => {} };
  if (onProductContent) callbacks.onProductContent = onProductContent;
  return new Site(client, store, callbacks);
}

const doneRow = (command, rows, collected) => ({
  command,
  action: 'send_content',
  rows,
  state: 'done',
  reason: null,
  outcome: { collected, missing: rows.filter((r) => !collected.includes(r)), dropped: {} },
  created_at: '2026-12-20T10:02:11+03:30',
});

const SIMPLE = { group: '77', title: 'چسب برق', images: ['https://shop.example.ir/77.jpg'], weight: 40 };
const VARIABLE = {
  group: '120',
  title: 'کلید کولر',
  categories: [['لوازم برقی', 'کلید و پریز']],
  dimensions: { length: 12, width: 8, height: 4 },
  variants: [
    { id: '1201', title: 'سفید', attributes: { رنگ: 'سفید' } },
    { id: '1202', title: 'مشکی', attributes: { رنگ: 'مشکی' } },
  ],
};

// --- Layer 2 ---------------------------------------------------------------------------

test('listProductCommands reads GET /v1/site/product-commands with an optional state', async () => {
  const row = { command: 'pcmd_1', action: 'send_content', rows: ['1201'], state: 'pending', reason: null, outcome: null, created_at: '2026-12-20T10:02:11+03:30' };
  const transport = queue(ok([row]), ok([]));
  const { client } = makeClient(transport);
  assert.deepEqual(await client.listProductCommands(), [row]);
  await client.listProductCommands('pending');
  assert.equal(transport.requests[0].method, 'GET');
  assert.equal(transport.requests[0].path, '/v1/site/product-commands');
  assert.deepEqual(transport.requests[0].query, {});
  assert.deepEqual(transport.requests[1].query, { state: 'pending' });
  assert.equal(transport.requests[0].headers['Idempotency-Key'], undefined);
});

test('postProductCommandResult sends products for done, the reason for refused, with the given key', async () => {
  const transport = queue(ok({}), ok({}), ok({}));
  const { client } = makeClient(transport);
  await client.postProductCommandResult('pcmd/1', 'done', [{ group: '120', title: 'کلید' }], 'k-done');
  await client.postProductCommandResult('pcmd_2', 'refused', 'اطلاعات این کالاها در سایت موجود نیست.', 'k-refused');
  await client.postProductCommandResult('pcmd_3', 'done', []);
  const [a, b, c] = transport.requests;
  assert.equal(a.method, 'POST');
  assert.equal(a.path, '/v1/site/product-commands/pcmd%2F1/result');
  assert.deepEqual(a.json, { status: 'done', products: [{ group: '120', title: 'کلید' }] });
  assert.equal(a.headers['Idempotency-Key'], 'k-done');
  assert.deepEqual(b.json, { status: 'refused', reason: 'اطلاعات این کالاها در سایت موجود نیست.' });
  assert.equal(b.headers['Idempotency-Key'], 'k-refused');
  assert.deepEqual(c.json, { status: 'done', products: [] });
  assert.match(c.headers['Idempotency-Key'], /^[0-9a-f]{32}$/);
});

// --- Layer 3 ---------------------------------------------------------------------------

test('runProductCommand posts simple and variable products done with key pcmd-result-<id>', async () => {
  const transport = api({
    'POST /v1/site/product-commands/pcmd_a/result': () => ok(doneRow('pcmd_a', ['77', '1201', '1202'], ['77', '1201', '1202'])),
  });
  const store = new LockRecordingStore();
  const seen = [];
  const site = contentSite(transport, async (rows) => { seen.push(rows); return [SIMPLE, VARIABLE]; }, store);
  const answer = await site.runProductCommand({ command: 'pcmd_a', action: 'send_content', rows: ['77', 1201, '1202'], state: 'pending' });
  assert.deepEqual(seen, [['77', '1201', '1202']]);
  assert.deepEqual(store.locks, ['product_command:pcmd_a']);
  assert.equal(transport.requests.length, 1);
  assert.deepEqual(transport.requests[0].json, { status: 'done', products: [SIMPLE, VARIABLE] });
  assert.equal(transport.requests[0].headers['Idempotency-Key'], 'pcmd-result-pcmd_a');
  assert.equal(answer.state, 'done');
  assert.deepEqual(answer.outcome.collected, ['77', '1201', '1202']);
});

test('runProductCommand: a Refusal posts refused with key pcmd-refused-<id>', async () => {
  const transport = api({
    'POST /v1/site/product-commands/pcmd_r/result': () => ok({ command: 'pcmd_r', state: 'refused', reason: 'x', outcome: null }),
  });
  const site = contentSite(transport, () => { throw new Refusal('اطلاعات این کالاها در سایت موجود نیست.'); });
  const answer = await site.runProductCommand({ command: 'pcmd_r', action: 'send_content', rows: ['1'] });
  assert.deepEqual(transport.requests[0].json, { status: 'refused', reason: 'اطلاعات این کالاها در سایت موجود نیست.' });
  assert.equal(transport.requests[0].headers['Idempotency-Key'], 'pcmd-refused-pcmd_r');
  assert.equal(answer.state, 'refused');
});

test('runProductCommand: command_closed is success; other errors are thrown', async () => {
  const transport = api({
    'POST /v1/site/product-commands/pcmd_c/result': () => fail(409, 'command_closed'),
    'POST /v1/site/product-commands/pcmd_x/result': () => fail(400, 'invalid_result'),
  });
  const site = contentSite(transport, () => [{ group: '1' }]);
  assert.equal(await site.runProductCommand({ command: 'pcmd_c', action: 'send_content', rows: ['1'] }), null);
  await assert.rejects(
    site.runProductCommand({ command: 'pcmd_x', action: 'send_content', rows: ['1'] }),
    (e) => e instanceof ApiError && e.code === 'invalid_result',
  );
});

test('runProductCommand: over 100 products or 500 variants throws before any request', async () => {
  const transport = api({
    'POST /v1/site/product-commands/pcmd_ok/result': () => ok(doneRow('pcmd_ok', ['1'], ['1'])),
  });
  const many = Array.from({ length: 101 }, (_, i) => ({ group: String(i) }));
  await assert.rejects(
    contentSite(transport, () => many).runProductCommand({ command: 'pcmd_l', rows: ['1'] }),
    (e) => e instanceof ContentLimitError && e.products === 101,
  );
  const variants = Array.from({ length: 501 }, (_, i) => ({ id: String(i) }));
  const two = [{ group: 'a', variants: variants.slice(0, 300) }, { group: 'b', variants: variants.slice(300) }];
  await assert.rejects(
    contentSite(transport, () => two).runProductCommand({ command: 'pcmd_v', rows: ['1'] }),
    (e) => e instanceof ContentLimitError && e instanceof Seller360Error && e.variants === 501,
  );
  assert.equal(transport.requests.length, 0, 'nothing sent');

  // Exactly at the limits is allowed.
  const atLimit = [{ group: 'a', variants: variants.slice(0, 500) }];
  const answer = await contentSite(transport, () => atLimit).runProductCommand({ command: 'pcmd_ok', rows: ['1'] });
  assert.equal(answer.state, 'done');
});

test('runProductCommand: without onProductContent, or for another action, nothing is done', async () => {
  const transport = api({});
  assert.equal(await contentSite(transport, null).runProductCommand({ command: 'pcmd_n', rows: ['1'] }), null);
  const called = [];
  const site = contentSite(transport, (rows) => { called.push(rows); return []; });
  assert.equal(await site.runProductCommand({ command: 'pcmd_f', action: 'future_action', rows: ['1'] }), null);
  assert.deepEqual(called, []);
  assert.equal(transport.requests.length, 0);
});

// --- Recovery --------------------------------------------------------------------------

test('recover answers pending product commands and counts them', async () => {
  const asked = [];
  const transport = api({
    'GET /v1/site/stock-notices': () => ok([], { has_more: false }),
    'GET /v1/site/product-commands': (req) => {
      assert.deepEqual(req.query, { state: 'pending' });
      return ok([
        { command: 'pcmd_1', action: 'send_content', rows: ['1201'], state: 'pending' },
        { command: 'pcmd_2', action: 'send_content', rows: ['1202'], state: 'done' },
        { command: 'pcmd_3', action: 'later_action', rows: ['1203'], state: 'pending' },
      ]);
    },
    'POST /v1/site/product-commands/pcmd_1/result': () => ok(doneRow('pcmd_1', ['1201'], ['1201'])),
  });
  const site = contentSite(transport, (rows) => { asked.push(rows); return [{ group: '120', variants: [{ id: '1201' }] }]; });
  assert.deepEqual(await site.recover(), { stock: 0, prices: 0, commands: 0, productCommands: 1 });
  assert.deepEqual(asked, [['1201']]);
  assert.deepEqual(transport.requests.map((r) => `${r.method} ${r.path}`), [
    'GET /v1/site/stock-notices',
    'GET /v1/site/product-commands',
    'POST /v1/site/product-commands/pcmd_1/result',
  ]);
});

test('recover does not poll product commands without onProductContent', async () => {
  const transport = api({ 'GET /v1/site/stock-notices': () => ok([], { has_more: false }) });
  const counts = await contentSite(transport, null).recover();
  assert.equal(counts.productCommands, 0);
  assert.deepEqual(transport.requests.map((r) => r.path), ['/v1/site/stock-notices']);
});
