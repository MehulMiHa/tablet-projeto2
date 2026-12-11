'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Assistant, publicHomeState, validateWav, explicitIntent, localCommand, validateArguments, loadAssistantConfig } = require('./assistant');
const { createApp } = require('./server');

function state(now = Date.now()) {
  return {
    connections: { hue: { online: true }, robot: { online: true }, sync: { online: true } },
    lights: { items: ['sanca', ...Array.from({ length: 8 }, (_, i) => 'foco-' + (i + 1))].map(id => ({ id, on: false, reachable: true, brightness: 70, temperature: 2800 })) },
    sync: { active: false }, rooms: [{ id: 2, name: 'Sala' }, { id: 3, name: 'Cozinha' }],
    robot: { online: true, updatedAt: now, stateCode: 8, state: 'charging', label: 'Na base', phase: 'idle', battery: 100, location: { label: 'Na base', stale: false }, alerts: [] },
    weather: { indoorTemperature: 22, outdoorTemperature: 18, rainProbability: 20 },
    config: { private: 'should-never-leave-the-tablet' }, presence: { sensorIds: ['private-sensor-id'] }
  };
}
function wav(size = 3200) {
  const bytes = Buffer.alloc(44 + size);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVE', 8);
  bytes.write('fmt ', 12); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(32000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(size, 40);
  return bytes;
}
const json = data => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
function groqCall(name, args, id = 'call_1') { return { choices: [{ message: { content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }; }
const answer = text => ({ choices: [{ message: { content: text } }] });

test('closing a conversation during state refresh prevents a later household action', async () => {
  let finishRefresh;
  let started;
  const refreshing = new Promise(resolve => { started = resolve; });
  let changes = 0;
  const assistant = new Assistant({}, { snapshot: state, refresh: () => { started(); return new Promise(resolve => { finishRefresh = resolve; }); }, actions: { set_lights: async () => { changes++; } } });
  const cancellation = new AbortController();
  const pending = assistant.message({ text: 'Liga a sala' }, { signal: cancellation.signal });
  await refreshing;
  cancellation.abort(); finishRefresh();
  await pending;
  assert.equal(changes, 0);
  assistant.close();
});

test('a provider response arriving after cancellation cannot run a tool or start another request', async () => {
  let finishProvider, started;
  const fetching = new Promise(resolve => { started = resolve; });
  let changes = 0, requests = 0;
  const assistant = new Assistant({ enabled: true, provider: 'groq', apiKey: 'test-only' }, { snapshot: state,
    fetch: () => { requests++; started(); return new Promise(resolve => { finishProvider = resolve; }); }, actions: { set_lights: async () => { changes++; } } });
  const cancellation = new AbortController();
  const pending = assistant.message({ text: 'Liga os focos 1 e 2' }, { signal: cancellation.signal });
  await fetching; cancellation.abort();
  finishProvider(json(groqCall('set_lights', { ids: ['foco-1', 'foco-2'], on: true, brightness: null, temperature: null })));
  await assert.rejects(pending, /cancelado/);
  assert.equal(changes, 0); assert.equal(requests, 1);
  assistant.close();
});

test('default assistant supports local requests and makes no cloud calls without an explicit configuration', async () => {
  let requests = 0;
  const assistant = new Assistant({}, { fetch: async () => { requests++; throw new Error('No network in this test'); }, snapshot: state });
  assert.equal(assistant.status().ready, true);
  assert.equal(assistant.status().capabilities.localCommands, true);
  assert.equal(assistant.status().capabilities.conversation, false);
  assert.equal((await assistant.message({ text: 'Olá Eddy' })).needsConfiguration, true);
  assert.equal((await assistant.message({ text: 'Eddy, olá' })).text, 'Estou aqui. Em que posso ajudar?');
  assert.equal(requests, 0);
  assistant.close();
});

test('paid OpenAI never starts under the default free-tier-only setting, even with a key', async () => {
  let requests = 0;
  const assistant = new Assistant({ enabled: true, provider: 'openai', apiKey: 'test-only-not-real' }, { snapshot: state, fetch: async () => { requests++; throw Error('No network'); } });
  assert.equal(assistant.status().capabilities.conversation, false);
  assert.equal((await assistant.message({ text: 'Explica a gravidade' })).needsConfiguration, true);
  assert.equal(requests, 0);
  assistant.close();
});

test('local light commands resolve the perimeter, all spots and a single numbered spot', async () => {
  const commands = [];
  const assistant = new Assistant({}, { snapshot: state, actions: { set_lights: async args => { commands.push(args); return { ok: true, confirmed: true }; } } });
  const first = await assistant.message({ text: 'Eddy, liga a tira de LED' });
  await assistant.message({ text: 'Põe os focos a 40 por cento', sessionId: first.sessionId });
  await assistant.message({ text: 'Desliga o foco 7', sessionId: first.sessionId });
  assert.deepEqual(commands.map(args => args.ids), [['sanca'], Array.from({ length: 8 }, (_, i) => 'foco-' + (i + 1)), ['foco-7']]);
  assert.equal(commands[1].brightness, 40);
  assert.equal(first.actions[0].status, 'confirmed');
  assistant.close();
});

test('questions, quotations, negations and hypothetical commands never actuate locally', async () => {
  let changes = 0;
  const assistant = new Assistant({}, { snapshot: state, actions: { set_lights: async () => { changes++; } } });
  for (const text of ['Como ligar as luzes?', 'Se ligares as luzes o que acontece?', 'Não ligues as luzes', 'Explica "liga a sala"', 'Procura na Internet como ligar as luzes']) {
    const reply = await assistant.message({ text });
    assert.equal(reply.actions.length, 0);
  }
  assert.equal(changes, 0);
  assistant.close();
});

test('local whole-house vacuum and mop request is explicit and its result remains pending', async () => {
  let received;
  const assistant = new Assistant({}, { snapshot: state, actions: { clean_rooms: async (args, requestId) => { received = { args, requestId }; return { ok: true, jobId: 'test-job' }; } } });
  const reply = await assistant.message({ text: 'Manda o Rocky aspirar e lavar a casa toda' });
  assert.deepEqual(received.args.roomIds, [2, 3]);
  assert.equal(received.args.mode, 'vacuum_mop');
  assert.match(received.requestId, /^eddy-voice:/);
  assert.equal(reply.actions[0].status, 'pending');
  assert.match(reply.text, /aguardar a confirmação/);
  assistant.close();
});

test('a vacuum-only order does not authorize adding mopping', () => {
  assert.equal(explicitIntent('Manda o Rocky aspirar a casa toda', 'clean_rooms', { mode: 'vacuum_mop' }), false);
  assert.equal(explicitIntent('Lava a cozinha', 'clean_rooms', { mode: 'vacuum' }), false);
  assert.equal(explicitIntent('Pausa o Rocky por quinze minutos', 'control_robot', { action: 'pause15' }), true);
  assert.equal(explicitIntent('Pausa o Rocky', 'control_robot', { action: 'home' }), false);
});

test('generic cleaning means vacuum first then mop, while explicit single operations remain single', async () => {
  const commands = [];
  const assistant = new Assistant({}, { snapshot: state, actions: { clean_rooms: async args => {
    commands.push(args);
    return { ok: true, jobId: 'tracked-clean-' + commands.length };
  } } });
  const clean = await assistant.message({ text: 'Limpa a cozinha', source: 'voice' });
  await assistant.message({ text: 'Aspira a cozinha', source: 'voice', sessionId: clean.sessionId });
  await assistant.message({ text: 'Lava a cozinha', source: 'voice', sessionId: clean.sessionId });
  await assistant.message({ text: 'Limpa a casa toda', source: 'voice', sessionId: clean.sessionId });
  assert.deepEqual(commands.map(args => args.mode), ['vacuum_mop', 'vacuum', 'mop', 'vacuum_mop']);
  assert.deepEqual(commands.map(args => args.roomIds), [[3], [3], [3], [2, 3]]);
  assert.equal(clean.actions[0].jobId, 'tracked-clean-1');
  assert.equal(clean.actions[0].requestedMode, 'vacuum_mop');
  assert.equal(clean.actions[0].status, 'pending');
  assert.match(clean.text, /aspirar e depois lavar/);
  assert.match(clean.text, /aguardar a confirmação do arranque/);
  assistant.close();
});

test('a restrictive cleaning request cannot accidentally receive the generic wet-pass default', () => {
  const snapshot = publicHomeState(state());
  for (const text of ['Limpa a cozinha sem lavar', 'Limpa a cozinha só com aspirador', 'Limpa a cozinha a seco']) {
    assert.throws(() => validateArguments('clean_rooms', { roomIds: [3], mode: 'vacuum_mop', suction: 102, water: 15 }, snapshot, text));
  }
  assert.equal(explicitIntent('Aspira a cozinha sem as mopas', 'clean_rooms', { mode: 'vacuum' }), true);
  assert.equal(explicitIntent('Lava a cozinha só com a mopa', 'clean_rooms', { mode: 'mop' }), true);
});

test('model cleaning receipts remain pending and trackable instead of claiming an unobserved start or completion', async () => {
  let requests = 0;
  const assistant = new Assistant({ enabled: true, localCommands: false, apiKey: 'test-only' }, { snapshot: state,
    actions: { clean_rooms: async () => ({ ok: true, jobId: 'model-clean-1' }) },
    fetch: async () => json(++requests === 1 ? groqCall('clean_rooms', { roomIds: [3], mode: 'vacuum_mop', suction: 102, water: 15 }) : answer('O Rocky já terminou, está tudo limpo.')) });
  const result = await assistant.message({ text: 'Limpa a cozinha' });
  assert.equal(result.actions[0].jobId, 'model-clean-1');
  assert.equal(result.actions[0].requestedMode, 'vacuum_mop');
  assert.equal(result.actions[0].status, 'pending');
  assert.match(result.text, /aguardar a confirmação do arranque/);
  assert.doesNotMatch(result.text, /terminou|tudo limpo/);
  assistant.close();
});

test('a missing cleaning job receipt cannot leave the client waiting for an untrackable confirmation', async () => {
  const assistant = new Assistant({}, { snapshot: state, actions: { clean_rooms: async () => ({ ok: true }) } });
  const result = await assistant.message({ text: 'Aspira a cozinha' });
  assert.equal(result.actions[0].ok, false);
  assert.equal(result.actions[0].jobId, undefined);
  assert.match(result.text, /Verifica o estado do Rocky antes de repetir/);
  assert.doesNotMatch(result.text, /aguardar/);
  assistant.close();
});

test('unsupported schedules never run immediately through local or model actuator paths', async () => {
  const cases = [
    ['Liga a sanca às 9', 'set_lights', { ids: ['sanca'], on: true, brightness: null, temperature: null }],
    ['Liga a sanca pelas nove', 'set_lights', { ids: ['sanca'], on: true, brightness: null, temperature: null }],
    ['Desliga os focos 09:30', 'set_lights', { ids: Array.from({ length: 8 }, (_, i) => 'foco-' + (i + 1)), on: false, brightness: null, temperature: null }],
    ['Pausa o Rocky às 9', 'control_robot', { action: 'pause' }],
    ['Manda o Rocky para a base pelas vinte e duas', 'control_robot', { action: 'home' }],
    ['Retoma o Rocky em dez minutos', 'control_robot', { action: 'resume' }],
    ['Aspira a sala às 10', 'clean_rooms', { roomIds: [2], mode: 'vacuum', suction: 102, water: 15 }],
    ['Aspira a sala amanhã', 'clean_rooms', { roomIds: [2], mode: 'vacuum', suction: 102, water: 15 }],
    ['Liga a sincronização TV às nove', 'set_tv_sync', { active: true }],
    ['Liga a sincronização TV no domingo', 'set_tv_sync', { active: true }]
  ];
  let changes = 0;
  const actions = Object.fromEntries(['set_lights', 'control_robot', 'clean_rooms', 'set_tv_sync'].map(name => [name, async () => { changes++; return { ok: true }; }]));
  const local = new Assistant({ maxRequestsPerHour: 120 }, { snapshot: state, actions });
  for (const [text, name, args] of cases) {
    assert.equal(explicitIntent(text, name, args), false, text);
    assert.throws(() => validateArguments(name, args, publicHomeState(state()), text), text);
    await local.message({ text });
    let call = 0;
    const cloud = new Assistant({ enabled: true, localCommands: false, apiKey: 'test-only' }, { snapshot: state, actions, fetch: async () => json(++call === 1 ? groqCall(name, args) : answer('Não agendei a alteração.')) });
    await cloud.message({ text });
    cloud.close();
  }
  assert.equal(changes, 0);
  assert.equal(explicitIntent('Pausa o Rocky por quinze minutos', 'control_robot', { action: 'pause15' }), true, 'The supported 15-minute pause is a duration, not a future start');
  assert.equal(explicitIntent('Liga a sanca agora', 'set_lights', { on: true }), true);
  local.close();
});

test('scope and direction checks prevent changing extra lights or reversing an order', () => {
  const snapshot = publicHomeState(state());
  const base = { ids: ['sanca'], on: true, brightness: null, temperature: null };
  assert.throws(() => validateArguments('set_lights', base, snapshot, 'Desliga a tira'));
  assert.throws(() => validateArguments('set_lights', { ...base, ids: ['foco-2'] }, snapshot, 'Liga o foco 7'));
  assert.throws(() => validateArguments('set_lights', { ...base, ids: ['foco-3'] }, snapshot, 'Liga os focos 1 e 2'));
  assert.throws(() => validateArguments('set_lights', base, snapshot, 'Liga uma luz'));
  assert.throws(() => validateArguments('set_lights', base, snapshot, 'Liga a sala'));
  assert.equal(localCommand('Liga os focos 1 e 2', snapshot), null, 'Complex numbered scopes must not become all spots locally');
  assert.equal(localCommand('Liga as luzes menos a tira', snapshot), null, 'Excluded scopes must not become all lights locally');
  assert.throws(() => validateArguments('clean_rooms', { roomIds: [2, 3], mode: 'vacuum', suction: 102, water: 15 }, snapshot, 'Aspira a cozinha'));
  assert.equal(explicitIntent('Limpa a casa toda', 'clean_rooms', { mode: 'vacuum_mop' }), true, 'The household default is vacuum first, then mop');
});

test('actual action failure is preserved rather than presented as success', async () => {
  const assistant = new Assistant({}, { snapshot: state, actions: { set_lights: async () => { const error = new Error('Private host 192.168.1.22 secret'); error.partial = true; throw error; } } });
  const reply = await assistant.message({ text: 'Liga a sala' });
  assert.equal(reply.actions[0].ok, false);
  assert.equal(reply.actions[0].partial, true);
  assert.match(reply.text, /incompleta/);
  assert.doesNotMatch(reply.text, /192\.168|secret/);
  assistant.close();
});

test('public cloud context omits configuration, sensors and robot private metadata', () => {
  const raw = state();
  raw.robot.privateToken = 'never-share';
  const context = publicHomeState(raw);
  const serialized = JSON.stringify(context);
  assert.doesNotMatch(serialized, /should-never|private-sensor|never-share|privateToken/);
  assert.equal(context.rooms.length, 2);
  assert.equal(context.robot.stale, false);
  assert.equal(publicHomeState(raw, Date.now() + 60000).robot.stale, true);
});

test('Groq conversation uses only its fixed HTTPS endpoint, correct model and bounded output', async () => {
  let request;
  const assistant = new Assistant({ enabled: true, provider: 'groq', apiKey: 'test-key' }, { snapshot: state, fetch: async (url, init) => { request = { url, init, body: JSON.parse(init.body) }; return json(answer('A gravidade atrai os corpos.')); } });
  const reply = await assistant.message({ text: 'Explica a gravidade' });
  assert.equal(reply.mode, 'groq');
  assert.equal(request.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(request.init.redirect, 'error');
  assert.equal(request.body.model, 'openai/gpt-oss-120b');
  assert.equal(request.body.parallel_tool_calls, false);
  assert.equal(request.body.max_completion_tokens, 1024);
  assert.doesNotMatch(JSON.stringify(request.body), /test-key|private-sensor/);
  assistant.close();
});

test('current information accepts credible updated sources and answers established facts directly', async () => {
  let prompt;
  const assistant = new Assistant({ enabled: true, apiKey: 'test-only', webSearch: true }, { fetch: async (_, init) => { prompt = JSON.parse(init.body); return json(answer('O jogo começa às 20h45.')); } });
  await assistant.message({ text: 'Quando joga o Benfica?' });
  assert.match(prompt.messages[0].content, /fontes credíveis e atualizadas de qualquer domínio/);
  assert.match(prompt.messages[0].content, /não exijas uma fonte oficial/);
  assert.match(prompt.messages[0].content, /responde diretamente com a informação/);
  assert.match(prompt.messages[0].content, /horas de Portugal/);
  assert.doesNotMatch(prompt.tools[0].function.description, /fontes oficiais/);
  assistant.close();
});

test('a model tool call cannot actuate when the user only asked for an explanation', async () => {
  let requests = 0, changes = 0;
  const assistant = new Assistant({ enabled: true, apiKey: 'test-key' }, { snapshot: state,
    actions: { set_lights: async () => { changes++; } },
    fetch: async () => json(++requests === 1 ? groqCall('set_lights', { ids: ['sanca'], on: true, brightness: null, temperature: null }) : answer('Feito, liguei a luz.')) });
  const reply = await assistant.message({ text: 'Como funciona uma luz LED?' });
  assert.equal(changes, 0);
  assert.equal(reply.actions[0].ok, false);
  assert.match(reply.text, /ordem completa/);
  assert.doesNotMatch(reply.text, /liguei/);
  assistant.close();
});

test('invalid model arguments and unknown tools are rejected before the action adapter', async () => {
  let changes = 0;
  for (const [name, args] of [['set_lights', { ids: ['sanca'], on: true, brightness: 500, temperature: null }], ['run_shell', { command: 'not-allowed' }]]) {
    let request = 0;
    const assistant = new Assistant({ enabled: true, localCommands: false, apiKey: 'test-key' }, { snapshot: state, actions: { set_lights: async () => { changes++; } }, fetch: async () => json(++request === 1 ? groqCall(name, args) : answer('Feito.')) });
    assert.equal((await assistant.message({ text: 'Liga a sala' })).actions[0].ok, false);
    assistant.close();
  }
  assert.equal(changes, 0);
});

test('a duplicate model call id executes the hardware adapter only once', async () => {
  let changes = 0, request = 0;
  const assistant = new Assistant({ enabled: true, localCommands: false, apiKey: 'test-key' }, { snapshot: state,
    actions: { set_lights: async () => { changes++; return { ok: true, confirmed: true }; } },
    fetch: async () => json(++request <= 2 ? groqCall('set_lights', { ids: ['sanca'], on: true, brightness: null, temperature: null }) : answer('A luz foi confirmada.')) });
  const reply = await assistant.message({ text: 'Liga a tira' });
  assert.equal(changes, 1);
  assert.equal(reply.actions.length, 1);
  assistant.close();
});

test('quota exhaustion after a successful action keeps its receipt without resending it', async () => {
  let changes = 0, request = 0;
  const assistant = new Assistant({ enabled: true, localCommands: false, apiKey: 'test-key' }, { snapshot: state,
    actions: { set_lights: async () => { changes++; return { ok: true, confirmed: true }; } },
    fetch: async () => ++request === 1 ? json(groqCall('set_lights', { ids: ['sanca'], on: true, brightness: null, temperature: null })) : new Response('', { status: 429 }) });
  const reply = await assistant.message({ text: 'Liga a tira' });
  assert.equal(changes, 1);
  assert.equal(reply.text, 'Luzes ajustadas.');
  assert.equal(request, 2);
  assistant.close();
});

test('free cloud quota errors never fall back to another provider', async () => {
  const urls = [];
  const assistant = new Assistant({ enabled: true, apiKey: 'test-key' }, { snapshot: state, fetch: async url => { urls.push(url); return new Response('', { status: 429 }); } });
  await assert.rejects(assistant.message({ text: 'Explica uma estrela' }), error => error.status === 429);
  assert.deepEqual(urls, ['https://api.groq.com/openai/v1/chat/completions']);
  assistant.close();
});

test('conversation minute limits preserve retry time and block repeated requests only until it elapses', async () => {
  let now = Date.UTC(2026, 10, 19), calls = 0;
  const assistant = new Assistant({ enabled: true, apiKey: 'test-only' }, { now: () => now, snapshot: state, fetch: async () => { calls++; return calls === 1 ? new Response(JSON.stringify({ error: { message: 'Rate limit reached: tokens per minute (TPM). Do not expose private-provider-detail.' } }), { status: 429, headers: { 'Retry-After': '7.66', 'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-reset-tokens': '7.66s', 'x-ratelimit-reset-requests': '23h' } }) : json(answer('Uma estrela emite luz.')); } });
  await assert.rejects(assistant.message({ text: 'Explica uma estrela' }), error => error.quotaProvider === 'groq' && error.quotaService === 'conversation' && error.quotaKind === 'minute' && error.retryAfterSeconds === 8 && /8 segundos/.test(error.message) && !/private-provider-detail/.test(error.message));
  now += 3000;
  await assert.rejects(assistant.message({ text: 'Explica uma estrela' }), error => error.retryAfterSeconds === 5);
  assert.equal(calls, 1);
  now += 5001;
  assert.match((await assistant.message({ text: 'Explica uma estrela' })).text, /estrela/);
  assert.equal(calls, 2);
  assistant.close();
});

test('daily conversation and voice quotas retain their own provider reset without assuming midnight', async () => {
  const now = Date.UTC(2026, 10, 19);
  const assistant = new Assistant({ enabled: true, apiKey: 'test-only' }, { now: () => now, snapshot: state, fetch: async url => url.includes('/audio/') ? new Response(JSON.stringify({ error: { message: 'Audio seconds per day (ASD) exceeded' } }), { status: 429, headers: { 'Retry-After': '7200' } }) : new Response(JSON.stringify({ error: { message: 'Requests per day (RPD) exceeded' } }), { status: 429, headers: { 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '2h3m4.5s', 'x-ratelimit-reset-tokens': '4s' } }) });
  await assert.rejects(assistant.message({ text: 'Explica uma estrela' }), error => error.quotaKind === 'daily' && error.retryAfterSeconds === 7385 && error.retryAt === new Date(now + 7385000).toISOString() && /diário do Groq/.test(error.message));
  await assert.rejects(assistant.transcribe(wav()), error => error.quotaService === 'transcription' && error.retryAfterSeconds === 7200 && /reconhecimento de voz/.test(error.message));
  assistant.close();
});

test('unknown provider reset remains unknown rather than promising a daily or minute reset', async () => {
  const assistant = new Assistant({ enabled: true, apiKey: 'test-only' }, { snapshot: state, fetch: async () => new Response('', { status: 429, headers: { 'Retry-After': 'not-a-duration' } }) });
  await assert.rejects(assistant.message({ text: 'Explica uma estrela' }), error => error.quotaKind === 'unknown' && error.retryAfterSeconds === undefined && /não indicou/.test(error.message));
  assistant.close();
});

test('the local hourly guard identifies itself and reports the rolling wait without provider requests', async () => {
  let now = Date.UTC(2026, 10, 19), calls = 0;
  const assistant = new Assistant({ maxRequestsPerHour: 1 }, { snapshot: state, now: () => now, fetch: async () => { calls++; throw Error('No provider request is needed'); } });
  await assistant.message({ text: 'Olá' });
  now += 15 * 60 * 1000;
  await assert.rejects(assistant.message({ text: 'Olá' }), error => error.quotaProvider === 'eddy' && error.quotaKind === 'hourly' && error.retryAfterSeconds === 2700 && /proteção local/.test(error.message) && /45 minutos/.test(error.message));
  now += 45 * 60 * 1000;
  await assistant.message({ text: 'Olá' });
  assert.equal(calls, 0);
  assistant.close();
});

test('home status questions and immediate household followups retain read tools without inflating unrelated chat', async () => {
  const requests = [];
  const assistant = new Assistant({ enabled: true, apiKey: 'test-only', localCommands: false }, { snapshot: state, fetch: async (_, init) => { requests.push(JSON.parse(init.body)); return json(answer('Está confirmado.')); } });
  const first = await assistant.message({ text: 'O que está ligado?' });
  assert.ok(requests.at(-1).tools.some(tool => tool.function.name === 'get_home_state'));
  await assistant.message({ text: 'E quais estão apagadas?', sessionId: first.sessionId });
  await assistant.message({ text: 'E quantas são?', sessionId: first.sessionId });
  assert.ok(requests.at(-1).tools.some(tool => tool.function.name === 'get_home_state'));
  await assistant.message({ text: 'Como está o Rocky?', sessionId: first.sessionId });
  await assistant.message({ text: 'E onde está agora?', sessionId: first.sessionId });
  assert.ok(requests.at(-1).tools.some(tool => tool.function.name === 'get_home_state'));
  await assistant.message({ text: 'Explica uma estrela', sessionId: first.sessionId });
  assert.equal(requests.at(-1).tools, undefined);
  assistant.close();
});

test('WAV validation accepts bounded PCM and rejects malformed or excessive recordings', () => {
  assert.doesNotThrow(() => validateWav(wav()));
  assert.throws(() => validateWav(Buffer.from('not audio')));
  const stereo = wav(); stereo.writeUInt16LE(2, 22);
  assert.throws(() => validateWav(stereo));
  const truncated = wav(); truncated.writeUInt32LE(9000, 40);
  assert.throws(() => validateWav(truncated));
  assert.throws(() => validateWav(wav(960002)));
});

test('transcription uploads only validated WAV to the configured free provider', async () => {
  let received;
  const assistant = new Assistant({ enabled: true, apiKey: 'test-key' }, { fetch: async (url, init) => { received = { url, body: init.body }; return json({ text: 'Pausa o Rocky.' }); } });
  const reply = await assistant.transcribe(wav());
  assert.equal(reply.text, 'Pausa o Rocky.');
  assert.equal(received.url, 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(received.body.get('model'), 'whisper-large-v3-turbo');
  assert.equal(received.body.get('language'), 'pt');
  assert.equal(received.body.get('file').size, 3244);
  assistant.close();
});

test('session history expires, stays memory bounded and is cleared on shutdown', async () => {
  let now = Date.now();
  const assistant = new Assistant({}, { snapshot: () => state(now), now: () => now });
  const first = await assistant.message({ text: 'Olá' });
  await assistant.message({ text: 'Olá' }); await assistant.message({ text: 'Olá' });
  assert.equal(assistant.sessions.size, 2);
  await assert.rejects(assistant.message({ text: 'Olá', sessionId: first.sessionId }), error => error.status === 410);
  now += 16 * 60 * 1000;
  await assistant.message({ text: 'Olá' });
  assert.equal(assistant.sessions.size, 1);
  assistant.close();
  assert.equal(assistant.sessions.size, 0);
});

test('private config is opt-in and malformed files fail closed', () => {
  assert.deepEqual(loadAssistantConfig({ enabled: false }, 'a-path-that-does-not-exist.json'), { enabled: false });
});

test('assistant HTTP routes reject cross-origin or rebound hosts and expose no private configuration', async () => {
  const app = createApp({}, { persist: false,
    assistantConfig: { enabled: false, apiKey: 'never-send-to-browser' },
    robot: { call: async () => { throw Error('No appliance interaction'); }, close: async () => {} },
    home: { lights: async () => ({ items: [] }), syncState: async () => ({}), weather: async () => ({}), watchHue() {}, close() {} }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const request = (headers = {}, path = '/api/assistant/status') => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers }, response => { let body = ''; response.on('data', chunk => { body += chunk; }); response.on('end', () => resolve({ status: response.statusCode, body })); }).on('error', reject);
  });
  try {
    const ok = await request();
    assert.equal(ok.status, 200);
    assert.doesNotMatch(ok.body, /never-send-to-browser/);
    assert.equal((await request({ Origin: 'https://example.invalid' })).status, 403);
    assert.equal((await request({ Host: 'evil.invalid:' + port })).status, 403);
    assert.equal((await request({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  } finally { await app.close(); }
});

test('spoken room confirmation survives clarification and accepts a correction', async () => {
  for (const [reply, expected] of [['sim, era mesmo essa', 3], ['não, a sala', 2]]) {
    const commands = [];
    const assistant = new Assistant({}, { snapshot: state, actions: { clean_rooms: async args => {
      commands.push(args);
      return { ok: true, jobId: 'confirmation-test' };
    } } });
    const first = await assistant.message({ text: 'Aspira a cozina', source: 'voice' });
    assert.match(first.text, /cozinha/i);
    const followup = text => assistant.message({ text, source: 'voice', sessionId: first.sessionId });
    assert.match((await followup('como assim?')).text, /confirmar/);
    await followup(reply);
    assert.deepEqual(commands.map(command => command.roomIds), [[expected]]);
    assistant.close();
  }
});
