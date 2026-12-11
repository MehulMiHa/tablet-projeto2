'use strict';

const { once } = require('node:events');
const assert = require('node:assert/strict');
const test = require('node:test');
const { createApp } = require('./server');

test('Hue changes push a freshly read light state even during an older read', async () => {
  let receive;
  let reads = 0;
  let completeOlderRead;
  const app = createApp({}, {
    persist: false,
    robot: { close: async () => {} },
    home: {
      watchHue: callback => { receive = callback; },
      close() {},
      lights() {
        if (++reads === 1) return new Promise(resolve => { completeOlderRead = resolve; });
        return { updatedAt: 2, items: [{ id: 'sanca', on: true, brightness: 50 }] };
      }
    }
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  app.start();
  const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/events`, {
    signal: AbortSignal.timeout(2000)
  });
  const reader = response.body.getReader();
  try {
    receive({ type: 'hue-light' });
    completeOlderRead({ updatedAt: 1, items: [{ id: 'sanca', on: false }] });
    let stream = '';
    while (true) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      stream += Buffer.from(value).toString();
      const latest = stream.split('\n').find(line => line.startsWith('data: ') && line.includes('"updatedAt":2'));
      if (!latest) continue;
      const event = JSON.parse(latest.slice(6));
      assert.equal(event.type, 'lights');
      assert.deepEqual(event.lights.items, [{ id: 'sanca', on: true, brightness: 50 }]);
      assert.equal(event.connection.online, true);
      assert.equal(reads, 2);
      break;
    }
  } finally {
    await reader.cancel();
    await app.close();
  }
});
