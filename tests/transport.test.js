import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Client, FetchTransport, TransportError } from '../src/index.js';

test('FetchTransport passes the request and lower-cases response headers', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response('{"status":"ok","data":{"x":1}}', { status: 200, headers: { 'Retry-After': '3' } });
  };
  const res = await new FetchTransport({ fetch: fakeFetch }).send({
    method: 'POST', url: 'https://api.example/v1/site/me', headers: { A: 'b' }, body: '{}', timeout: 5,
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers['retry-after'], '3');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, '{}');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test('FetchTransport aborts on timeout and the client reports TransportError', async () => {
  const hanging = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const client = new Client('k', {
    transport: new FetchTransport({ fetch: hanging }),
    timeout: 0.01,
    maxRetries: 1,
    sleep: async () => {},
  });
  await assert.rejects(client.me(), TransportError);
});
