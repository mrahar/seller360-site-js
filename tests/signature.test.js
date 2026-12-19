import { test } from 'node:test';
import assert from 'node:assert/strict';

import { computeSignature, verifySignature, SignatureError } from '../src/index.js';

const SECRET = 'whsec_test_seller360';
const T = 1762930000;
const BODY = '{"id":"evt_test","type":"ping"}';
const VECTOR = '25ece598dedd14967fd7b77a3a873814605f38d98eac7bad39feecc1f8559349';

test('public test vector', () => {
  assert.equal(computeSignature(SECRET, T, BODY), VECTOR);
  assert.equal(computeSignature(SECRET, T, Buffer.from(BODY)), VECTOR);
  assert.equal(verifySignature(BODY, `t=${T},v1=${VECTOR}`, SECRET, { now: T }), true);
});

test('rotation: two v1 values, either may match', () => {
  const other = computeSignature('whsec_new_secret', T, BODY);
  assert.equal(verifySignature(BODY, `t=${T},v1=${other},v1=${VECTOR}`, SECRET, { now: T }), true);
  assert.equal(verifySignature(BODY, `t=${T}, v1=${VECTOR}, v1=${other}`, 'whsec_new_secret', { now: T }), true);
});

test('stale timestamp is refused, inside tolerance is accepted', () => {
  const header = `t=${T},v1=${VECTOR}`;
  assert.throws(() => verifySignature(BODY, header, SECRET, { now: T + 301 }), SignatureError);
  assert.throws(() => verifySignature(BODY, header, SECRET, { now: T - 301 }), SignatureError);
  assert.equal(verifySignature(BODY, header, SECRET, { now: T + 300 }), true);
  assert.equal(verifySignature(BODY, header, SECRET, { now: T + 900, tolerance: 1000 }), true);
});

test('tampered body, wrong secret and malformed headers are refused', () => {
  const header = `t=${T},v1=${VECTOR}`;
  assert.throws(() => verifySignature('{"id":"evt_test","type":"pong"}', header, SECRET, { now: T }), SignatureError);
  assert.throws(() => verifySignature(BODY, header, 'whsec_other', { now: T }), SignatureError);
  assert.throws(() => verifySignature(BODY, '', SECRET, { now: T }), SignatureError);
  assert.throws(() => verifySignature(BODY, `v1=${VECTOR}`, SECRET, { now: T }), SignatureError);
  assert.throws(() => verifySignature(BODY, `t=${T}`, SECRET, { now: T }), SignatureError);
});

test('a parsed object instead of the raw body is a clear TypeError', () => {
  assert.throws(() => verifySignature({ id: 'evt_test' }, `t=${T},v1=${VECTOR}`, SECRET, { now: T }), /express\.raw/);
});
