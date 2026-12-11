'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Assistant, validateArguments, publicHomeState } = require('./assistant');
const raw = () => ({ connections: { hue: { online: true } }, lights: { items: ['sanca', ...Array.from({ length: 8 }, (_, i) => 'foco-' + (i + 1))].map(id => ({ id, on: true, brightness: 70, temperature: 3000 })) } });
function fixture(now = () => Date.now()) {
  const changes = [];
  const assistant = new Assistant({}, { now, snapshot: raw, actions: { set_lights: async args => { changes.push(args); return { ok: true, confirmed: true }; } } });
  return { assistant, changes };
}

test('unqualified singular light commands use the household default', async () => {
  const { assistant, changes } = fixture();
  const spots = Array.from({ length: 8 }, (_, i) => 'foco-' + (i + 1));
  for (const text of ['Liga a luz', 'Podes ligar a luz?', 'Eddy, acende a luz por favor', 'Liga-me a luz agora']) {
    const reply = await assistant.message({ text });
    assert.deepEqual(changes.at(-1), { ids: spots, on: true, brightness: 50 }, text);
    assert.equal(reply.actions[0].status, 'confirmed');
  }
  for (const text of ['Desliga a luz', 'Podes apagar a luz?', 'Eddy, desliga a luz por favor']) {
    await assistant.message({ text });
    assert.deepEqual(changes.at(-1), { ids: ['sanca', ...spots], on: false }, text);
  }
  assistant.close();
});

test('explicitly named lights retain their original scope', async () => {
  const { assistant, changes } = fixture();
  await assistant.message({ text: 'Liga a sanca' });
  assert.deepEqual(changes.at(-1), { ids: ['sanca'], on: true });
  await assistant.message({ text: 'Desliga os focos' });
  assert.deepEqual(changes.at(-1).ids, Array.from({ length: 8 }, (_, i) => 'foco-' + (i + 1)));
  assert.equal(changes.at(-1).on, false);
  assistant.close();
});

test('the defaults work for addressed speech and never silently omit a missing light', async () => {
  const spots = Array.from({ length: 8 }, (_, i) => 'foco-' + (i + 1));
  const { assistant, changes } = fixture();
  await assistant.message({ text: 'Eddy Teddy, liga a luz', source: 'voice' });
  assert.deepEqual(changes.at(-1), { ids: spots, on: true, brightness: 50 });
  await assistant.message({ text: 'Olá Eddy, desliga a luz', source: 'voice' });
  assert.deepEqual(changes.at(-1), { ids: ['sanca', ...spots], on: false });
  assistant.close();

  const missingChanges = [];
  const incomplete = new Assistant({}, { snapshot: () => { const state = raw(); state.lights.items.pop(); return state; }, actions: { set_lights: async args => { missingChanges.push(args); return { ok: true, confirmed: true }; } } });
  await incomplete.message({ text: 'Liga a luz' });
  await incomplete.message({ text: 'Desliga a luz' });
  assert.deepEqual(missingChanges, []);
  incomplete.close();
});

test('a brightness request survives clarification, politeness and a request to repeat', async () => {
  const { assistant, changes } = fixture();
  const first = await assistant.message({ text: 'Ajusta a luz a 50 por cento' });
  assert.match(first.text, /Quais luzes queres ajustar/);
  assert.equal(changes.length, 0);
  await assistant.message({ text: 'repete', sessionId: first.sessionId });
  const reply = await assistant.message({ text: 'A sanca, por favor.', sessionId: first.sessionId });
  assert.deepEqual(changes, [{ ids: ['sanca'], brightness: 50 }]);
  assert.equal(reply.actions[0].status, 'confirmed');
  assistant.close();
});

test('all sala aliases include the perimeter and every spotlight', async () => {
  const { assistant, changes } = fixture();
  for (const target of ['todas', 'todas as luzes', 'todas as luzes da sala', 'a sala de estar', 'sala de jantar', 'as da sala', 'os focos e a sanca']) {
    const first = await assistant.message({ text: 'Ajusta a luz a 50 por cento' });
    await assistant.message({ text: target, sessionId: first.sessionId });
    assert.deepEqual(changes.at(-1).ids.slice().sort(), raw().lights.items.map(item => item.id).sort(), target);
  }
  assert.equal(changes.length, 7);
  assistant.close();
});

test('scope may precede the operation and a complete new order replaces an older request', async () => {
  const { assistant, changes } = fixture();
  const first = await assistant.message({ text: 'A sanca' });
  await assistant.message({ text: 'Desliga', sessionId: first.sessionId });
  assert.deepEqual(changes[0], { ids: ['sanca'], on: false });
  await assistant.message({ text: 'Ajusta a luz a 50 por cento', sessionId: first.sessionId });
  await assistant.message({ text: 'Liga os focos', sessionId: first.sessionId });
  assert.equal(changes[1].on, true);
  assert.equal(changes[1].ids.length, 8);
  assistant.close();
});

test('expired, cancelled, cross-session and hypothetical requests cannot supply an old operation', async () => {
  let now = 10000;
  const { assistant, changes } = fixture(() => now);
  const first = await assistant.message({ text: 'Ajusta a luz a 50 por cento' });
  await assistant.message({ text: 'sanca' });
  assert.equal(changes.length, 0, 'A different conversation never inherits an operation');
  now += 120001;
  await assistant.message({ text: 'sanca', sessionId: first.sessionId });
  assert.equal(changes.length, 0);
  for (const order of ['Ajusta a luz a 50 por cento', 'Como desligar a luz?', 'Liga ou desliga a luz?', 'Liga e desliga a luz', 'Liga a luz daqui a dez minutos', 'Liga todas as luzes amanhã']) {
    const question = await assistant.message({ text: order });
    if (order === 'Ajusta a luz a 50 por cento') await assistant.message({ text: 'cancela', sessionId: question.sessionId });
    await assistant.message({ text: 'sanca', sessionId: question.sessionId });
  }
  assert.equal(changes.length, 0);
  assistant.close();
});

test('a brightness request cannot silently turn lights off or change their colour temperature', () => {
  const state = publicHomeState(raw());
  const brightness = { ids: ['foco-1', 'foco-2'], brightness: 50, on: null, temperature: null };
  assert.deepEqual(validateArguments('set_lights', brightness, state, 'Põe os focos 1 e 2 a 50 por cento'), { ids: ['foco-1', 'foco-2'], brightness: 50 });
  assert.throws(() => validateArguments('set_lights', { ...brightness, on: false }, state, 'Põe os focos 1 e 2 a 50 por cento'));
  assert.throws(() => validateArguments('set_lights', { ...brightness, temperature: 6500 }, state, 'Põe os focos 1 e 2 a 50 por cento'));
  assert.throws(() => validateArguments('set_lights', { ids: ['sanca'], temperature: 6500 }, state, 'Põe a sanca a 3000 kelvin'));
});

test('a scheduled clarification clears its pending operation instead of executing it now or later', async () => {
  const { assistant, changes } = fixture();
  const first = await assistant.message({ text: 'Ajusta a luz a 50 por cento' });
  await assistant.message({ text: 'A sanca às nove', sessionId: first.sessionId });
  await assistant.message({ text: 'A sanca', sessionId: first.sessionId });
  assert.equal(changes.length, 0);
  const scoped = await assistant.message({ text: 'A sanca' });
  await assistant.message({ text: 'Desliga às 09:30', sessionId: scoped.sessionId });
  await assistant.message({ text: 'Desliga', sessionId: scoped.sessionId });
  assert.equal(changes.length, 0);
  assistant.close();
});
