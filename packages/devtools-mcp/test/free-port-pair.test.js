// freePortPair (helpers/fake-page.js) offers a pair only after binding both
// ports, and skips a pair either of which is taken, as many TIME-WAIT
// sockets or another test's server take them.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { freePortPair } from './helpers/fake-page.js';

function hold(port) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

const list = (ports) => ports[Symbol.iterator]();

describe('freePortPair', () => {
  const held = [];
  after(() => held.forEach((server) => server.close()));

  it('skips a pair whose second port is taken', async () => {
    const free = await freePortPair();
    const busy = await hold(0);
    held.push(busy);
    const taken = busy.address().port;
    assert.equal(await freePortPair({ candidates: list([taken - 1, free]) }), free);
  });

  it('skips a pair whose first port is taken', async () => {
    const free = await freePortPair();
    const busy = await hold(0);
    held.push(busy);
    assert.equal(await freePortPair({ candidates: list([busy.address().port, free]) }), free);
  });

  it('offers a pair whose ports can both be bound', async () => {
    const first = await freePortPair();
    const servers = [await hold(first), await hold(first + 1)];
    servers.forEach((server) => server.close());
  });

  it('says so when no candidate is free', async () => {
    const busy = await hold(0);
    held.push(busy);
    await assert.rejects(freePortPair({ candidates: list([busy.address().port - 1]) }), /No free adjacent ports/);
  });
});
