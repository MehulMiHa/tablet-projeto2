'use strict';

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { requestJson } = require('./home-clients');
const { ApiError } = require('./jobs');

const LINES = [
  'Olha para cima.',
  'Posso falar mesmo em cima de ti.',
  'Agora, a televisão. Posso mandar o som para as colunas.',
  'Também posso mandar o Rocky aspirar a cozinha e só depois lavar. Ou tratar da sala inteira. Quando a máquina acaba de lavar, eu aviso. E se quiseres ouvir rádio, é só pedir.'
];

const ROWS = [[4, 8], [3, 7], [2, 6], [1, 5]];
const PALETTES = [
  [[0.169, 0.177], [0.217, 0.356], [0.47, 0.25], [0.48, 0.41]],
  [[0.20, 0.31], [0.17, 0.17], [0.53, 0.37], [0.46, 0.40]],
  [[0.38, 0.21], [0.19, 0.19], [0.53, 0.36], [0.43, 0.39]]
];

function isRoomDemoRequest(text) {
  const clean = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[,.!?]/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^(?:ola eddy|hey eddy|eddy teddy|eddy)\s+/, '')
    .replace(/^(?:por favor |diz me |diz-me |mostra me |mostra-me )/, '').replace(/ (?:eddy|por favor|sff)$/, '');
  if (/["“”«»`]|\b(?:nao|imagina|supondo|se eu disser)\b/.test(text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase())) return false;
  return /^(?:(?:o )?que (?:e que )?(?:tu )?(?:consegues?|podes?|sabes?|fazes?) (?:fazer|fazer aqui|fazer na sala|fazer nesta casa)|(?:o )?que (?:e que )?(?:tu )?fazes?(?: aqui| na sala)?|(?:quais (?:e que )?sao )?(?:as )?(?:tuas )?(?:capacidades|capadidades|funcoes)(?: do eddy)?|(?:(?:podes|consegues) )?(?:(?:faz|fazer|mostra|mostrar|repete|repetir|inicia|iniciar) (?:me )?(?:a |uma )?(?:demonstracao|demo|espetaculo)(?: (?:da sala|das luzes|do eddy|outra vez))?|demonstra (?:o )?que consegues fazer)|demonstracao|demo)(?: para mim)?$/.test(clean) ||
    /^(?:(?:podes|consegues) )?(?:mostra|mostrar|diz|dizer)(?: me)? (?:o )?que (?:e que )?(?:tu )?(?:consegues|podes|sabes) fazer$/.test(clean);
}

function pioneer(host, port = 8102) {
  let localAddress;
  let link;
  function command(value, expected) {
    return new Promise((resolve, reject) => {
      if (!link || link.destroyed) {
        link = net.createConnection(port, host);
        link.on('error', () => {}); // The active command handles its own error.
      }
      const connection = link;
      const timer = setTimeout(() => connection.destroy(new Error('O Pioneer não confirmou ' + value + ' a tempo.')), 2100);
      let received = '';
      function sendCommand() {
        localAddress = connection.localAddress;
        connection.write(value + '\r');
      }
      function cleanup() {
        clearTimeout(timer);
        connection.off('connect', sendCommand);
        connection.off('data', read);
        connection.off('error', fail);
        connection.off('close', closed);
      }
      function fail(error) { cleanup(); reject(error); }
      function closed() { fail(new Error('O Pioneer fechou a ligação.')); }
      function read(data) {
        received += data.toString('ascii');
        const line = received.split(/[\r\n]/).slice(0, -1).find(item => item.startsWith(expected));
        if (line) { cleanup(); resolve(line); }
      }
      connection.on('data', read);
      connection.once('error', fail);
      connection.once('close', closed);
      if (connection.connecting) connection.once('connect', sendCommand);
      else sendCommand();
    });
  }

  async function transport(action, args = '') {
    const service = 'urn:schemas-upnp-org:service:AVTransport:1';
    const response = await fetch('http://' + host + ':8080/AVTransport/ctrl', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2000),
      headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"' + service + '#' + action + '"' },
      body: '<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:' + action +
        ' xmlns:u="' + service + '"><InstanceID>0</InstanceID>' + args + '</u:' + action + '></s:Body></s:Envelope>'
    });
    if (!response.ok) {
      const detail = (await response.text()).match(/<errorCode>(\d+)<\/errorCode>/)?.[1];
      throw new Error('O Pioneer recusou ' + action + (detail ? ' (' + detail + ')' : ''));
    }
    return response.text();
  }

  return {
    command, transport, close: () => link?.destroy(),
    async play(audio, signal, format = 'mp3') {
      const multichannel = format !== 'mp3';
      const route = '/' + randomUUID() + '.' + format;
      const mime = format === 'wav' ? 'audio/wav' : multichannel ? 'audio/flac' : 'audio/mpeg';
      let fetchedAt = 0;
      let transportState = '';
      const relay = http.createServer((request, response) => {
        if ((request.socket.remoteAddress !== host && request.socket.remoteAddress !== '::ffff:' + host) || request.url !== route || !['HEAD', 'GET'].includes(request.method)) {
          response.writeHead(404).end();
          return;
        }
        if (request.method === 'GET' && !fetchedAt) fetchedAt = Date.now();
        response.useChunkedEncodingByDefault = false;
        response.writeHead(200, {
          'Content-Type': mime, 'Connection': 'close', 'icy-name': 'Eddy',
          ...(multichannel ? { 'Content-Length': audio.length } : { 'contentFeatures.dlna.org': 'DLNA.ORG_PN=MP3;DLNA.ORG_OP=00;DLNA.ORG_CI=0' })
        });
        if (request.method === 'HEAD') { response.end(); return; }
        if (multichannel) { response.end(audio); return; }
        response.flushHeaders();
        response.write(audio);
        // Keep the stream open while older DMR firmware starts audio playback.
        const tail = setTimeout(() => response.end(), 18000);
        response.once('close', () => clearTimeout(tail));

      });
      try {
        await new Promise((resolve, reject) => {
          relay.once('error', reject);
          relay.listen(0, localAddress, resolve);
        });
        const url = 'http://' + localAddress + ':' + relay.address().port + route;
        const metadata = '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
          '<item id="1" parentID="0" restricted="1"><dc:title>Eddy</dc:title><upnp:class>object.item.audioItem.' + (multichannel ? 'musicTrack' : 'audioBroadcast') + '</upnp:class>' +
          '<res protocolInfo="http-get:*:' + mime + ':*">' + url + '</res></item></DIDL-Lite>';
        signal.throwIfAborted();
        const uriArgs = '<CurrentURI>' + url + '</CurrentURI><CurrentURIMetaData>' +
          metadata.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</CurrentURIMetaData>';
        try {
          await transport('SetAVTransportURI', uriArgs);
        } catch {
          signal.throwIfAborted();
          await command('47FN', 'FN47');
          await wait(800, undefined, { signal });
          await transport('SetAVTransportURI', uriArgs);
        }
        await transport('Play', '<Speed>1</Speed>');
        for (let attempt = 0; attempt < 16; attempt++) {
          signal.throwIfAborted();
          const state = await transport('GetTransportInfo');
          transportState = state.match(/<CurrentTransportState>([^<]+)/)?.[1] || transportState;
          if (fetchedAt && state.includes('<CurrentTransportState>PLAYING</CurrentTransportState>')) return fetchedAt;
          await wait(250, undefined, { signal });
        }
        throw new Error(fetchedAt ? 'O Pioneer recebeu o ficheiro sem confirmar reprodução. Estado: '+transportState+'.' : 'O Pioneer não pediu o ficheiro de voz.');
      } finally {
        // The receiver may still be fetching the short clip after reporting PLAYING.
        setTimeout(() => { relay.close(); relay.closeAllConnections(); }, 20000).unref();
      }
    }
  };
}

async function televisionMute(host, desired) {
  const service = 'urn:schemas-upnp-org:service:RenderingControl:1';
  const action = desired === undefined ? 'GetMute' : 'SetMute';
  const response = await fetch('http://' + host + ':9197/upnp/control/RenderingControl1', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1400),
    headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"' + service + '#' + action + '"' },
    body: '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:' + action +
      ' xmlns:u="' + service + '"><InstanceID>0</InstanceID><Channel>Master</Channel>' +
      (desired === undefined ? '' : '<DesiredMute>' + Number(desired) + '</DesiredMute>') +
      '</u:' + action + '></s:Body></s:Envelope>'
  });
  if (!response.ok) throw new Error('A TV recusou o ajuste de som.');
  if (desired !== undefined) return desired;
  const value = (await response.text()).match(/<CurrentMute>([01])<\/CurrentMute>/)?.[1];
  if (value === undefined) throw new Error('A TV não confirmou o estado de silêncio.');
  return value === '1';
}

function clipLevels(wav) {
  let index = 12;
  while (index + 8 < wav.length && wav.toString('ascii', index, index + 4) !== 'data') {
    const size = wav.readUInt32LE(index + 4);
    index += 8 + size + (size & 1);
  }
  const stride = 44100 / 25 * 4;
  const levels = [];
  for (let start = index + 8; start + 3 < wav.length; start += stride) {
    const end = Math.min(start + stride, wav.length);
    let sum = 0;
    for (let sample = start; sample + 1 < end; sample += 4) sum += wav.readInt16LE(sample) ** 2;
    levels.push(Math.min(1, Math.sqrt(Math.max(0, Math.sqrt(sum * 4 / (end - start)) - 120) / 6500)));
  }
  return levels;
}

function stereoCues(cues) {
  const cut = cues.voice[2] - 1500;
  return {
    voice: [0, 700, 1500, cues.voice[3] - cut],
    blackout: cues.blackout - cut,
    end: cues.end - cut
  };
}

function roomDemo({ home, config, tv, emit, refresh }) {
  const clipDir = path.join(__dirname, 'data', 'room-demo');
  const getClip = index => fs.readFile(path.join(clipDir, (index + 1) + '.wav')).catch(() => null);
  const write = async (id, body) => {
    const reply = await requestJson(home.hueUrl('lights/' + id + '/state'), { method: 'PUT', body, timeout: 1700 });
    if (!Array.isArray(reply) || reply.some(part => part.error)) throw new Error('Uma luz não confirmou a alteração.');
  };
  let running = null;
  let demoTv = null;
  let previousPalette = -1;

  async function run(signal) {
    if (running) throw new ApiError('A demonstração já está a decorrer.', 409);
    const stop = new AbortController();
    running = stop;
    const abort = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(195000)]);
    const receiver = pioneer(config.roomDemo.pioneerHost);
    let show, soundBefore, soundPreparation, television, tvWasMuted, syncBefore, savedLights = [];
    let led = [], rowIds = [], speakerPlayed = false, satellite = false;
    let restoreShowMute = false;
    const choice = (previousPalette + 1 + Math.floor(Math.random() * (PALETTES.length - 1))) % PALETTES.length;
    previousPalette = choice;
    const palette = PALETTES[choice];
    const narration = (index, levels) => emit({ type: 'room-demo-line', text: LINES[index], levels });
    const pause = ms => wait(ms, undefined, { signal: abort });
    const set = (ids, xy, bri, transitiontime = 9) => {
      abort.throwIfAborted();
      return Promise.all(ids.map(id => write(id, { on: true, xy, bri, transitiontime })));
    };
    const cross = async (rows, first, second, tempo) => {
      for (const [index, row] of rows.entries()) {
        await Promise.all([
          set(row.slice(0, 1), index % 2 ? second : first, 208, 3),
          set(row.slice(1), index % 2 ? first : second, 119, 3)
        ]);
        await pause(tempo);
      }
    };
    try {
      show = await Promise.all([
        fs.readFile(path.join(clipDir, 'show.json'), 'utf8').then(JSON.parse),
        fs.readFile(path.join(clipDir, 'show-explosion.flac')),
        fs.readFile(path.join(clipDir, 'show-speakers.flac'))
      ]).catch(() => null);
      const hue = config.hue;
      await Promise.race([home.writeQueue, pause(3500)]);
      abort.throwIfAborted();
      const [lights, strip] = await Promise.all([
        requestJson(home.hueUrl('lights'), { timeout: 1700 }),
        requestJson(home.hueUrl('groups/' + (hue.groups?.sanca || '82')), { timeout: 1700 })
      ]);
      abort.throwIfAborted();
      if (!Array.isArray(strip.lights) || !strip.lights.length) throw new Error('Não encontrei a fita LED.');
      led = strip.lights.map(String).filter(id => lights[id]?.state?.reachable !== false);
      rowIds = ROWS.map(row => row.map(n => String(hue.lights['foco-' + n])).filter(id => lights[id]?.state?.reachable !== false));
      if (Math.random() < 0.5) rowIds.reverse();
      const ids = [...new Set([...led, ...rowIds.flat()])];
      if (!ids.length || ids.some(id => !lights[id]?.state)) throw new Error('Não encontrei as luzes da sala.');
      savedLights = ids.map(id => [id, lights[id].state]);
      if (config.sync?.host) {
        syncBefore = await home.syncState().catch(() => null);
        if (syncBefore?.active) await home.setSync(false);
      }
      abort.throwIfAborted();
      soundPreparation = (async () => {
        const read = async (command, prefix) => {
          await pause(120);
          try { return await receiver.command(command, prefix); }
          catch {
            await pause(250);
            return receiver.command(command, prefix);
          }
        };
        const power = await read('?P', 'PWR');
        if (show && power === 'PWR1') {
          await receiver.command('PO', 'PWR0');
          await pause(4000);
        }
        const input = await read('?F', 'FN');
        const volume = await read('?V', 'VOL');
        const mute = await read('?M', 'MUT');
        if (!/^PWR[01]$/.test(power) || !/^FN\d\d$/.test(input) || !/^VOL\d{3}$/.test(volume) || !/^MUT[01]$/.test(mute)) return false;
        soundBefore = { power, input, volume, mute };
        abort.throwIfAborted();
        if (!show && power === 'PWR1') {
          await receiver.command('PO', 'PWR0');
        }
        if (!show) await receiver.command('MO', 'MUT0').catch(async error => {
          if (await receiver.command('?M', 'MUT') !== 'MUT0') throw error;
        });
        if (!show && power === 'PWR1') await pause(4000);
        if (show) {
          if (input === 'FN47') await receiver.transport('Stop').catch(() => {});
          if (input !== 'FN44') await receiver.command('44FN', 'FN44');
        }
        return true;
      })().catch(error => { console.warn('Demonstração/Pioneer:', error.message); return false; });
      const travel = await Promise.all([
        fs.readFile(path.join(clipDir, 'travel.flac')),
        fs.readFile(path.join(clipDir, 'travel.json'), 'utf8').then(JSON.parse)
      ]).catch(() => null);
      television = (async () => {
        if (!tv || travel || show) return false;
        const host = config.samsungTv.host;
        tvWasMuted = await televisionMute(host).catch(() => undefined);
        if (tvWasMuted === false) await televisionMute(host, true).catch(() => {});
        await soundPreparation;
        const status = await tv('on', abort);
        if (!status.includes('está a responder na rede')) return false;
        abort.throwIfAborted();
        if (tvWasMuted === undefined) tvWasMuted = await televisionMute(host).catch(() => undefined);
        if (tvWasMuted === false) await televisionMute(host, true).catch(() => {});
        return true;
      })().catch(() => false);
      const clips = await Promise.all(LINES.map((_, index) => getClip(index)));
      const duration = index => Math.round((clips[index]?.length || 176400 * 6) / 176400 * 1000 / 1.3);
      const finishLine = (index, started) => pause(Math.max(0, duration(index) - (Date.now() - started)));
      const [ready, tvResult] = show ? [false, false] : await Promise.all([soundPreparation, television]);
      emit({ type: 'room-demo-start' });
      if (show) {
        const [cue, explosion, speakers] = show;
        const prepEnds = Date.now() + 100000;
        demoTv = { id: randomUUID(), phase: 'prepare', ready: false, audio: {} };
        const wakeTv = tv ? tv('watch', abort).catch(() => false) : Promise.resolve(false);
        emit({ type: 'room-demo-tv', id: demoTv.id });
        let pioneerReady = false;
        let televisionReady = false;
        soundPreparation.then(value => { pioneerReady = value; });
        wakeTv.then(value => { televisionReady = value; });
        while (Date.now() < prepEnds && !(demoTv.ready && pioneerReady && televisionReady)) {
          await pause(Math.min(100, Math.max(0, prepEnds - Date.now())));
        }
        if (!demoTv.ready || !pioneerReady || !televisionReady) {
          console.warn('Demonstração/preparação: leitor=%s, Pioneer=%s, televisão=%s', demoTv.ready, pioneerReady, televisionReady);
          demoTv.phase = 'failure';
          await pause(4500);
          return { speakers: false, surround: false, satellite: false, preparationFailed: true };
        }
        tvWasMuted = await televisionMute(config.samsungTv.host).catch(error => {
          console.warn('Demonstração/volume inicial TV:', error.message);
          return undefined;
        });
        if (tvWasMuted === false) await televisionMute(config.samsungTv.host, true).catch(error => {
          console.warn('Demonstração/mute inicial TV:', error.message);
        });
        const white = [0.313, 0.329];
        const focusIds = nums => nums.map(n => String(hue.lights['foco-' + n])).filter(id => ids.includes(id));
        const allFocus = focusIds([4, 8, 3, 7, 2, 6, 1, 5]);
        const off = list => Promise.all(list.map(id => write(id, { on: false, transitiontime: 0 })));
        let highlighted = [];
        const highlight = async nums => {
          const selected = focusIds(nums);
          const outgoing = highlighted.filter(id => !selected.includes(id));
          const incoming = selected.filter(id => !highlighted.includes(id));
          highlighted = selected;
          await Promise.all([off(outgoing), set(incoming, white, 254, 0)]);
        };
        const phase = name => { demoTv.phase = name; };
        const tabletNarration = async (name, clip) => {
          phase(name);
          const limit = Date.now() + 9500;
          while (!demoTv.audio[clip] && Date.now() < limit) await pause(80);
          if (!demoTv.audio[clip]) throw new Error('O tablet não confirmou o início da fala: ' + clip);
          return demoTv.audio[clip];
        };
        const at = (anchor, when) => pause(Math.max(0, anchor + when - Date.now()));
        const network = async () => {
          const input = await receiver.command('?F', 'FN');
          if (input === 'FN44') return;
          if (input === 'FN47') {
            await receiver.transport('Stop').catch(() => {});
            await receiver.command('25FN', 'FN25');
            await pause(750);
          }
          await receiver.command('44FN', 'FN44');
          await pause(700);
        };
        const play = track => receiver.play(track, AbortSignal.any([abort, AbortSignal.timeout(5500)]), 'flac');
        const playCue = async (name, track, selectInput = false) => {
          try {
            if (selectInput) await network();
            if (soundBefore.mute === 'MUT1' && !restoreShowMute) {
              await receiver.command('MO', 'MUT0');
              restoreShowMute = true;
            }
            const startedAt = await play(track);
            speakerPlayed = true;
            return startedAt;
          } catch (error) {
            abort.throwIfAborted();
            console.warn('Demonstração/Pioneer ' + name + ':', error.message);
            void receiver.transport('Stop').catch(() => {});
            return tabletNarration(name + '-local', name);
          }
        };
        await Promise.all([off(led), set(allFocus, white, 51, 0)]);
        const goAt = await tabletNarration('ready-line', 'comecar');
        await at(goAt, 1800);
        const openingAt = await tabletNarration('opening', 'opening');
        for (const [index, id] of allFocus.entries()) {
          await at(openingAt, cue.focus[index]);
          await set([id], white, 254, 0);
        }
        await at(openingAt, cue.led);
        await set(led, white, 254, 0);
        await at(openingAt, cue.openingEnd - cue.explosion + 200);
        const blastAt = await playCue('explosion', explosion);
        demoTv.blackoutAt = blastAt + cue.explosion;
        phase('blackout-armed');
        await at(blastAt, cue.explosion);
        phase('blackout');
        emit({ type: 'room-demo-blackout' });
        await off(ids);
        await pause(2600);

        emit({ type: 'room-demo-reveal' });
        const whisperAt = await tabletNarration('whisper', 'tv');
        await at(whisperAt, cue.tvLed);
        await set(led, white, 254, 0);
        await at(whisperAt, cue.tvEnd + 350);
        phase('tablet-tv');
        await pause(3000);
        const satelliteAt = await tabletNarration('satellite-line', 'satellite');
        await at(satelliteAt, 2400);
        await receiver.transport('Stop').catch(() => {});
        await pause(500);
        const satelliteControl = pioneer(config.roomDemo.pioneerHost, 23);
        try {
          satellite = await satelliteControl.command('06FN', 'FN06').then(() => true, () => false);
        } finally {
          satelliteControl.close();
        }
        if (!satellite) {
          receiver.close();
          satellite = await receiver.command('06FN', 'FN06').then(() => true, () => false);
        }
        if (satellite) {
          await receiver.command(soundBefore.volume.slice(3) + 'VL', soundBefore.volume).catch(() => {});
          await televisionMute(config.samsungTv.host, false).catch(() => {});
        }
        phase('satellite');
        await pause(3000);
        await televisionMute(config.samsungTv.host, true).catch(() => {});
        phase('speakers');
        emit({ type: 'room-demo-reveal' });
        const speakerAt = await playCue('speakers', speakers, true);
        await at(speakerAt, cue.speakers);
        emit({ type: 'room-demo-line', text: 'Ou posso eu ir para as colunas!', external: true });
        await at(speakerAt, cue.left);
        await highlight([1, 5]);
        await at(speakerAt, cue.leftEnd);
        await highlight([]);
        await at(speakerAt, cue.right);
        await highlight([4, 8]);
        await at(speakerAt, cue.rightEnd);
        await highlight([]);
        for (const [index, focus] of [5, 1, 2, 3, 4, 8].entries()) {
          await at(speakerAt, cue['word' + index]);
          await highlight([focus]);
        }
        await at(speakerAt, cue.laugh);
        await highlight([]);
        await at(speakerAt, cue.end + 400);
        return { speakers: true, surround: true, satellite };
      }
      if (travel && ready) {
        const [audio, cue] = travel;
        if (tv && await tv('watch', abort).catch(() => false)) {
          demoTv = { id: randomUUID(), phase: 'prepare', ready: false, audio: {} };
          emit({ type: 'room-demo-tv', id: demoTv.id });
          const deadline = Date.now() + 37000;
          while (!demoTv.ready && Date.now() < deadline) await pause(250);
          if (!demoTv.ready) demoTv.phase = 'skip';
        }
        if (soundBefore.input === 'FN44' || soundBefore.input === 'FN47') {
          await receiver.transport('Stop').catch(() => {});
          await receiver.command('25FN', 'FN25');
          await pause(900);
        }
        await receiver.command('44FN', 'FN44');
        await receiver.command('150VL', 'VOL150');
        await pause(900);
        await receiver.play(audio, abort, 'flac');
        speakerPlayed = true;
        await receiver.command('VU', 'VOL151');
        if (await receiver.command('?M', 'MUT') === 'MUT0') {
          await receiver.command('MF', 'MUT1');
        }
        const start = Date.now();
        const at = ms => pause(Math.max(0, start + ms - Date.now()));
        const announce = (text, levels) => emit({ type: 'room-demo-line', text, levels, external: true });
        await set(ids, palette[0], 95, 4);
        await at(cue.opening);
        announce('Olha para cima. Ouve bem.', cue.mouth?.opening);
        await at(cue.blackout);
        if (demoTv?.ready) demoTv.phase = 'blackout';
        emit({ type: 'room-demo-blackout' });
        await Promise.all(ids.map(id => write(id, { on: false, transitiontime: 0 })));
        await at(cue.reveal);
        if (demoTv?.ready) demoTv.phase = 'reveal';
        emit({ type: 'room-demo-reveal' });
        await set(rowIds[0], palette[1], 85, 10);
        await at(cue.closing);
        announce('Também posso mandar o Rocky aspirar e depois lavar a cozinha.', cue.mouth?.closing);
        await cross(rowIds, palette[2], palette[3], 350);
        await at(cue.end);
        return { speakers: true, surround: true, satellite: false };
      }
      const opening = Date.now();
      narration(0);
      await set(led, palette[0], 170, 8);
      await set(rowIds.flat(), palette[0], 35, 7);
      await cross(rowIds, palette[2], palette[1], 460);
      await cross([...rowIds].reverse(), palette[1], palette[3], 500);
      await set(led, palette[1], 160, 5);
      const spatial = ready && await Promise.all([
        fs.readFile(path.join(clipDir, 'spatial.mp3')),
        fs.readFile(path.join(clipDir, 'spatial.json'), 'utf8').then(JSON.parse)
      ]).catch(() => null);
      await finishLine(0, opening);

      emit({ type: 'room-demo-blackout' });
      await Promise.all(ids.map(id => write(id, { on: false, transitiontime: 1 })));
      await pause(1250);
      if (spatial) {
        const network = await receiver.command('?F', 'FN').then(input => {
          if (input === 'FN47' || input === 'FN44') return true;
          return receiver.command('44FN', 'FN44').then(() => true);
        }).catch(() => false);
        if (network) {
          await receiver.transport('Stop').catch(() => {});
          await receiver.command('161VL', 'VOL').catch(() => {});
          await receiver.command('MF', 'MUT1').catch(() => {});
        }
      }
      const surroundTrack = spatial && config.roomDemo.surround === true && await fs.readFile(path.join(clipDir, 'spatial.wav')).catch(() => null);
      const surroundAt = surroundTrack && await receiver.play(surroundTrack, abort, 'wav').catch(async error => {
        console.warn('Demonstração/WAV:', error.message);
        await receiver.transport('Stop').catch(() => {});
        await pause(450);
        return 0;
      });
      const fetchedAt = surroundAt || (spatial && await receiver.play(spatial[0], abort).catch(error => { console.warn('Demonstração/DLNA:', error.message); return 0; }));
      speakerPlayed = Boolean(fetchedAt);
      const left = rowIds.flatMap(row => row.slice(0, 1));
      const right = rowIds.flatMap(row => row.slice(1));
      const spotlight = numbers => {
        const selected = new Set(numbers.map(n => String(hue.lights['foco-' + n])));
        return Promise.all(ids.map(id => write(id, selected.has(id)
          ? { on: true, xy: [0.313, 0.329], bri: 254, transitiontime: 0 }
          : { on: false, transitiontime: 0 })));
      };
      if (speakerPlayed) {
        await receiver.command('161VL', 'VOL').catch(() => {});
        await receiver.command('MF', 'MUT1').catch(() => {});
        const cues = surroundAt ? spatial[1] : stereoCues(spatial[1]);
        const at = ms => pause(Math.max(0, fetchedAt + ms - Date.now()));
        await at(cues.voice[0]);
        const spots = rowIds.flat();
        await set(spots.slice(0, 3), palette[0], 76, 50);
        await at(cues.voice[1]);
        await set(spots.slice(3, 6), palette[0], 76, 50);
        await at(cues.voice[2]);
        await spotlight([4, 8]);
        await at(cues.voice[3]);
        await spotlight([1, 5]);
        await at(cues.blackout);
        await Promise.all(ids.map(id => write(id, { on: false, transitiontime: 0 })));
        await at(cues.end);
      } else {
        await set(rowIds.flat(), palette[0], 76, 50);
      }
      emit({ type: 'room-demo-reveal' });
      await cross(rowIds, palette[2], palette[1], 355);
      if (ready && tvResult) {
        await receiver.command('MO', 'MUT0').catch(() => {});
        satellite = await receiver.command('06FN', 'FN06').then(() => true, () => false);
        if (satellite) {
          const tvLine = Date.now();
          narration(2);
          await finishLine(2, tvLine);
          await pause(250);
          if (tvWasMuted !== undefined) await televisionMute(config.samsungTv.host, false).catch(() => {});
          await receiver.command('MF', 'MUT1').catch(() => {});
          await pause(2700);
          await receiver.command('MO', 'MUT0').catch(() => {});
          if (tvWasMuted !== undefined) await televisionMute(config.samsungTv.host, true).catch(() => {});
        }
      }
      for (const [index, [front, back]] of [[left, right], [right, left], [left, right]].entries()) {
        await Promise.all([
          set(front, palette[(index + 2) % 4], 212, 7),
          set(back, palette[(index + 1) % 4], 67, 7)
        ]);
        await pause(650);
      }
      await cross([...rowIds].reverse(), palette[2], palette[3], 330);
      await set(ids, palette[3], 145, 12);
      const closing = Date.now();
      narration(3);
      await finishLine(3, closing);
      await pause(Math.max(0, 30000 - (Date.now() - opening)));
      return { speakers: speakerPlayed, surround: Boolean(surroundAt), satellite };
    } catch (error) {
      if (demoTv && !stop.signal.aborted) {
        demoTv.phase = 'failure';
        await wait(4500);
      }
      throw error;
    } finally {
      // Wait for the bounded wake sequence before restoring its state.
      await Promise.allSettled([soundPreparation, television]);
      await Promise.allSettled([
        tvWasMuted !== undefined ? televisionMute(config.samsungTv.host, tvWasMuted) : null,
        Promise.allSettled(savedLights.map(([id, state]) => {
          const restore = { on: state.on, transitiontime: 16 };
          if (Number.isFinite(state.bri)) restore.bri = state.bri;
          if (state.colormode === 'ct' && state.ct) restore.ct = state.ct;
          else if (state.colormode === 'hs' && Number.isFinite(state.hue) && Number.isFinite(state.sat)) {
            restore.hue = state.hue;
            restore.sat = state.sat;
          } else if (Array.isArray(state.xy)) restore.xy = state.xy;
          return write(id, restore);
        })),
        (async () => {
          if (!soundBefore) return;
          if (speakerPlayed) await receiver.transport('Stop').catch(() => {});
          if (!show) await receiver.command('MO', 'MUT0').catch(() => {});
          await receiver.command(soundBefore.input.slice(2) + 'FN', soundBefore.input).catch(() => {});
          await receiver.command(soundBefore.volume.slice(3) + 'VL', soundBefore.volume).catch(() => {});
          if (restoreShowMute || (!show && soundBefore.mute === 'MUT1')) {
            await receiver.command('MF', 'MUT1').catch(() => {});
          }
          if (!show && soundBefore.power === 'PWR1') await receiver.command('PF', 'PWR1').catch(() => {});
        })()
      ]);
      receiver.close();
      if (syncBefore?.active) {
        await Promise.race([home.setSync(true), wait(3500)]).catch(() => {});
      }
      running = null;
      demoTv = null;
      emit({ type: 'room-demo-end' });
      await refresh().catch(() => {});
    }
  }
  return {
    run,
    active: () => running !== null,
    tvAudio: name => ['opening', 'tv', 'satellite', 'preparar', 'falhou', 'painel', 'quase', 'comecar', 'explosion', 'speakers'].includes(name)
      ? fs.readFile(path.join(clipDir, (['preparar', 'falhou'].includes(name) ? 'roteiro-' : 'show-') + name + '.wav')).catch(() => null)
      : null,
    tvState: (id, ready, clip, startedAt) => {
      if (!demoTv || demoTv.id !== id) return { phase: 'end' };
      if (ready && demoTv.phase === 'prepare') demoTv.ready = true;
      const expectedClip = { 'ready-line': 'comecar', opening: 'opening', whisper: 'tv', 'satellite-line': 'satellite', 'explosion-local': 'explosion', 'speakers-local': 'speakers' }[demoTv.phase];
      if (demoTv.audio && expectedClip && clip === expectedClip && Number.isFinite(startedAt) &&
          Math.abs(Date.now() - startedAt) < 5000 && !demoTv.audio[clip]) demoTv.audio[clip] = startedAt;
      return { phase: demoTv.phase, blackoutAt: demoTv.blackoutAt || 0 };
    },
    cancel: () => running?.abort(),
    clip: text => LINES.includes(text) ? getClip(LINES.indexOf(text)) : null
  };
}

module.exports = { roomDemo, isRoomDemoRequest, pioneer };
