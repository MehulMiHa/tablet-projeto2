'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { RobotClient } = require('./robot-client');
const { roomDemo, pioneer } = require('./room-demo');
const { samsungTv } = require('./samsung-tv');
const { HomeClients } = require('./home-clients');
const { FrameStore, PHOTO_ID, uploadImage } = require('./frame-store');
const { DIRECTORY: FAMILY_DIRECTORY, FamilyFiles } = require('./family-files');
const { normalizeRobot, normalizeRooms, withRobotLocation, unknownLocation } = require('./normalize');
const { Jobs, ApiError } = require('./jobs');
const { Assistant, loadAssistantConfig, audioBody } = require('./assistant');
const { RockyCamera } = require('./rocky-camera');
const { synthesizeSpeech } = require('./neural-speech');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json'
};

function readJson(filename, fallback) {
  try { return JSON.parse(fs.readFileSync(filename, 'utf8')); } catch { return fallback; }
}

function loadConfig(filename = process.env.EDDY_CONFIG || path.join(__dirname, 'config.local.json')) {
  const config = readJson(filename, null);
  if (!config) throw new Error('Falta o ficheiro de configuração local do Eddy.');
  return config;
}

function createApp(config, dependencies = {}) {
  const startedAt = Date.now();
  const robot = dependencies.robot || new RobotClient(config.robot);
  const home = dependencies.home || new HomeClients(config);
  const rockyCamera = dependencies.rockyCamera || new RockyCamera({ deviceId: config.robot?.deviceId, home: config.robot?.home });
  const publicRoot = dependencies.publicRoot || path.resolve(__dirname, '..');
  const dataDirectory = config.dataDir || path.join(__dirname, 'runtime');
  const frame = dependencies.frame || new FrameStore(path.join(dataDirectory, 'frame'), { onExpire: album => emit({ type: 'frame', revision: album.revision, presentationChanged: true }) });
  const familyFiles = dependencies.familyFiles || new FamilyFiles(path.join(dataDirectory, FAMILY_DIRECTORY));
  let frameUploads = 0;
  const cacheFile = dependencies.persist === false ? null : path.join(dataDirectory, 'last-state.json');
  const cached = cacheFile ? readJson(cacheFile, {}) : {};
  const initialConnection = () => ({ online: false, error: 'A estabelecer ligação', updatedAt: null });
  const state = {
    connections: { hue: initialConnection(), robot: initialConnection(), sync: initialConnection() },
    lights: cached.lights || { items: [] }, sync: { active: null },
    presence: { motion: null, online: false, stale: true, revision: null, updatedAt: null, changedAt: null, sensorIds: [] },
    robot: cached.robot ? withRobotLocation({ ...cached.robot, online: false }, cached.rooms || []) : {
      online: false, stateCode: null, state: 'unknown', label: 'A ligar ao Rocky', phase: 'unknown',
      battery: null, cleanTimeSeconds: null, cleanAreaM2: null, fanPower: null, fanLabel: null,
      updatedAt: null, alerts: [], currentJob: null, location: unknownLocation(), currentRoomId: null, targetRoomId: null
    },
    rooms: cached.rooms || [],
    weather: cached.weather || { outdoorTemperature: null, indoorTemperature: null, rainProbability: null, updatedAt: null }
  };
  const pending = new Map();
  const polled = {};
  const clients = new Set();
  let mode = 'idle';
  let lastClient = 0;
  let closed = false;
  let tickTimer = null;
  let heartbeat = null;
  let lightsRefreshTimer = null;
  let lightsRefreshQueued = false;
  let lastSaved = 0;
  let savedAlerts = '';
  let map = null;
  const mapVersions = new Map();
  const revision = { hue: 0, sync: 0 };

  function observePresence(event) {
    const confirmed = event.online === true && event.stale !== true && typeof event.motion === 'boolean' && typeof event.signature === 'string';
    if (!confirmed) {
      state.presence = { ...state.presence, motion: null, online: false, stale: true };
      emit({ type: 'state' });
      return;
    }
    state.presence = {
      motion: event.motion, online: true, stale: false, revision: createHash('sha256').update(event.signature).digest('hex'),
      updatedAt: Date.now(), changedAt: event.changedAt || null, sensorIds: event.sensorIds || []
    };
    // Consumers fetch the versioned current state; repeated snapshots are harmless.
    emit({ type: 'state' });
  }

  function emit(event) {
    const message = `data: ${JSON.stringify(event)}\n\n`;
    for (const response of clients) {
      if (response.writableLength > 65536) { response.end(); clients.delete(response); }
      else response.write(message);
    }
  }

  function persist() {
    if (!cacheFile) return;
    const alerts = JSON.stringify(state.robot.alerts);
    if (Date.now() - lastSaved < 30000 && alerts === savedAlerts) return;
    try {
      fs.mkdirSync(dataDirectory, { recursive: true });
      fs.writeFileSync(cacheFile + '.tmp', JSON.stringify({ robot: state.robot, lights: state.lights, rooms: state.rooms, weather: state.weather }));
      fs.renameSync(cacheFile + '.tmp', cacheFile);
      lastSaved = Date.now();
      savedAlerts = alerts;
    } catch (error) { console.error('Não foi possível guardar o último estado:', error.code || 'erro de escrita'); }
  }

  async function runPoll(name, operation) {
    if (pending.has(name)) return pending.get(name);
    const task = Promise.resolve().then(operation).finally(() => {
      polled[name] = Date.now();
      pending.delete(name);
    });
    pending.set(name, task);
    return task;
  }

  function connection(name, error) {
    const previous = state.connections[name];
    state.connections[name] = error ? {
      online: false, error: error.message || 'Sem ligação', updatedAt: previous.updatedAt
    } : { online: true, error: null, updatedAt: Date.now() };
  }

  function pollRobot() {
    return runPoll('robot', async () => {
      try {
        const raw = await robot.call('status');
        state.robot = normalizeRobot(raw, state.robot, Date.now(), state.rooms);
        jobs.observeStatus(state.robot);
        connection('robot', state.robot.online ? null : new Error('O aspirador está sem ligação.'));
        persist();
      } catch (error) {
        state.robot = withRobotLocation({ ...state.robot, online: false }, state.rooms);
        connection('robot', error);
      }
      emit({ type: 'state', robotUpdatedAt: state.robot.updatedAt });
      return state.robot;
    });
  }

  function pollLights() {
    return runPoll('hue', async () => {
      const expected = revision.hue;
      try {
        const received = await home.lights();
        if (expected === revision.hue) acceptLights(received);
      } catch (error) {
        if (expected === revision.hue) {
          connection('hue', error);
          observePresence({ motion: null });
        }
      }
    });
  }

  function acceptLights(received) {
    const changed = !state.connections.hue.online || received.dark !== state.lights.dark ||
      received.motionDark !== state.lights.motionDark || JSON.stringify(received.items) !== JSON.stringify(state.lights.items);
    state.lights = received;
    connection('hue');
    persist();
    if (changed) emit({ type: 'lights', lights: state.lights, connection: state.connections.hue });
  }

  function scheduleLightRefresh() {
    if (closed || lightsRefreshQueued) return;
    lightsRefreshQueued = true;
    lightsRefreshTimer = setTimeout(async () => {
      try {
        await pending.get('hue');
        lightsRefreshQueued = false;
        if (!closed) await pollLights();
      } catch { lightsRefreshQueued = false; }
    }, 80);
  }

  function pollSync() {
    return runPoll('sync', async () => {
      const expected = revision.sync;
      try {
        const received = await home.syncState();
        if (expected === revision.sync) { state.sync = received; connection('sync'); }
      } catch (error) { if (expected === revision.sync) connection('sync', error); }
    });
  }

  async function changeSync(active) {
    const expected = ++revision.sync;
    try {
      const received = await home.setSync(active);
      if (expected === revision.sync) {
        state.sync = received;
        connection('sync');
        emit({ type: 'state' });
      }
      return received;
    } catch (error) {
      if (expected === revision.sync) connection('sync', error);
      throw error;
    }
  }

  function pollRooms() {
    return runPoll('rooms', async () => {
      try {
        const data = await robot.call('rooms');
        state.rooms = normalizeRooms(data.rooms, data.maps);
        state.robot = withRobotLocation(state.robot, state.rooms);
        delete state.roomsError;
        persist();
        emit({ type: 'state', robotUpdatedAt: state.robot.updatedAt });
      } catch (error) {
        if (!state.rooms.length) state.roomsError = error.message;
      }
    });
  }

  function pollWeather() {
    return runPoll('weather', async () => {
      try { state.weather = await home.weather(); persist(); } catch { /* Last confirmed weather retains its timestamp. */ }
    });
  }

  function namedMap(currentMap) {
    const currentRoomId = Number.isInteger(currentMap.currentRoomId) && currentMap.currentRoomId > 0 ? currentMap.currentRoomId : null;
    const room = state.rooms.find(room => room.id === currentRoomId);
    return {
      ...currentMap, currentRoomId,
      currentRoomName: room ? room.name : undefined,
      currentRoomSource: currentRoomId === null ? null : 'map.vacuum_room'
    };
  }

  async function getMap() {
    if (map && Date.now() - map.updatedAt < 30000) return namedMap(map);
    const receivedMap = await runPoll('map', async () => {
      const received = await robot.call('map');
      const image = Buffer.from(received.imageBase64 || '', 'base64');
      if (image.length < 24 || image.length > 10 * 1024 * 1024 || !Number.isInteger(received.width) || !Number.isInteger(received.height)) throw new ApiError('O Rocky ainda não devolveu um mapa válido.', 502);
      const updatedAt = Date.now();
      map = { ...received, image, imageBase64: undefined, updatedAt, imageUrl: `/api/robot/map.png?mapVersion=${updatedAt}` };
      // A second consumer can refresh the map between metadata and PNG reads.
      // Keep both snapshots so each marker/calibration uses its exact image.
      mapVersions.set(String(updatedAt), map);
      while (mapVersions.size > 2) mapVersions.delete(mapVersions.keys().next().value);
      return map;
    });
    return namedMap(receivedMap);
  }

  const jobs = new Jobs({
    robot,
    commandProfile: config.robot?.commandProfile,
    autoMopDetachConfirmed: config.robot?.autoMopDetachConfirmed === true,
    getStatus: force => force ? pollRobot() : state.robot,
    getRooms: () => state.rooms,
    stateFile: dependencies.persist === false ? null : path.join(dataDirectory, 'jobs.json'),
    onChange: currentJob => {
      state.robot.currentJob = currentJob;
      emit({ type: 'state' });
    }
  });
  state.robot.currentJob = jobs.snapshot();

  function snapshot() {
    return { now: Date.now(), ...state, robot: { ...state.robot, currentJob: jobs.snapshot() }, alerts: state.robot.alerts || [] };
  }

  function allowedOrigin(origin) {
    return !origin || [
      'http://127.0.0.1:3000', 'http://localhost:3000',
      ...(config.allowedOrigins || [])
    ].includes(origin.toLowerCase());
  }

  function send(response, status, data) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(data));
  }

  async function body(request, maxBytes = 65536) {
    let length = 0;
    const chunks = [];
    for await (const chunk of request) {
      length += chunk.length;
      if (length > maxBytes) throw new ApiError('Pedido demasiado grande.', 413);
      chunks.push(chunk);
    }
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      return parsed;
    } catch { throw new ApiError('O pedido não contém dados válidos.'); }
  }

  function validateLightControl(data) {
    const known = ['sanca', ...Object.keys(config.hue?.lights || {})];
    if (!Array.isArray(data.ids) || !data.ids.length || data.ids.length > 9 || data.ids.some(id => !known.includes(id))) throw new ApiError('Escolhe as luzes que queres ajustar.');
    if (data.on !== undefined && typeof data.on !== 'boolean') throw new ApiError('Estado de luz inválido.');
    if (data.brightness !== undefined && (!Number.isFinite(data.brightness) || data.brightness < 1 || data.brightness > 100)) throw new ApiError('O brilho deve ficar entre 1% e 100%.');
    if (data.temperature !== undefined && (!Number.isFinite(data.temperature) || data.temperature < 2000 || data.temperature > 6500)) throw new ApiError('A temperatura deve ficar entre 2000 K e 6500 K.');
    if (data.xy !== undefined && (!Array.isArray(data.xy) || data.xy.length !== 2 ||
        data.xy.some(value => !Number.isFinite(value) || value < 0 || value > 1))) throw new ApiError('Cor inválida.');
    if ((data.hue !== undefined || data.saturation !== undefined) &&
        (!Number.isInteger(data.hue) || data.hue < 0 || data.hue > 65535 ||
         !Number.isInteger(data.saturation) || data.saturation < 0 || data.saturation > 254)) throw new ApiError('Cor inválida.');
    if (data.on === undefined && data.brightness === undefined && data.temperature === undefined) throw new ApiError('Escolhe um ajuste para as luzes.');
    return [...new Set(data.ids)];
  }

  async function changeLights(data) {
    if (demo?.active()) throw new ApiError('A demonstração está a usar as luzes.', 409);
    const ids = validateLightControl(data);
    revision.hue++;
    try { acceptLights(await home.controlLights(ids, data)); }
    catch (error) { connection('hue', error); pollLights().catch(() => {}); throw error; }
    return state.lights;
  }

  const television = config.samsungTv ? samsungTv(config.samsungTv, path.join(__dirname, 'data', 'samsung-tv-token')) : null;
  const demo = config.roomDemo?.pioneerHost ? roomDemo({ home, config, tv: television, emit, refresh: pollLights }) : null;
  const assistant = new Assistant(dependencies.assistantConfig || loadAssistantConfig(config.assistant), {
    ...(dependencies.assistantDependencies || {}),
    snapshot,
    refresh: async () => { await Promise.all([pollRobot(), pollLights(), pollSync(), pollRooms()]); },
    actions: {
      ...(television ? { control_tv: television } : {}),
      ...(demo ? { room_demo: demo.run } : {}),
      set_lights: async data => {
        const lights = await changeLights(data);
        const confirmed = data.ids.every(id => {
          const item = lights.items?.find(light => light.id === id);
          return item && item.reachable !== false && (data.on === undefined || item.on === data.on) &&
            (data.brightness === undefined || Math.abs(item.brightness - data.brightness) <= 2) &&
            (data.temperature === undefined || Math.abs(item.temperature - data.temperature) <= 200);
        });
        return { ok: true, confirmed, warnings: lights.warnings || [] };
      },
      set_tv_sync: async data => ({ ok: true, confirmed: (await changeSync(data.active)).active === data.active }),
      clean_rooms: async (data, id) => {
        await pollRobot();
        return jobs.start({ requestId: id, vacuumRooms: data.mode === 'mop' ? [] : data.roomIds,
          mopRooms: data.mode === 'vacuum' ? [] : data.roomIds, suction: data.suction, water: data.water });
      },
      control_robot: async (data, id) => {
        const result = await jobs.control({ requestId: id, action: data.action });
        pollRobot().catch(() => {});
        return result;
      }
    }
  });

  const exchangeCall = require('./tablet-call').tabletCall();
  const pairing = require('./tablet-pairing').tabletPairing(dependencies.tabletPairingHash);
  const phonePresence = require('./device-presence').devicePresence();
  let tabletBattery = null;
  const currentTabletBattery = () => tabletBattery && Date.now() - tabletBattery.updatedAt < 100000 ? tabletBattery : null;
  async function serveAssistant(request, response, pathname) {
    const host = (request.headers.host || '').toLowerCase();
    const origin = request.headers.origin;
    const port = request.socket.localPort;
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host) ||
        (origin && origin.toLowerCase() !== `http://${host}`) ||
        request.headers['sec-fetch-site'] === 'cross-site') throw new ApiError('Origem não autorizada.', 403);
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (pathname === '/api/assistant/status' && request.method === 'GET') send(response, 200, assistant.status());
    else if (pathname === '/api/assistant/phone-presence' && request.method === 'POST') {
      const { id, name, wifi } = await body(request, 1024);
      if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || typeof name !== 'string' ||
          !name.trim() || name.length > 40 || typeof wifi !== 'boolean') throw new ApiError('Dispositivo inválido.', 400);
      response.setHeader('Cache-Control', 'no-store');
      send(response, 200, phonePresence.heartbeat(id, name.trim(), wifi));
    }
    else if (pathname === '/api/assistant/connected-phones' && request.method === 'GET') {
      response.setHeader('Cache-Control', 'no-store');
      send(response, 200, { devices: phonePresence.list() });
    }
    else if (pathname === '/api/assistant/tablet-status' && request.method === 'POST') {
      const { percent, charging } = await body(request, 1024);
      if (!Number.isInteger(percent) || percent < 0 || percent > 100 || typeof charging !== 'boolean') {
        throw new ApiError('Estado da bateria inválido.', 400);
      }
      tabletBattery = { percent, charging, updatedAt: Date.now() };
      send(response, 200, { ok: true });
    }
    else if (pathname === '/api/assistant/pair-create' && request.method === 'POST') {
      const result = pairing.create();
      if (!result) throw new ApiError('O emparelhamento está indisponível.', 503);
      response.setHeader('Cache-Control', 'no-store');
      send(response, 200, result);
    }
    else if (pathname === '/api/assistant/pair-redeem' && request.method === 'POST') {
      const { code } = await body(request, 1024);
      const result = pairing.redeem(code);
      if (!result) throw new ApiError('Código inválido ou expirado.', 403);
      response.setHeader('Cache-Control', 'no-store');
      send(response, 200, result);
    }
    else if (['/api/assistant/call-phone', '/api/assistant/call-tablet'].includes(pathname) && request.method === 'POST') {
      response.setHeader('Cache-Control', 'no-store');
      const side = pathname.endsWith('-phone') ? 'phone' : 'tablet';
      const message = await body(request);
      if (message.action === 'relay') {
        const relay = dependencies.callRelay;
        if (!relay) return send(response, 200, {});
        const username = Math.floor(Date.now() / 1000 + 7200) + ':' + randomUUID();
        const credential = createHmac('sha1', relay.secret).update(username).digest('base64');
        return send(response, 200, { address: relay.address, username, credential });
      }
      if (side === 'phone' && message.action === 'prepare-announcement') {
        const name = typeof message.name === 'string' ? message.name.trim() : '';
        if (frame.snapshot().tabletSettings?.eddy !== false && /^[\p{L}\p{M}\p{N} '’.-]{1,40}$/u.test(name)) {
          synthesizeSpeech('Estou a receber uma chamada de ' + name + '… Vou atender.').catch(() => {});
        }
        return send(response, 202, { accepted: true });
      }
      const inviting = side === 'phone' && ['invite', 'start'].includes(message.action);
      if (inviting) {
        if (!clients.size) throw new ApiError('O painel Eddy não está disponível.', 503);
        if (frame.snapshot().tabletSettings?.eddy === false) throw new ApiError('A Eddy está desligada.', 409);
      }
      const result = exchangeCall(side, message);
      if (inviting || (side === 'phone' && message.action === 'offer')) emit({ type: 'video-call-signal' });
      send(response, 200, result);
    }
    else if (pathname === '/api/assistant/room-remote' && request.method === 'POST') {
      const { device, action: requestedAction, value } = await body(request, 1024);
      let action = requestedAction;
      if (device === 'tv' && ['power', 'on', 'off', 'louder', 'quieter', 'mute', 'source', 'home', 'back', 'enter',
        'up', 'down', 'left', 'right', 'next', 'previous', 'volume', 'channel'].includes(action)) {
        if (!television) throw new ApiError('A TV da sala não está configurada.', 503);
        if (action === 'volume') {
          if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 100)) throw new ApiError('Volume inválido.');
          const volume = await television(action, undefined, value);
          return send(response, 200, { value: volume });
        }
        if (action === 'channel' && (!Number.isInteger(value) || value < 1 || value > 999)) throw new ApiError('Canal inválido.');
        send(response, 200, { message: await television(action, undefined, value) });
      } else if (device === 'pioneer' && ['power', 'on', 'off', 'louder', 'quieter', 'mute', 'tv', 'volume'].includes(action)) {
        if (!config.roomDemo?.pioneerHost) throw new ApiError('O Pioneer não está configurado.', 503);
        if (action === 'volume' && value !== undefined &&
            (!Number.isFinite(value) || value < -80 || value > 0 || !Number.isInteger(value * 2))) throw new ApiError('Volume inválido.');
        let receiver = pioneer(config.roomDemo.pioneerHost, 23);
        try {
          if (action === 'volume') {
            const code = value === undefined ? null : String(value * 2 + 161).padStart(3, '0');
            const reply = await receiver.command(code === null ? '?V' : code + 'VL', code === null ? 'VOL' : 'VOL' + code);
            if (!/^VOL\d{3}$/.test(reply)) throw new Error('Volume inválido');
            return send(response, 200, { value: (Number(reply.slice(3)) - 161) / 2 });
          }
          if (action === 'power' || action === 'on' || action === 'off') {
            const power = await receiver.command('?P', 'PWR').catch(() => {
              receiver.close();
              receiver = pioneer(config.roomDemo.pioneerHost);
              return receiver.command('?P', 'PWR');
            });
            if (action === 'power') {
              if (power !== 'PWR0' && power !== 'PWR1') throw new Error('Estado de energia inválido');
              action = power === 'PWR0' ? 'off' : 'on';
            }
            if ((action === 'on' && power === 'PWR0') || (action === 'off' && power === 'PWR1')) {
              return send(response, 200, { message: 'O Pioneer já está ' + (action === 'on' ? 'ligado.' : 'desligado.') });
            }
          }
          const commands = { on: ['PO', 'PWR0'], off: ['PF', 'PWR1'], louder: ['VU', 'VOL'], quieter: ['VD', 'VOL'], tv: ['06FN', 'FN06'] };
          if (action === 'mute') {
            const muted = await receiver.command('?M', 'MUT') === 'MUT1';
            await receiver.command(muted ? 'MO' : 'MF', muted ? 'MUT0' : 'MUT1');
          } else await receiver.command(...commands[action]);
          send(response, 200, { message: requestedAction === 'power' ? (action === 'on' ? 'Pioneer ligado.' : 'Pioneer desligado.') : 'Comando confirmado pelo Pioneer.' });
        } catch (error) {
          if (error instanceof ApiError) throw error;
          throw new ApiError('O Pioneer não confirmou o comando.', 503);
        } finally { receiver.close(); }
      } else throw new ApiError('Comando indisponível.', 400);
    }
    else if (pathname === '/api/assistant/watch-tv' && request.method === 'POST' && television) {
      send(response, 200, { ready: await television('watch') });
    }
    else if (pathname === '/api/assistant/message' && request.method === 'POST') {
      const cancellation = new AbortController();
      const disconnect = () => { if (!response.writableEnded) cancellation.abort(); };
      response.once('close', disconnect);
      try { send(response, 200, await assistant.message(await body(request), { signal: cancellation.signal })); }
      finally { response.off('close', disconnect); }
    }
    else if (pathname.startsWith('/api/assistant/room-demo-audio/') && request.method === 'GET' && demo) {
      const audio = await demo.tvAudio(pathname.split('/').pop());
      if (!audio) throw new ApiError('Gravação indisponível.', 404);
      response.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': audio.length, 'Cache-Control': 'no-store' });
      response.end(audio);
    }
    else if (pathname === '/api/assistant/room-demo-tv' && request.method === 'POST' && demo) {
      const { id, ready, clip, startedAt } = await body(request, 1024);
      send(response, 200, demo.tvState(id, ready === true, clip, startedAt));
    }
    else if (pathname === '/api/assistant/room-demo' && request.method === 'POST' && demo) {
      if (frame.snapshot().tabletSettings?.eddy === false) throw new ApiError('A Eddy está desligada.', 409);
      const cancellation = new AbortController();
      const disconnect = () => { if (!response.writableEnded) cancellation.abort(); };
      response.once('close', disconnect);
      try { send(response, 200, await demo.run(cancellation.signal)); }
      finally { response.off('close', disconnect); }
    }
    else if (pathname === '/api/assistant/start-room-demo' && request.method === 'POST' && demo) {
      if (frame.snapshot().tabletSettings?.eddy === false) throw new ApiError('A Eddy está desligada.', 409);
      if (demo.active()) throw new ApiError('A demonstração já está a decorrer.', 409);
      demo.run(new AbortController().signal).catch(error => console.error('Demonstração Eddy:', error.message));
      send(response, 202, { started: true });
    }
    else if (pathname === '/api/assistant/tablet-photos' && request.method === 'POST') {
      const { ids } = await body(request, 12000);
      if (!Array.isArray(ids) || !ids.length || ids.length > 300 || ids.some(id => typeof id !== 'string' || !PHOTO_ID.test(id))) {
        throw new ApiError('Seleciona as fotos que queres apresentar.', 400);
      }
      if (!clients.size) throw new ApiError('O painel Eddy não está disponível no tablet.', 503);
      const album = await frame.list();
      const available = new Set(album.photos.map(photo => photo.id));
      if (ids.some(id => !available.has(id))) throw new ApiError('Uma das fotos já não está na Moldura.', 404);
      const updated = album.enabled ? album : await frame.setEnabled(true);
      emit({ type: 'frame-photos', ids: [...new Set(ids)], revision: updated.revision });
      send(response, 202, { accepted: true });
    }
    else if (pathname === '/api/assistant/tablet-media' && request.method === 'POST') {
      const { action } = await body(request, 2048);
      if (!['tv', 'antena1', 'orbital', 'cidade', 'comercial'].includes(action)) throw new ApiError('Opção indisponível.', 400);
      if (!clients.size) throw new ApiError('O painel Eddy não está disponível no tablet.', 503);
      emit({ type: 'tablet-media', action });
      send(response, 202, { accepted: true });
    }
    else if (pathname === '/api/assistant/tablet-announce' && request.method === 'POST') {
      const { text } = await body(request, 2048);
      if (typeof text !== 'string' || !text.trim() || text.length > 250) throw new ApiError('Escreve uma frase de até 250 caracteres.', 400);
      if (frame.snapshot().tabletSettings?.eddy === false) throw new ApiError('A Eddy está desligada.', 409);
      if (!clients.size) throw new ApiError('O painel Eddy não está disponível no tablet.', 503);
      emit({ type: 'smartthings-announcement', text: text.trim() });
      send(response, 202, { accepted: true });
    }
    else if (pathname === '/api/assistant/speech' && request.method === 'POST') {
      const { text } = await body(request);
      if (typeof text !== 'string' || !text.trim() || text.length > 2500) {
        throw new ApiError('Texto de voz inválido.', 400);
      }
      const cancellation = new AbortController();
      const disconnect = () => { if (!response.writableEnded) cancellation.abort(); };
      response.once('close', disconnect);
      try {
        const audio = await synthesizeSpeech(text, cancellation.signal);
        response.setHeader('X-Eddy-Voice', 'gemini-tts');
        response.writeHead(200, {
          'Content-Type': 'audio/wav', 'Content-Length': audio.length, 'Cache-Control': 'no-store'
        });
        response.end(audio);
      } finally { response.off('close', disconnect); }
    }
    else if (pathname === '/api/assistant/live' && request.method === 'POST') {
      if (request.headers['content-type'] !== 'application/octet-stream') throw new ApiError('Formato de áudio inválido.', 415);
      const cancellation = new AbortController();
      const disconnect = () => { if (!response.writableEnded) cancellation.abort(); };
      response.once('close', disconnect);
      async function* frames() {
        let bytes = 0;
        let remainder = Buffer.alloc(0);
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          bytes += chunk.length;
          if (bytes > 480000) throw new ApiError('Gravação demasiado longa.', 413);
          const data = remainder.length ? Buffer.concat([remainder, chunk]) : chunk;
          const size = data.length & ~1;
          if (size) yield data.subarray(0, size);
          remainder = data.subarray(size);
        }
      }
      try {
        const turn = await assistant.transcribeStream(frames(), { signal: cancellation.signal, sessionId: request.headers['x-eddy-session'] });
        request.resume();
        send(response, turn ? 200 : 503, turn || { error: 'Live indisponível.' });
      } finally { response.off('close', disconnect); }
    }
    else if (pathname === '/api/assistant/transcribe' && request.method === 'POST') {
      const cancellation = new AbortController();
      const disconnect = () => { if (!response.writableEnded) cancellation.abort(); };
      response.once('close', disconnect);
      try { send(response, 200, await assistant.transcribe(await audioBody(request), { signal: cancellation.signal, sessionId: request.headers['x-eddy-session'], skipLive: request.headers['x-eddy-skip-live'] === '1' })); }
      finally { response.off('close', disconnect); }
    }
    else throw new ApiError('Rota não encontrada.', 404);
  }

  async function serveRockyCamera(request, response, pathname) {
    const port = request.socket.localPort;
    const host = (request.headers.host || '').toLowerCase();
    const origin = request.headers.origin;
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host) ||
        (origin && origin.toLowerCase() !== `http://${host}`) || request.headers['sec-fetch-site'] === 'cross-site') {
      throw new ApiError('Origem não autorizada.', 403);
    }
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Cache-Control', 'no-store');
    if (pathname === '/api/rocky-camera/status' && request.method === 'GET') return send(response, 200, await rockyCamera.status());
    if (pathname === '/api/rocky-camera/pin' && request.method === 'PUT') {
      await rockyCamera.setPin((await body(request)).pin); return send(response, 200, {configured:true});
    }
    if (pathname === '/api/rocky-camera/session' && request.method === 'POST') {
      await rockyCamera.start(); return send(response, 200, {available:true});
    }
    if (pathname === '/api/rocky-camera/session' && request.method === 'DELETE') {
      await rockyCamera.stop(); return send(response, 200, {ok:true});
    }
    if (pathname === '/api/rocky-camera/video' && request.method === 'GET') return rockyCamera.video(response);
    throw new ApiError('Rota não encontrada.', 404);
  }

  function sendAlbum(response, status, album) {
    const manageUrl = dependencies.frameAdminAddress?.();
    const battery = currentTabletBattery();
    send(response, status, { ...album, ...(manageUrl ? { manageUrl } : {}), ...(battery ? { battery } : {}) });
  }

  async function serveFrame(request, response, pathname) {
    // The panel API stays private even though legacy household routes support extra CORS origins.
    const port = request.socket.localPort;
    const host = (request.headers.host || '').toLowerCase();
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host) ||
        (request.headers.origin && request.headers.origin.toLowerCase() !== `http://${host}`)) {
      throw new ApiError('Origem não autorizada.', 403);
    }
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const method = request.method;
    try {
      if (pathname === '/api/frame/revision' && method === 'GET') {
        const { revision, serverNow } = await frame.list();
        send(response, 200, { revision, serverNow, battery: currentTabletBattery() });
        return;
      }
      if (pathname === '/api/frame' && method === 'GET') {
        sendAlbum(response, 200, await frame.list());
        return;
      }
      let changed;
      let status = 200;
      if (pathname === '/api/frame/tablet-settings' && method === 'PUT') {
        const settings = await body(request);
        changed = await frame.setTabletSettings(settings);
        if (settings.eddy === false) demo?.cancel();
      } else if (pathname === '/api/frame/settings' && method === 'PUT') {
        const data = await body(request);
        if (typeof data.enabled !== 'boolean') throw new ApiError('Escolhe se queres ligar ou desligar a moldura.');
        changed = await frame.setEnabled(data.enabled, data.durationMinutes);
      } else if (pathname === '/api/frame/photos' && method === 'POST') {
        if (frameUploads >= 2) throw new ApiError('Já há fotografias a chegar. Tenta novamente dentro de instantes.', 429);
        frameUploads++;
        try { changed = await frame.add(await uploadImage(request), request.headers['x-photo-name'], request.headers['x-eddy-still-length']); }
        finally { frameUploads--; }
        status = 201;
      } else {
        const [id, part, extra] = pathname.slice('/api/frame/photos/'.length).split('/');
        if (!pathname.startsWith('/api/frame/photos/') || !PHOTO_ID.test(id) || extra !== undefined || part !== undefined && (part !== 'motion' || method !== 'GET')) throw new ApiError('Fotografia não encontrada.', 404);
        if (method === 'GET') {
          const { file, start, end } = await frame.open(id, part === 'motion' ? 'motion' : 'still');
          const length = end - start + 1;
          const headers = { 'Content-Type': part === 'motion' ? 'video/mp4' : 'image/jpeg',
            'Content-Length': length, 'Cache-Control': 'private, no-store' };
          if (part === 'motion') {
            headers['Accept-Ranges'] = 'bytes';
            if (request.headers.range) {
              const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
              const from = range?.[1] ? Number(range[1]) : Math.max(0, length - Number(range?.[2]));
              const to = range?.[1] && range[2] ? Math.min(length - 1, Number(range[2])) : length - 1;
              if (!range || !(range[1] || range[2]) || !Number.isSafeInteger(from) || from > to) {
                await file.close();
                response.writeHead(416, { 'Content-Range': 'bytes */' + length }).end();
                return;
              }
              headers['Content-Range'] = `bytes ${from}-${to}/${length}`;
              headers['Content-Length'] = to - from + 1;
              response.writeHead(206, headers);
              await pipeline(file.createReadStream({ start: start + from, end: start + to }), response);
              return;
            }
          }
          response.writeHead(200, headers);
          await pipeline(file.createReadStream({ start, end }), response);
          return;
        }
        if (method !== 'DELETE') throw new ApiError('Rota não encontrada.', 404);
        changed = await frame.remove(id);
      }
      emit({ type: 'frame', revision: changed.revision, presentationChanged: pathname === '/api/frame/settings' });
      sendAlbum(response, status, changed);
    } catch (error) {
      if (error instanceof ApiError || response.headersSent) throw error;
      console.error('Erro ao aceder à moldura:', error.code || error.name);
      throw new ApiError('A moldura não conseguiu aceder às fotografias guardadas.', 500);
    }
  }

  const server = http.createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const url = new URL(request.url, 'http://127.0.0.1:3000');
      const pathname = decodeURIComponent(url.pathname);
      if (pathname.startsWith('/api/rocky-camera/')) {
        await serveRockyCamera(request, response, pathname);
        return;
      }
      if (pathname.startsWith('/api/assistant/')) {
        await serveAssistant(request, response, pathname);
        return;
      }
      if (pathname === '/api/frame' || pathname.startsWith('/api/frame/')) {
        await serveFrame(request, response, pathname);
        return;
      }
      const origin = request.headers.origin;
      if (!allowedOrigin(origin)) { send(response, 403, { error: 'Origem não autorizada.' }); return; }
      if (origin) { response.setHeader('Access-Control-Allow-Origin', origin); response.setHeader('Vary', 'Origin'); }
      if (request.method === 'OPTIONS') {
        response.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' });
        response.end();
        return;
      }
      if (pathname === '/api/health' && request.method === 'GET') {
        send(response, 200, { ok: true, version: '2.0.0', uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000) });
        return;
      }
      if (pathname === '/api/state' && request.method === 'GET') {
        const requested = url.searchParams.get('mode');
        if (['active', 'idle', 'sleep'].includes(requested)) mode = requested;
        lastClient = Date.now();
        send(response, 200, snapshot());
        return;
      }
      if (pathname === '/api/events' && request.method === 'GET') {
        if (clients.size >= 12) throw new ApiError('Existem demasiadas ligações ao painel.', 429);
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        response.write('retry: 5000\n\n');
        response.write('data: {"type":"state"}\n\n');
        clients.add(response);
        request.on('close', () => clients.delete(response));
        return;
      }
      if (pathname === '/api/lights/control' && request.method === 'POST') {
        const data = await body(request);
        const lights = await changeLights(data);
        send(response, 200, { ok: true, lights, warnings: lights.warnings || [] });
        return;
      }
      if (pathname === '/api/sync' && request.method === 'POST') {
        const data = await body(request);
        if (typeof data.active !== 'boolean') throw new ApiError('Estado de sincronização inválido.');
        const sync = await changeSync(data.active);
        send(response, 200, { ok: true, sync });
        return;
      }
      if (pathname === '/api/robot/clean' && request.method === 'POST') {
        const data = await body(request);
        if (data.zones && data.zones.length) {
          const currentMap = await getMap();
          if (!Array.isArray(currentMap.calibration) || currentMap.calibration.length < 3) throw new ApiError('Aguarda pela calibração do mapa antes de selecionar uma zona.', 503);
        }
        send(response, 202, jobs.start(data));
        return;
      }
      if (pathname === '/api/robot/control' && request.method === 'POST') {
        const result = await jobs.control(await body(request));
        // An in-flight read may have sampled the state before the command.
        (pending.get('robot') || Promise.resolve()).then(pollRobot).catch(() => {});
        send(response, result.ok ? 200 : 502, result);
        return;
      }
      if (pathname === '/api/robot/map' && request.method === 'GET') {
        const currentMap = await getMap();
        const { image, ...metadata } = currentMap;
        send(response, 200, metadata);
        return;
      }
      if (pathname === '/api/robot/map.png' && request.method === 'GET') {
        const version = url.searchParams.get('mapVersion');
        if (version !== null && !/^\d{1,16}$/.test(version)) throw new ApiError('A versão do mapa é inválida.', 400);
        const currentMap = version === null ? await getMap() : mapVersions.get(version);
        if (!currentMap) throw new ApiError('O mapa foi atualizado. Volta a carregar o mapa.', 409);
        response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': currentMap.image.length, 'Cache-Control': 'no-store' });
        response.end(currentMap.image);
        return;
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') throw new ApiError('Rota não encontrada.', 404);
      let filename;
      if (pathname === '/' || pathname === '/index.html') filename = path.join(publicRoot, 'index.html');
      else if (pathname.startsWith('/assets/')) {
        const assetRoot = path.join(publicRoot, 'assets');
        filename = path.resolve(publicRoot, '.' + pathname);
        if (!filename.startsWith(assetRoot + path.sep) || pathname.split('/').some(part => part.startsWith('.'))) throw new ApiError('Ficheiro não encontrado.', 404);
      } else throw new ApiError('Rota não encontrada.', 404);
      const info = await fs.promises.stat(filename).catch(() => null);
      if (!info || !info.isFile()) throw new ApiError('Ficheiro não encontrado.', 404);
      response.writeHead(200, { 'Content-Type': MIME[path.extname(filename)] || 'application/octet-stream', 'Content-Length': info.size, 'Cache-Control': 'no-cache' });
      if (request.method === 'HEAD') response.end();
      else fs.createReadStream(filename).on('error', () => response.destroy()).pipe(response);
    } catch (error) {
      if (response.headersSent) response.destroy();
      else send(response, error.status || 502, { ok: false, error: error.message || 'Não foi possível concluir o pedido.', partial: error.partial || false });
    }
  });
  server.requestTimeout = 60000;
  server.headersTimeout = 10000;

  function tick() {
    if (closed) return;
    const currentMode = Date.now() - lastClient > 30000 ? 'sleep' : mode;
    const intervals = currentMode === 'active' ? { robot: 3000, hue: 2500, sync: 5000 } : currentMode === 'idle' ? { robot: 10000, hue: 5000, sync: 15000 } : { robot: 15000, hue: 10000, sync: 30000 };
    const activeRobot = state.robot.phase !== 'drying_mops' && state.robot.state !== 'stopping_drying' && (state.robot.inCleaning > 0 || state.robot.inReturning > 0 ||
      ['vacuuming', 'mopping', 'vacuum_mop', 'returning', 'washing_mops', 'attaching_mops', 'detaching_mops', 'emptying_dust', 'mapping', 'patrol'].includes(state.robot.phase));
    if (activeRobot) intervals.robot = 3000;
    const operations = { robot: pollRobot, hue: pollLights, sync: pollSync, rooms: pollRooms, weather: pollWeather };
    for (const [name, operation] of Object.entries(operations)) {
      const interval = intervals[name] || (name === 'rooms' ? 300000 : 600000);
      if (!pending.has(name) && Date.now() - (polled[name] || 0) >= interval) operation().catch(() => {});
    }
    tickTimer = setTimeout(tick, 1000);
  }

  function start() {
    home.watchHue(event => {
      if (event.type === 'presence') { observePresence(event); return; }
      if (event.type === 'hue-light') { scheduleLightRefresh(); return; }
      emit(event);
      if (event.type !== 'button' || event.action) return;
      scheduleLightRefresh();
      if (state.sync.active === true && state.connections.sync.online) {
        changeSync(false).catch(() => {});
      }
    });
    heartbeat = setInterval(() => {
      for (const response of clients) response.write(': heartbeat\n\n');
    }, 20000);
    if (heartbeat.unref) heartbeat.unref();
    tick();
  }

  async function close() {
    closed = true;
    demo?.cancel();
    assistant.close();
    await rockyCamera.stop();
    frame.close?.();
    clearTimeout(tickTimer);
    clearTimeout(lightsRefreshTimer);
    clearInterval(heartbeat);
    jobs.close();
    home.close();
    for (const response of clients) response.end();
    clients.clear();
    await robot.close();
    await new Promise(resolve => server.close(resolve));
  }

  server.on('close', () => phonePresence.close());
  return { server, send, body, announce: text => {
    if (frame.snapshot().tabletSettings?.eddy !== false) emit({ type: 'smartthings-announcement', text });
  }, state, jobs, frame, familyFiles, assistant, start, close, snapshot, refresh: { robot: pollRobot, lights: pollLights, sync: pollSync, rooms: pollRooms, weather: pollWeather } };
}

if (require.main === module) {
  const { frameAdminAddress, startConfiguredFrameAdmin } = require('./frame-admin-server');
  const frameAdminDirectory = path.join(__dirname, 'data');
  const relaySecretPath = path.join(frameAdminDirectory, 'call-relay-secret');
  const relayAddress = readJson(path.join(frameAdminDirectory, 'frame-admin.json'), {})?.address;
  const callRelay = relayAddress && fs.existsSync(relaySecretPath) && {
    address: relayAddress,
    secret: fs.readFileSync(relaySecretPath, 'utf8').trim()
  };
  const tabletPairingHash = fs.existsSync(path.join(frameAdminDirectory, 'tablet-view-key-hash'))
    ? fs.readFileSync(path.join(frameAdminDirectory, 'tablet-view-key-hash'), 'utf8').trim() : null;
  const app = createApp(loadConfig(), { frameAdminAddress: () => frameAdminAddress(frameAdminDirectory), callRelay, tabletPairingHash });
  const port = Number(process.env.PORT || 3000);
  let frameAdmin = null;
  let familySftp = null;
  let smartThingsReceiver = null;
  const smartThingsToken = process.env.EDDY_SMARTTHINGS_TOKEN ||
    (require('node:fs').existsSync(path.join(frameAdminDirectory, 'smartthings-token')) ? require('node:fs').readFileSync(path.join(frameAdminDirectory, 'smartthings-token'), 'utf8').trim() : '');
  if (smartThingsToken) {
    smartThingsReceiver = http.createServer(async (request, response) => {
      try {
        if (request.method !== 'POST' || request.url !== '/announce') return app.send(response, 404, {});
        const supplied = Buffer.from(request.headers.authorization || '');
        const expected = Buffer.from('Bearer ' + smartThingsToken);
        if (supplied.length !== expected.length || !require('node:crypto').timingSafeEqual(supplied, expected)) return app.send(response, 401, {});
        const { text } = await app.body(request);
        if (typeof text !== 'string' || !text.trim() || text.length > 250) return app.send(response, 400, {});
        app.announce(text.trim());
        app.send(response, 202, { ok: true });
      } catch {
        if (!response.headersSent) app.send(response, 400, {});
      }
    });
    smartThingsReceiver.on('error', error => console.error('SmartThings:', error.code));
    smartThingsReceiver.listen(18767, '0.0.0.0');
  }
  app.server.listen(port, '127.0.0.1', () => {
    const panelPort = app.server.address().port;
    console.log(`Eddy disponível em http://127.0.0.1:${panelPort}`);
    app.start();
    app.frame.list().catch(error => console.error('A pasta da moldura está indisponível:', error.code || error.name));
    app.familyFiles.list(false).catch(error => console.error('A pasta da família está indisponível:', error.code || error.name));
    let sftpTarget = null;
    try {
      const settings = require(path.join(frameAdminDirectory, 'family-sftp.local.json'));
      familySftp = require('./family-sftp').startFamilySftp(app.familyFiles, settings);
      sftpTarget = { host: settings.host, port: settings.port };
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') console.error('SFTP Família indisponível:', error.code || error.name);
    }
    frameAdmin = startConfiguredFrameAdmin({ dataDirectory: frameAdminDirectory, panelPort, familyFiles: app.familyFiles, familySftp: sftpTarget, callRelay: callRelay ? { host: callRelay.address, port: 3478 } : null });
  });
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    smartThingsReceiver?.close();
    familySftp?.closeClients();
    familySftp?.close();
    const closeAdmin = frameAdmin ? new Promise(resolve => {
      frameAdmin.close(resolve);
      frameAdmin.closeAllConnections();
    }) : Promise.resolve();
    Promise.all([app.close(), closeAdmin]).then(() => process.exit(0)).catch(() => process.exit(1));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createApp, loadConfig };
