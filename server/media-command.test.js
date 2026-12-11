'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mediaCommand } = require('./media-command');
const { Assistant } = require('./assistant');

test('radio defaults to Orbital on Sunday and Antena 1 otherwise, using Lisbon time', () => {
  const sunday = Date.parse('2026-07-18T23:30:00Z');
  const monday = Date.parse('2026-07-19T23:30:00Z');
  for (const text of ['Toca rádio', 'Põe a rádio', 'Liga rádio', 'Podes pôr rádio?', 'Toca a Orbital', 'Põe a rádio Orbital, por favor.']) {
    const result = mediaCommand(text, sunday);
    assert.deepEqual(result.clientAction, { type: 'radio', stationId: 'orbital' }, text);
    assert.equal(result.text, 'Vou ligar a Orbital.');
  }
  for (const text of ['Toca rádio', 'Queria ouvir rádio', 'Gosto de rádio', 'Eddy Teddy, sintoniza a rádio']) {
    const result = mediaCommand(text, monday);
    if (text.startsWith('Gosto')) assert.equal(result, null);
    else assert.equal(result.clientAction.stationId, 'antena1');
  }
  assert.equal(mediaCommand('Mete a Orbital a tocar', monday).clientAction.stationId, 'orbital');
  for (const [text, stationId] of [['Liga a rádio Comercial', 'comercial'], ['Queria ouvir Cidade FM', 'cidade'], ['Põe a cdd_fm', 'cidade']]) {
    assert.deepEqual(mediaCommand(text).clientAction, { type: 'radio', stationId }, text);
  }
  assert.match(mediaCommand('Que rádios tens?').text, /Cidade FM e Rádio Comercial/);
  for (const text of ['Toca Antena 1', 'Liga a rádio Antena Um', 'Mete a Antena 1']) {
    assert.deepEqual(mediaCommand(text, sunday).clientAction, { type: 'radio', stationId: 'antena1' }, text);
  }
});

test('playback controls require a music target and never steal Rocky or household orders', () => {
  for (const [text, type] of [['Pausa a música', 'pause'], ['Retoma o rádio', 'resume'], ['Continua a reprodução', 'resume'], ['Para o som', 'stop'], ['Desliga a Orbital', 'stop'], ['Põe a música em pausa', 'pause']]) assert.equal(mediaCommand(text).clientAction.type, type);
  for (const text of ['Pausa o Rocky', 'Retoma a limpeza', 'Para o aspirador', 'Liga a sanca', 'Põe os focos a 40 por cento', 'Põe a sala a 3000 kelvin']) assert.equal(mediaCommand(text), null, text);
});

test('deferred, conditional, quoted and explanatory playback text cannot become an action', () => {
  for (const text of ['Não ligues rádio', 'Põe rádio às nove', 'Toca música pelas 09:30', 'Toca High Hopes amanhã', 'Põe rádio se eu sair', 'Como ligar rádio?', 'Explica "liga rádio"', 'Se eu disser põe rádio, o que acontece?', 'Põe música e desliga a luz']) assert.equal(mediaCommand(text), null, text);
});

test('only radio can start playback', async () => {
  const assistant = new Assistant({}, { fetch: async () => { throw Error('No external request expected'); } });
  const radio = await assistant.message({ text: 'Olá Eddy, podes sintonizar a Antena Um?', source: 'voice' });
  assert.deepEqual(radio.clientAction, { type: 'radio', stationId: 'antena1' });
  for (const text of ['Põe Bohemian Rhapsody', 'Toca música', 'Toca High Hopes no Spotify', 'Toca High Hopes no YouTube']) {
    const reply = await assistant.message({ text });
    assert.equal(reply.clientAction, undefined);
    assert.match(reply.text, /Antena 1, Orbital, Cidade FM e Rádio Comercial/);
  }
  assistant.close();
});
