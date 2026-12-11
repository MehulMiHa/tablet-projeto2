'use strict';

const dgram = require('node:dgram');
const fs = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { ApiError } = require('./jobs');

const KEYS = {
  off: 'KEY_POWER', louder: 'KEY_VOLUP', quieter: 'KEY_VOLDOWN', mute: 'KEY_MUTE',
  source: 'KEY_SOURCE', home: 'KEY_HOME', back: 'KEY_RETURN', enter: 'KEY_ENTER',
  up: 'KEY_UP', down: 'KEY_DOWN', left: 'KEY_LEFT', right: 'KEY_RIGHT',
  next: 'KEY_CHUP', previous: 'KEY_CHDOWN', play: 'KEY_PLAY', pause: 'KEY_PAUSE'
};

function tvOrder(text) {
  const phrase = text.replace(/[.!?]+$/, '').replace(/[, ]+(?:agora|por favor|sff)$/, '').trim();
  if (/^(?:(?:diz(?:-me| me)?|sabes) se )?(?:(?:a )?(?:tv|televisao)(?: da sala)? (?:esta|ta) ligada|(?:esta|ta) (?:a )?(?:tv|televisao)(?: da sala)? ligada|(?:esta|ta) ligada (?:a )?(?:tv|televisao)(?: da sala)?)$/.test(phrase)) return 'status';
  if (/^(?:mostra(?:r)?(?:[- ]me)?|espelha(?:r)?|ver|ve|abre|abrir|poe|por|mete|meter|quero ver) (?:a |o )?(?:(?:tela|ecra|imagem) (?:da )?)?(?:(?:tv|televisao)(?: da sala)?|(?:tela|ecra))(?: (?:no|em|para o|para) tablet)$/.test(phrase)) return 'watch';
  const match = phrase.match(/^(.+?)\s+(?:(?:a|na|da|o|no|do) )?(?:tv|televisao)(?: da sala)?[.!?]*$/);
  if (!match) return null;
  const order = match[1].replace(/\s+(?:a|na|da|o|no|do)$/, '');
  const patterns = {
    on: /^(liga|acende)$/, off: /^(desliga|apaga)$/,
    louder: /^(aumenta|sobe) (?:o )?(?:som|volume)$/,
    quieter: /^(baixa|reduz|diminui) (?:o )?(?:som|volume)$/,
    mute: /^(silencia|cala|tira o som|mete em silencio|ativa o silencio|tira do silencio)$/,
    source: /^(muda|abre|mostra) (?:a )?(?:fonte|entrada|lista de entradas)$/,
    home: /^(abre|mostra) (?:o )?(?:menu|inicio)$/,
    back: /^(volta atras|retrocede)$/, enter: /^(confirma|seleciona)$/,
    up: /^sobe$/, down: /^desce$/, left: /^(vai|anda) para a esquerda$/, right: /^(vai|anda) para a direita$/,
    next: /^(sobe o canal|proximo canal)$/, previous: /^(desce o canal|canal anterior)$/,
    play: /^(reproduz|retoma)$/, pause: /^(pausa|para)$/
  };
  return Object.keys(patterns).find(key => patterns[key].test(order)) || null;
}

function samsungTv(config, tokenFile) {
  const base = 'http://' + config.host + ':8001/api/v2/';
  const reachable = async () => {
    try {
      const response = await fetch(base, { signal: AbortSignal.timeout(900), redirect: 'error' });
      if (!response.ok) return false;
      const device = (await response.json()).device;
      return device?.modelName === config.model && !/^(?:off|standby)$/i.test(device.PowerState ?? '');
    } catch { return false; }
  };
  let remoteSocket;
  let openingRemote;
  let idleTimer;
  const WebSocket = require('ws');

  function resetRemoteIdle(socket) {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (remoteSocket === socket) socket.close(); }, 12000);
    idleTimer.unref();
  }

  async function connectRemote() {
    if (remoteSocket?.readyState === WebSocket.OPEN) return remoteSocket;
    if (openingRemote) return openingRemote;
    openingRemote = (async () => {
      const token = (await fs.readFile(tokenFile, 'utf8').catch(() => '')).trim();
      const query = new URLSearchParams({ name: Buffer.from('Eddy').toString('base64') });
      if (token) query.set('token', token);
      return new Promise((resolve, reject) => {
        const socket = new WebSocket('wss://' + config.host + ':8002/api/v2/channels/samsung.remote.control?' + query, {
          rejectUnauthorized: false, handshakeTimeout: 5000
        });
        let authorized = false;
        const timer = setTimeout(() => fail('A televisão ainda não autorizou o comando Eddy.'), 8000);
        function fail(message) {
          clearTimeout(timer);
          if (remoteSocket === socket) remoteSocket = undefined;
          if (!authorized) reject(new ApiError(message, 503));
          if (socket.readyState !== WebSocket.CLOSED) socket.close();
        }
        socket.on('error', () => fail('Não consegui ligar ao comando local da televisão.'));
        socket.on('close', () => fail('A televisão fechou a ligação ao comando.'));
        socket.on('message', raw => {
          let reply;
          try { reply = JSON.parse(raw); } catch { return; }
          if (reply.event === 'ms.channel.unauthorized') return fail('A televisão recusou o acesso ao Eddy.');
          if (reply.event !== 'ms.channel.connect' || authorized) return;
          authorized = true;
          clearTimeout(timer);
          remoteSocket = socket;
          if (reply.data?.token) fs.writeFile(tokenFile, String(reply.data.token), { mode: 0o600 }).catch(() => {});
          resetRemoteIdle(socket);
          resolve(socket);
        });
      });
    })();
    try { return await openingRemote; }
    finally { openingRemote = undefined; }
  }

  return async function control(action, signal, value) {
    if (action === 'volume') {
      const service = 'urn:schemas-upnp-org:service:RenderingControl:1';
      const method = value === undefined ? 'GetVolume' : 'SetVolume';
      const response = await fetch('http://' + config.host + ':9197/upnp/control/RenderingControl1', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1800),
        headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"' + service + '#' + method + '"' },
        body: '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:' + method +
          ' xmlns:u="' + service + '"><InstanceID>0</InstanceID><Channel>Master</Channel>' +
          (value === undefined ? '' : '<DesiredVolume>' + value + '</DesiredVolume>') +
          '</u:' + method + '></s:Body></s:Envelope>'
      }).catch(() => null);
      if (!response?.ok) throw new ApiError('A TV não disponibilizou o volume.', 503);
      if (value !== undefined) return value;
      const match = (await response.text()).match(/<CurrentVolume>(\d+)<\/CurrentVolume>/);
      if (!match) throw new ApiError('A TV não devolveu o nível de volume.', 503);
      return Number(match[1]);
    }
    signal?.throwIfAborted();
    if (action === 'status') return reachable();
    const toggle = action === 'power';
    if (toggle) action = await reachable() ? 'off' : 'on';
    if (action === 'watch' && await reachable()) return true;
    if (action === 'on' || action === 'watch') {

      const mac = Buffer.from(config.mac.replace(/[:-]/g, ''), 'hex');
      if (mac.length !== 6) throw new ApiError('O endereço da televisão está inválido.');
      const packet = Buffer.concat([Buffer.alloc(6, 255), ...Array(16).fill(mac)]);
      const socket = dgram.createSocket('udp4');
      try {
        await new Promise(resolve => socket.bind(0, resolve));
        socket.setBroadcast(true);
        for (let attempt = 0; attempt < 3; attempt++) {
          signal?.throwIfAborted();
          await new Promise((resolve, reject) => socket.send(packet, 9, config.broadcast, error => error ? reject(error) : resolve()));
          await delay(250, undefined, { signal });
        }
      } finally { socket.close(); }
      for (let attempt = 0; attempt < 8; attempt++) {
        signal?.throwIfAborted();
        if (await reachable()) return action === 'watch' ? true : 'Enviei o sinal para ligar a televisão e ela está a responder na rede.';
        await delay(500, undefined, { signal });
      }
      return action === 'watch' ? false : 'Enviei o sinal para ligar a televisão, mas ela ainda não respondeu.';
    }
    const keys = action === 'channel' ? [...String(value)].map(digit => 'KEY_' + digit) : [KEYS[action]];
    if (!keys[0]) throw new ApiError('Comando de televisão desconhecido.');
    if (action === 'off' && !toggle && !await reachable()) return 'A televisão está em standby ou sem ligação.';
    signal?.throwIfAborted();
    const socket = await connectRemote();
    for (const [index, key] of keys.entries()) {
      if (index) await delay(110, undefined, { signal });
      signal?.throwIfAborted();
      resetRemoteIdle(socket);
      await new Promise((resolve, reject) => {
        socket.send(JSON.stringify({ method: 'ms.remote.control', params: {
          Cmd: 'Click', DataOfCmd: key, Option: 'false', TypeOfRemote: 'SendRemoteKey'
        } }), error => error ? reject(new ApiError('Não consegui enviar o comando à televisão.', 503)) : resolve());
      });
    }
    return action === 'channel' ? 'Pedido enviado para o canal ' + value + '.' : 'Enviei o comando à televisão.';

  };
}

module.exports = { samsungTv, tvOrder };
