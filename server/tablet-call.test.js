'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { tabletCall } = require('./tablet-call');

test('the tablet receives the invitation before media and both devices must be ready', () => {
  const exchange = tabletCall();
  const { id } = exchange('phone', { action: 'invite', name: 'Teste', relayed: true });
  const invitation = exchange('tablet', { action: 'poll' });
  assert.equal(invitation.id, id);
  assert.equal(invitation.name, 'Teste');
  assert.equal(invitation.offer, undefined);
  assert.equal(invitation.ready, false);

  exchange('phone', { action: 'offer', id, sdp: 'offer' });
  assert.equal(exchange('tablet', { action: 'poll', id }).offer, 'offer');
  exchange('tablet', { action: 'answer', id, sdp: 'answer' });
  const phone = exchange('phone', { action: 'poll', id, ready: true });
  assert.equal(phone.answer, 'answer');
  assert.equal(phone.ready, false);
  assert.equal(exchange('tablet', { action: 'poll', id, ready: true }).ready, true);
  assert.equal(exchange('phone', { action: 'poll', id }).ready, true);

  exchange('phone', { action: 'end', id });
  assert.deepEqual(exchange('tablet', { action: 'poll', id }), {});
});
