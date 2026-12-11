'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { FrameStore } = require('./frame-store');

test('frame deadline survives restart and expires without the phone or a client poll', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'eddy-frame-timer-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let now = 100000;
  let callback, delay;
  const expired = [];
  const options = { now: () => now, schedule: (fn, ms) => { callback = fn; delay = ms; return 1; }, cancel() {}, onExpire: value => expired.push(value) };
  const first = new FrameStore(directory, options);
  const enabled = await first.setEnabled(true, 180);
  assert.equal(enabled.expiresAt, now + 3 * 60 * 60000);
  first.close();
  now += 60 * 60000;
  const second = new FrameStore(directory, options);
  const restarted = await second.list();
  assert.equal(restarted.expiresAt, enabled.expiresAt, 'Restart must not extend the selected period');
  assert.equal(delay, 2 * 60 * 60000);
  now = enabled.expiresAt;
  callback();
  await second.pending;
  assert.equal(expired.length, 1, 'Expiry broadcasts without a client GET');
  assert.equal(expired[0].enabled, false);
  assert.equal(expired[0].expiresAt, null);
  second.close();
  assert.equal((await new FrameStore(directory, options).list()).enabled, false);
});

test('frame rejects other durations and renews only on an explicit settings command', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'eddy-frame-durations-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let now = 500000;
  const store = new FrameStore(directory, { now: () => now });
  t.after(() => store.close());
  for (const minutes of [30, 60, 180, 480]) {
    const value = await store.setEnabled(true, minutes);
    assert.equal(value.expiresAt, now + minutes * 60000);
    now += 1000;
    assert.equal((await store.list()).expiresAt, value.expiresAt);
  }
  const previous = await store.list();
  for (const invalid of [0, -1, 31, '60', null, 1440]) assert.throws(() => store.setEnabled(true, invalid));
  assert.equal((await store.list()).revision, previous.revision);
  const disabled = await store.setEnabled(false);
  assert.equal(disabled.expiresAt, null);
  assert.equal(disabled.durationMinutes, 480);
});

test('an older enabled album gains one persisted deadline rather than remaining on indefinitely', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'eddy-frame-migration-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'album.json'), JSON.stringify({ enabled: true, photos: [], revision: 'legacy' }));
  let now = 100000;
  const first = new FrameStore(directory, { now: () => now });
  const migrated = await first.list(); first.close();
  assert.equal(migrated.expiresAt, now + 30 * 60000);
  now += 60000;
  const second = new FrameStore(directory, { now: () => now });
  assert.equal((await second.list()).expiresAt, migrated.expiresAt);
  second.close();
});
