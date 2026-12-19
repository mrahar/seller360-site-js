import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ApiError,
  AuthenticationError,
  Client,
  RateLimitError,
  ShortError,
  TransportError,
  USER_AGENT,
} from '../src/index.js';
import { FakeTransport, fail, makeClient, ok, queue } from './helpers.js';

test('headers: bearer key, JSON, User-Agent', async () => {
  const t = queue(ok({ panel_id: 42 }));
  const { client } = makeClient(t);
  assert.deepEqual(await client.me(), { panel_id: 42 });
  const [r] = t.requests;
  assert.equal(r.method, 'GET');
  assert.equal(r.url, 'https://api.seller360.ir/v1/site/me');
  assert.equal(r.headers.Authorization, 'Bearer s360_site_test_key');
  assert.equal(r.headers.Accept, 'application/json');
  assert.equal(r.headers['User-Agent'], USER_AGENT);
  assert.equal(USER_AGENT, 'seller360-site-js/0.1.0');
  assert.equal(r.headers['Idempotency-Key'], undefined);
  assert.equal(r.timeout, 15);
});

test('idempotency key is sent on writes and is a 32-char hex by default', async () => {
  const t = queue(ok({ written: 1 }), ok({ applied: true }), ok({ released: 1 }));
  const { client } = makeClient(t);
  await client.putRows([{ id: '1' }]);
  await client.ackStock('1', 3);
  await client.release('c-1', null, 'my-release-key');
  assert.match(t.requests[0].headers['Idempotency-Key'], /^[0-9a-f]{32}$/);
  assert.match(t.requests[1].headers['Idempotency-Key'], /^[0-9a-f]{32}$/);
  assert.notEqual(t.requests[0].headers['Idempotency-Key'], t.requests[1].headers['Idempotency-Key']);
  assert.equal(t.requests[2].headers['Idempotency-Key'], 'my-release-key');
  assert.deepEqual(t.requests[2].json, {});
});

test('idempotency key is absent on availability (a read)', async () => {
  const t = queue(ok([{ row: '1', known: true, paired: true, available: 4 }]));
  const { client } = makeClient(t);
  const answer = await client.availabilityRaw(['1']);
  assert.deepEqual(answer, [{ row: '1', known: true, paired: true, available: 4 }]);
  assert.equal(t.requests[0].method, 'POST');
  assert.equal(t.requests[0].headers['Idempotency-Key'], undefined);
});

test('retry on 503 then success, reusing the same idempotency key', async () => {
  const t = queue(fail(503, 'unavailable'), { status: 502, headers: {}, body: '<html>bad gateway</html>' }, ok({ order: '1001', ref: 'r1', kind: 'ship' }));
  const { client, sleeps } = makeClient(t);
  const answer = await client.shipRaw('1001', 'r1', [{ row: '1', quantity: 1 }]);
  assert.equal(answer.kind, 'ship');
  assert.equal(t.requests.length, 3);
  const keys = new Set(t.requests.map((r) => r.headers['Idempotency-Key']));
  assert.equal(keys.size, 1);
  assert.deepEqual(sleeps, [500, 1000]);
});

test('network error is retried; persistent failure becomes TransportError', async () => {
  const t = queue(new Error('ECONNRESET'), ok({ released: 1 }));
  const { client, sleeps } = makeClient(t);
  assert.deepEqual(await client.release('c'), { released: 1 });
  assert.deepEqual(sleeps, [500]);

  const down = new FakeTransport(() => { throw new Error('timeout'); });
  const { client: c2, sleeps: s2 } = makeClient(down);
  await assert.rejects(c2.me(), TransportError);
  assert.equal(down.requests.length, 4);
  assert.deepEqual(s2, [500, 1000, 2000]);
});

test('backoff jitter stays within 250 ms', async () => {
  const t = queue(fail(504, 'x'), ok({}));
  const { client, sleeps } = makeClient(t, { random: () => 0.999 });
  await client.me();
  assert.ok(sleeps[0] >= 500 && sleeps[0] < 750);
});

test('409 idempotency_in_progress waits Retry-After and repeats the same key; a plain 409 is not retried', async () => {
  const t = queue(
    fail(409, 'idempotency_in_progress', 'در حال انجام', {}, { 'Retry-After': '2' }),
    ok({ applied: true, current_version: 3 }),
  );
  const { client, sleeps } = makeClient(t);
  assert.deepEqual(await client.ackStock('1201', 3), { applied: true, current_version: 3 });
  assert.deepEqual(sleeps, [2000]);
  assert.equal(new Set(t.requests.map((r) => r.headers['Idempotency-Key'])).size, 1);

  const plain = queue(fail(409, 'key_reused', 'تکراری'));
  const { client: c2, sleeps: s2 } = makeClient(plain);
  await assert.rejects(c2.ackStock('1201', 3), (err) => err.code === 'key_reused');
  assert.deepEqual(s2, []);
});

test('429 honours Retry-After (capped at 60 s) and ends in RateLimitError', async () => {
  const t = queue(
    fail(429, 'rate_limited', 'محدودیت', {}, { 'retry-after': '7' }),
    fail(429, 'rate_limited', 'محدودیت', {}, { 'Retry-After': '600' }),
    ok({ panel_id: 1 }),
  );
  const { client, sleeps } = makeClient(t);
  await client.me();
  assert.deepEqual(sleeps, [7000, 60000]);

  const always = new FakeTransport(() => fail(429, 'rate_limited', 'محدودیت', {}, { 'retry-after': '3' }));
  const { client: c2 } = makeClient(always, { maxRetries: 1 });
  await assert.rejects(c2.me(), (err) => err instanceof RateLimitError && err.retryAfter === 3 && err.status === 429);
});

test('400 → ApiError with the Persian message, not retried', async () => {
  const message = 'فهرست ردیف‌ها معتبر نیست.';
  const t = queue(fail(400, 'invalid_rows', message, { detail: 'rows[0].id', context: { index: 0 } }));
  const { client, sleeps } = makeClient(t);
  await assert.rejects(client.putRows([{}]), (err) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.code, 'invalid_rows');
    assert.equal(err.message, message);
    assert.equal(err.status, 400);
    assert.equal(err.requestId, 'req_1');
    assert.equal(err.detail, 'rows[0].id');
    assert.deepEqual(err.context, { index: 0 });
    return true;
  });
  assert.equal(t.requests.length, 1);
  assert.deepEqual(sleeps, []);
});

test('401/403 → AuthenticationError', async () => {
  const { client } = makeClient(queue(fail(401, 'invalid_api_key'), fail(403, 'scope_missing')));
  await assert.rejects(client.me(), AuthenticationError);
  await assert.rejects(client.me(), AuthenticationError);
});

test('short → ShortError with lines', async () => {
  const lines = [{ row: '1', quantity: 3, available: 1, why: 'short' }, { row: '2', quantity: 1, available: 5, why: '' }];
  const t = queue(fail(409, 'short', 'موجودی کافی نیست.', { context: { lines } }));
  const { client } = makeClient(t);
  await assert.rejects(client.holdRaw('c-1', 'checkout', [{ row: '1', quantity: 3 }]), (err) => {
    assert.ok(err instanceof ShortError);
    assert.ok(err instanceof ApiError);
    assert.deepEqual(err.lines, lines);
    return true;
  });
  assert.deepEqual(t.requests[0].json, { stage: 'checkout', lines: [{ row: '1', quantity: 3 }] });
});

test('non-JSON 200 → TransportError', async () => {
  const { client } = makeClient(queue({ status: 200, headers: {}, body: 'not json' }));
  await assert.rejects(client.me(), TransportError);
});

test('has_more and pager are returned with data', async () => {
  const t = queue(ok([{ notice_id: 1 }], { has_more: true }), ok([{ row: '1' }], { pager: { page: 1, total_pages: 1 } }));
  const { client } = makeClient(t);
  assert.deepEqual(await client.listStockNotices(5, 200), { data: [{ notice_id: 1 }], hasMore: true });
  assert.deepEqual(t.requests[0].query, { after: '5', limit: '200' });
  assert.deepEqual(await client.listPrices(true, 2), { data: [{ row: '1' }], pager: { page: 1, total_pages: 1 } });
  assert.deepEqual(t.requests[1].query, { pending: '1', page: '2' });
});

test('path parameters are percent-encoded', async () => {
  const t = queue(ok({}), ok({}), ok({}));
  const { client } = makeClient(t);
  await client.getCart('c/1 ?x');
  await client.getOrder('ف-1');
  await client.postCommandResult('cmd_1', 'refused', 'دلیل');
  assert.equal(t.requests[0].url, 'https://api.seller360.ir/v1/site/carts/c%2F1%20%3Fx');
  assert.equal(t.requests[1].path, `/v1/site/orders/${encodeURIComponent('ف-1')}`);
  assert.deepEqual(t.requests[2].json, { status: 'refused', reason: 'دلیل' });
});

test('declare keeps currency optional', async () => {
  const t = queue(ok({}), ok({}));
  const { client } = makeClient(t);
  await client.declare(['price']);
  await client.declare(['price', 'order_command'], 'IRT');
  assert.deepEqual(t.requests[0].json, { accepts: ['price'] });
  assert.deepEqual(t.requests[1].json, { accepts: ['price', 'order_command'], currency: 'IRT' });
  assert.equal(t.requests[0].method, 'PUT');
});

test('constructor needs a key and a server', () => {
  assert.throws(() => new Client(''), TypeError);
  const saved = globalThis.process;
  try {
    // Simulate a browser-like runtime without `process`.
    Object.defineProperty(globalThis, 'process', { value: undefined, configurable: true, writable: true });
    assert.throws(() => new Client('k'), /server-side only/);
  } finally {
    Object.defineProperty(globalThis, 'process', { value: saved, configurable: true, writable: true });
  }
});
