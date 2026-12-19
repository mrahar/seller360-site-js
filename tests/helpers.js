/**
 * Test doubles: a scripted fake transport and a recording sleeper. No network, no real sleeping.
 */

import { Client } from '../src/index.js';

/** JSON `ok` answer. */
export const ok = (data, extra = {}) => ({ status: 200, headers: {}, body: JSON.stringify({ status: 'ok', data, ...extra }) });

/** JSON error answer. */
export const fail = (status, code, message = 'پیام خطا', extra = {}, headers = {}) => ({
  status,
  headers,
  body: JSON.stringify({ status: 'error', error: { code, message, doc_url: 'https://docs.seller360.ir/errors', request_id: 'req_1', ...extra } }),
});

/**
 * A transport that records every request and answers from a router or a queue.
 * `route(request)` returns a response object, or throws to simulate a network error.
 */
export class FakeTransport {
  constructor(route) {
    this.requests = [];
    this.route = route;
  }

  async send(request) {
    const parsed = { ...request, json: request.body ? JSON.parse(request.body) : undefined, path: new URL(request.url).pathname, query: Object.fromEntries(new URL(request.url).searchParams) };
    this.requests.push(parsed);
    return this.route(parsed, this.requests.length);
  }

  /** Requests to `method path`. */
  to(method, path) {
    return this.requests.filter((r) => r.method === method && r.path === path);
  }
}

/** A transport answering from a queue, in order. */
export function queue(...answers) {
  return new FakeTransport(() => {
    const next = answers.shift();
    if (next instanceof Error) throw next;
    if (!next) throw new Error('no answer left in the fake queue');
    return next;
  });
}

/** A client over `transport` with a recording fake sleep and zero jitter. */
export function makeClient(transport, options = {}) {
  const sleeps = [];
  const client = new Client('s360_site_test_key', {
    transport,
    sleep: async (ms) => { sleeps.push(ms); },
    random: () => 0,
    ...options,
  });
  return { client, sleeps };
}
