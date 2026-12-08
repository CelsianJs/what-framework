import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { action } from '../src/actions.js';
import { createActionHandler } from '../src/action-handler.js';
import { getRequest } from '../src/context.js';

describe('action-handler: header prototype hardening', () => {
  it('ignores prototype-polluting header keys on plain objects and Fetch Headers', async () => {
    const actionId = 'test_proto_header_guard';
    action(async (payload) => {
      const req = getRequest();
      return {
        ok: true,
        payload,
        inherited: req?.headers.get('x-inherited-header') ?? null,
        hasConstructor: req?.headers.has('constructor') ?? false,
        hasPrototype: req?.headers.has('prototype') ?? false,
      };
    }, { id: actionId });

    const handle = createActionHandler({ skipCsrf: true });

    // Plain object with own __proto__, constructor, and prototype keys plus an inherited property
    const protoParent = { 'x-inherited-header': 'should-not-copy' };
    const plainHeaders = Object.create(protoParent);
    Object.defineProperty(plainHeaders, '__proto__', {
      value: { pollutedHeader: 'yes' },
      enumerable: true,
      configurable: true,
    });
    plainHeaders.constructor = 'bad-constructor';
    plainHeaders.prototype = 'bad-prototype';
    plainHeaders['X-What-Action'] = actionId;
    plainHeaders['Content-Type'] = 'application/json';

    const res1 = await handle({
      method: 'POST',
      url: '/__what_action',
      headers: plainHeaders,
      body: { args: [{ name: 'test' }] },
    });

    assert.equal(res1.status, 200);
    assert.deepEqual(JSON.parse(res1.body), {
      ok: true,
      payload: { name: 'test' },
      inherited: null,
      hasConstructor: false,
      hasPrototype: false,
    });
    assert.equal(({}).pollutedHeader, undefined);

    // Fetch Headers object containing unsafe header names
    const fetchHeaders = new Headers({
      'X-What-Action': actionId,
      'Content-Type': 'application/json',
      constructor: 'bad-constructor',
      prototype: 'bad-prototype',
    });

    const res2 = await handle({
      method: 'POST',
      url: '/__what_action',
      headers: fetchHeaders,
      body: { args: [{ name: 'fetch' }] },
    });

    assert.equal(res2.status, 200);
    assert.deepEqual(JSON.parse(res2.body), {
      ok: true,
      payload: { name: 'fetch' },
      inherited: null,
      hasConstructor: false,
      hasPrototype: false,
    });
    assert.equal(({}).pollutedHeader, undefined);
  });
});
