import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { acceptRequestId, MAX_REQUEST_ID_LENGTH, requestIdFor } from '../src/middlewares/request-id';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('X-Request-Id allowlist', () => {
  it('accepts UUIDs and common trace ids', () => {
    for (const id of [
      '0f8fad5b-d9cb-469f-a165-70867728950e',
      'trace.v1:abc_123-XYZ',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      'x'.repeat(MAX_REQUEST_ID_LENGTH),
    ]) {
      assert.equal(acceptRequestId(id), id);
      assert.equal(requestIdFor(id), id);
    }
  });

  it('replaces anything else with a new UUID', () => {
    for (const id of [
      '',
      'has space',
      '"quoted"',
      '<script>',
      'line\nbreak',
      '\u001b[31mred',
      'café',
      'a, b', // two X-Request-Id headers arrive joined with ", "
      'x'.repeat(MAX_REQUEST_ID_LENGTH + 1),
      undefined,
      ['a', 'b'],
      42,
    ]) {
      assert.equal(acceptRequestId(id), undefined, JSON.stringify(id));
      assert.match(requestIdFor(id), UUID);
    }
  });
});
