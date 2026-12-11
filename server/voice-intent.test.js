'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isDirectedVoiceRequest, stripVoiceAddress } = require('./voice-intent');
const { Assistant } = require('./assistant');

const now = Date.UTC(2026, 10, 24, 15);
const state = () => ({ connections: { hue: { online: true }, robot: { online: true }, sync: { online: true } },
  lights: { items: ['sanca', 'foco-1'].map(id => ({ id, on: true, reachable: true })) }, rooms: [],
  robot: { online: true, updatedAt: now, stateCode: 8, state: 'charging', phase: 'idle', battery: 100, location: { label: 'Na base' }, alerts: [] }, sync: {} });

test('voice requests retain direct questions and instructions, without needing a repeated wake phrase', () => {
  for (const text of ['Liga a sanca', 'Podes desligar os focos?', 'Por favor, liga a luz', 'Olá, apresenta-te numa frase', 'Explica a gravidade', 'Pesquisa quem disse esta frase', 'Quando é o próximo jogo do Benfica?', 'Qual é a temperatura?', 'Como funciona uma lâmpada?', 'O que achas desta ideia?', 'Porque é que chove?', 'Eddy Teddy, desliga a sanca', 'Heyy Eddy, diz-me as horas', 'Olá Eddy, conta uma história']) {
    assert.equal(isDirectedVoiceRequest(text, null, now), true, text);
  }
  assert.equal(stripVoiceAddress('Eddy Teddy, desliga a sanca'), 'desliga a sanca');
  assert.equal(stripVoiceAddress('Olá Eddy, conta uma história'), 'conta uma história');
});

test('ambient, reported, third-party and hypothetical voice is not treated as a request', () => {
  for (const text of ['Eddy', 'Olá Eddy', 'A sanca', 'O Eddy está sempre a ouvir', 'O João disse para desligar a sala', 'Disse para desligar as luzes', 'Maria, liga a sanca', 'Ó João, podes ligar as luzes?', 'Se ligares a sala fica melhor', 'Quando eu chegar a casa ligo a luz', 'Como a Maria não está, fica tudo desligado', 'Porque a Maria quis assim', 'Ontem estava frio', 'Acho que devíamos sair', 'Ele pediu para ligar a luz', 'O Rocky já está a aspirar', 'Para a minha irmã', 'Para amanhã é melhor']) {
    assert.equal(isDirectedVoiceRequest(text, null, now), false, text);
  }
});

test('only an applicable fresh clarification or recent explicit follow-up permits a short answer', () => {
  const pending = { lastUsed: now, history: [], pendingLight: { at: now, change: { on: false } } };
  assert.equal(isDirectedVoiceRequest('a sanca', pending, now), true);
  assert.equal(isDirectedVoiceRequest('os focos 1 e 2', pending, now), true);
  assert.equal(isDirectedVoiceRequest('a sanca', pending, now + 120001), false);
  assert.equal(isDirectedVoiceRequest('a Maria foi à rua', pending, now), false);
  const context = { lastUsed: now, history: [{ role: 'assistant', content: 'O Sporting joga amanhã.' }] };
  assert.equal(isDirectedVoiceRequest('E o Benfica?', context, now), true);
  assert.equal(isDirectedVoiceRequest('E o Benfica?', context, now + 60001), false);
  assert.equal(isDirectedVoiceRequest('sim', context, now), false);
  context.history[0].content = 'Queres que explique melhor?';
  assert.equal(isDirectedVoiceRequest('sim', context, now), true);
  assert.equal(isDirectedVoiceRequest('A Maria foi à rua', context, now), false);
  assert.equal(isDirectedVoiceRequest('Vamos sair logo à noite', context, now), false);
});

test('uncertain voice closes silently before session creation, rate limits, cloud or household calls', async () => {
  let calls = 0;
  const assistant = new Assistant({ enabled: true, apiKey: 'test-only', contextualVoice: false }, { now: () => now, snapshot: state,
    fetch: async () => { calls++; throw Error('Voice gate must not call cloud'); },
    actions: { set_lights: async () => { calls++; throw Error('Voice gate must not actuate'); } } });
  for (const text of ['Maria, liga a sanca', 'O João disse para ligar a luz', 'Não estava a falar contigo', 'Ontem ligámos as luzes']) {
    const result = await assistant.message({ text, source: 'voice' });
    assert.equal(result.dismiss, true);
    assert.equal(result.text, '');
    assert.deepEqual(result.actions, []);
  }
  assert.equal(calls, 0);
  assert.equal(assistant.sessions.size, 0);
  assert.equal(assistant.requests.length, 0);
  assistant.close();
});

test('voice light clarification still executes the original intended action while unrelated speech preserves it', async () => {
  const changes = [];
  const assistant = new Assistant({}, { now: () => now, snapshot: state, actions: { set_lights: async data => { changes.push(data); return { ok: true, confirmed: true }; } } });
  const first = await assistant.message({ text: 'Ajusta a luz a 50 por cento', source: 'voice' });
  assert.match(first.text, /Quais luzes/);
  const second = await assistant.message({ text: 'a sanca', source: 'voice', sessionId: first.sessionId });
  assert.equal(second.dismiss, undefined);
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0], { ids: ['sanca'], brightness: 50 });
  const third = await assistant.message({ text: 'Ajusta a luz a 50 por cento', source: 'voice', sessionId: first.sessionId });
  assert.match(third.text, /Quais luzes/);
  const dismissed = await assistant.message({ text: 'A Maria está a chegar', source: 'voice', sessionId: first.sessionId });
  assert.equal(dismissed.dismiss, true);
  assert.equal(assistant.sessions.has(first.sessionId), true);
  const fourth = await assistant.message({ text: 'a sanca', source: 'voice' });
  assert.equal(fourth.dismiss, true);
  assert.equal(changes.length, 1);
  const retry = await assistant.message({ text: 'a sanca', source: 'voice', sessionId: first.sessionId });
  assert.equal(retry.dismiss, undefined);
  assert.equal(changes.length, 2);
  assistant.close();
});

test('typed requests keep the existing behavior and voice invocation words are not passed as part of an action', async () => {
  const changes = [];
  const assistant = new Assistant({}, { now: () => now, snapshot: state, actions: { set_lights: async data => { changes.push(data); return { ok: true, confirmed: true }; } } });
  assert.equal((await assistant.message({ text: 'Olá Eddy', source: 'text' })).needsConfiguration, true);
  assert.equal((await assistant.message({ text: 'Olá Eddy' })).dismiss, undefined);
  await assistant.message({ text: 'Eddy Teddy, desliga a sanca', source: 'voice' });
  assert.deepEqual(changes, [{ ids: ['sanca'], on: false }]);
  await assert.rejects(assistant.message({ text: 'Liga a sanca', source: 'unexpected' }), /Origem/);
  assistant.close();
});

test('uncertain speech reaches contextual classification and ambient speech stays silent', async () => {
  const assistant = new Assistant({ enabled: true, apiKey: 'test-only' }, { now: () => now, snapshot: state });
  const calls = [];
  assistant.provider = async (_, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    return { choices: [{ message: { content: calls.length === 1 ? 'AMBIENTE' : calls.length === 2 ? 'PEDIDO' : 'Olá! Em que posso ajudar?' } }] };
  };
  assert.equal((await assistant.message({ text: 'A Maria foi à rua', source: 'voice' })).dismiss, true);
  assert.match((await assistant.message({ text: 'Olá', source: 'voice' })).text, /ajudar/);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].tools, undefined);
  assistant.close();
});
