import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { Client, OPERATIONS } from '../src/index.js';

const yaml = readFileSync(new URL('../spec/site.yaml', import.meta.url), 'utf8');
const operationIds = [...yaml.matchAll(/^\s*operationId:\s*['"]?([A-Za-z0-9_]+)['"]?\s*$/gm)].map((m) => m[1]);

test('spec/site.yaml has the 23 operations', () => {
  assert.equal(operationIds.length, 23);
});

test('every operationId is mapped and every mapped method exists', () => {
  for (const id of operationIds) {
    assert.ok(id in OPERATIONS, `operationId ${id} has no client method`);
  }
  for (const [id, method] of Object.entries(OPERATIONS)) {
    assert.ok(operationIds.includes(id), `mapped operationId ${id} is not in spec/site.yaml`);
    assert.equal(typeof Client.prototype[method], 'function', `Client.${method} is missing`);
  }
});
