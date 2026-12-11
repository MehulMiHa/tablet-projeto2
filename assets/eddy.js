(function () {
  'use strict';

  var API_BASE = window.EDDY_API_BASE || 'http://127.0.0.1:3000';
  var tvControls = false;
  var LIGHT_IDS = ['sanca', 'foco-1', 'foco-2', 'foco-3', 'foco-4', 'foco-5', 'foco-6', 'foco-7', 'foco-8'];
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var SUCTION_LABELS = { 101: 'Silencioso', 102: 'Normal', 103: 'Turbo', 104: 'Máximo' };
  var SLEEP_IDLE_MS = 20 * 60 * 1000;
  try {
    var storedSleepMinutes = Number(localStorage.getItem('eddy.presenceSleepMinutes'));
    if ([5, 10, 20, 30, 60, 120].indexOf(storedSleepMinutes) >= 0) SLEEP_IDLE_MS = storedSleepMinutes * 60000;
  } catch (_) { /* Use the default if storage is unavailable. */ }
  var $ = function (id) { return document.getElementById(id); };
  var state = null;
  var robotAlerts = [];
  var lastRobotUpdate = 0;
  var lastPresenceRevision = null;
  var receivedPresence = false;
  var activityConfirmed = false;
  var lastActivityAt = Date.now();
  var serverOnline = false;
  var stateAttempted = false;
  var selectedLights = new Set(LIGHT_IDS);
  var selectionBackup = new Set(LIGHT_IDS);
  var selecting = false;
  var lightPreview = null;
  var lightBusy = false;
  var robotBusy = false;
  var robotCommand = null;
  var rockySwitchAt = null;
  var rockySwitchWindow = 3000;
  var suppressClockClickUntil = 0;
  var syncBusy = false;
  var pollBusy = false;
  var pollTimer = null;
  var eventStream = null;
  var inactivityTimer = null;
  var sleepTimer = null;
  var wakeGestureActive = false;
  var suppressWakeInputUntil = 0;
  var pointerDown = false;
  var lightDrag = null;
  var suppressFixtureClickUntil = 0;
  var sheetOpen = false;
  var sheetCloseTimer = null;
  var toastTimer = null;
  var screen = 'clock';
  var panelTransitionTimer = null;
  var rememberedAt = 0;
  var rememberedValue = '';
  var emergencyActive = false;
  var roomDemoActive = false;
  var eddyEnabled = true;
  var tvAnnouncement = false;
  var emergencyTimer = null;
  var draft = { vacuumRooms: [], mopRooms: [], suction: 102, water: 15, tab: 'rooms', roomMode: 'vacuum', zoneMode: 'vacuum' };
  var map = { metadata: null, image: null, loading: false, loadedAt: 0, error: '', rectangle: null, gesture: null, transform: null };

  function nativeCall(name, value, extra) {
    try {
      if (window.AndroidSync && typeof window.AndroidSync[name] === 'function') {
        if (arguments.length > 2) return window.AndroidSync[name](value, extra);
        if (arguments.length > 1) return window.AndroidSync[name](value);
        return window.AndroidSync[name]();
      }
    } catch (error) {
      console.warn('Integração Android indisponível', name);
    }
    return null;
  }

  function icon(name) {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', '#i-' + name);
    svg.appendChild(use);
    return svg;
  }

  function clear(element) {
    while (element.firstChild) element.removeChild(element.firstChild);
  }

  function number(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  function asTime(value) {
    if (typeof value === 'number') return value;
    var parsed = Date.parse(value || '');
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function connection(name) {
    return state && state.connections && state.connections[name] ? state.connections[name] : { online: false };
  }

  function robotOnline() {
    return !!(serverOnline && state && state.robot && (connection('robot').online || state.robot.online));
  }

  function lightItems() {
    return state && state.lights && Array.isArray(state.lights.items) ? state.lights.items : [];
  }

  function lightName(id) {
    return id === 'sanca' ? 'Fita LED' : 'Foco ' + id.split('-')[1];
  }

  function selectedTitle() {
    if (selectedLights.size === 9) return 'Sala';
    if (selectedLights.size === 8 && !selectedLights.has('sanca')) return 'Focos';
    if (selectedLights.size === 1) return lightName(Array.from(selectedLights)[0]);
    if (selectedLights.size === 0) return 'Escolher luzes';
    return selectedLights.size + ' luzes selecionadas';
  }

  function showToast(message, error) {
    var toast = $('toast');
    clearTimeout(toastTimer);
    toast.querySelector('span').textContent = message;
    toast.querySelector('use').setAttribute('href', error ? '#i-alert' : '#i-check');
    toast.classList.toggle('is-error', !!error);
    toast.hidden = false;
    requestAnimationFrame(function () { toast.classList.add('is-visible'); });
    toastTimer = setTimeout(function () {
      toast.classList.remove('is-visible');
      setTimeout(function () { if (!toast.classList.contains('is-visible')) toast.hidden = true; }, 220);
    }, error ? 6500 : 3200);
  }

  async function api(path, options) {
    options = options || {};
    var controller = new AbortController();
    var cancel = function () { controller.abort(); };
    if (options.signal) {
      options.signal.addEventListener('abort', cancel, { once: true });
      if (options.signal.aborted) controller.abort();
    }
    var timeout = setTimeout(function () { controller.abort(); }, options.timeout || 10000);
    try {
      var request = { method: options.method || 'GET', signal: controller.signal, cache: 'no-store' };
      if (options.body !== undefined) {
        request.headers = { 'Content-Type': 'application/json' };
        request.body = JSON.stringify(options.body);
      }
      var response = await fetch(API_BASE + path, request);
      var data = null;
      try { data = await response.json(); } catch (error) { /* An empty response has no data. */ }
      if (!response.ok) {
        var reason = data && (data.message || data.error);
        if (reason && typeof reason === 'object') reason = reason.message;
        var failure = new Error(typeof reason === 'string' ? reason : 'O pedido não foi confirmado. Tenta novamente.');
        failure.status = response.status;
        throw failure;
      }
      return data;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('A resposta está a demorar. Confirma a ligação antes de repetir.');
      if (error instanceof TypeError) throw new Error('Sem ligação ao painel. A tentar restabelecer.');
      throw error;
    } finally {
      clearTimeout(timeout);
      if (options.signal) options.signal.removeEventListener('abort', cancel);
    }
  }

  function requestId() {
    var random = new Uint32Array(2);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(random);
    else { random[0] = Math.floor(Math.random() * 4294967296); random[1] = Date.now() >>> 0; }
    return Date.now().toString(36) + '-' + random[0].toString(36) + '-' + random[1].toString(36);
  }

  function restoreSnapshot() {
    var stored = nativeCall('getSnapshot');
    if (!stored) {
      try { stored = localStorage.getItem('eddy.snapshot.v2'); } catch (error) { stored = null; }
    }
    if (stored) {
      try {
        var parsed = JSON.parse(stored);
        state = parsed.state || parsed;
        if (!state || typeof state !== 'object') state = null;
        if (state) {
          robotAlerts = state.robot && Array.isArray(state.robot.alerts) ? state.robot.alerts : (Array.isArray(state.alerts) ? state.alerts : []);
          lastRobotUpdate = state.robot ? asTime(state.robot.updatedAt) : 0;
        }
      } catch (error) { state = null; }
    }
    try {
      var savedDraft = JSON.parse(localStorage.getItem('eddy.cleaning.v2') || 'null');
      if (savedDraft) {
        draft.vacuumRooms = Array.isArray(savedDraft.vacuumRooms) ? savedDraft.vacuumRooms.filter(Number.isFinite) : [];
        draft.mopRooms = Array.isArray(savedDraft.mopRooms) ? savedDraft.mopRooms.filter(Number.isFinite) : [];
        draft.suction = [101, 102, 103, 104].indexOf(savedDraft.suction) >= 0 ? savedDraft.suction : 102;
        draft.water = number(savedDraft.water) !== null ? Math.max(1, Math.min(30, savedDraft.water)) : 15;
        draft.roomMode = ['vacuum', 'mop', 'vacuum_mop'].indexOf(savedDraft.roomMode) >= 0 ? savedDraft.roomMode : 'vacuum';
        draft.zoneMode = ['vacuum', 'mop', 'vacuum_mop'].indexOf(savedDraft.zoneMode) >= 0 ? savedDraft.zoneMode : 'vacuum';
      }
    } catch (error) { /* Storage is optional. */ }
  }

  function rememberSnapshot(force) {
    if (!state) return;
    var snapshot = {
      now: state.now,
      connections: state.connections,
      lights: state.lights,
      sync: state.sync,
      robot: state.robot ? Object.assign({}, state.robot, { alerts: robotAlerts }) : { alerts: robotAlerts },
      rooms: state.rooms,
      alerts: robotAlerts,
      weather: state.weather
    };
    var serialized = JSON.stringify(snapshot);
    if (serialized === rememberedValue || (!force && Date.now() - rememberedAt < 15000)) return;
    rememberedAt = Date.now();
    rememberedValue = serialized;
    try { localStorage.setItem('eddy.snapshot.v2', serialized); } catch (error) { /* Native storage still works. */ }
    nativeCall('rememberSnapshot', serialized);
  }

  function mergeState(incoming) {
    if (!incoming || typeof incoming !== 'object' || !incoming.connections) throw new Error('Resposta incompleta do painel.');
    var previousAlerts = JSON.stringify(robotAlerts);
    var incomingRobot = incoming.robot || {};
    var freshAt = asTime(incomingRobot.updatedAt);
    var freshRobot = !!(incomingRobot.online || (incoming.connections.robot && incoming.connections.robot.online));
    if (freshRobot && freshAt >= lastRobotUpdate && freshAt > 0 && Array.isArray(incomingRobot.alerts)) {
      robotAlerts = incomingRobot.alerts;
      lastRobotUpdate = freshAt;
    }
    if (state && asTime(state.lights && state.lights.updatedAt) > asTime(incoming.lights && incoming.lights.updatedAt)) {
      incoming.lights = state.lights;
      incoming.connections.hue = state.connections.hue;
    }
    state = incoming;
    if (!state.robot) state.robot = {};
    state.robot.alerts = robotAlerts;
    serverOnline = true;
    rememberSnapshot(previousAlerts !== JSON.stringify(robotAlerts));
    applyPresence(incoming.presence);
  }

  var occupancyCount = null;
  var occupancySleepTimer;
  var automatedLighting = Promise.resolve();
  var motionLightBusy = false;
  var motionLightOwned = false;
  var mirrorLightOwned = false;
  var motionLightHandled = false;
  var motionLightOffAt = 0;
  var motionLightTimer;

  function queueAutomatedLights(action) {
    automatedLighting = automatedLighting.then(action).catch(function (error) {
      showToast(error.message, true);
    });
    return automatedLighting;
  }

  function motionSensorActive() {
    var presence = state && state.presence;
    return presence && presence.online === true && presence.stale !== true && presence.motion === true;
  }

  function applyRoomLights(occupied) {
    queueAutomatedLights(async function () {
      if (roomDemoActive || emergencyActive || occupancyCount === null || (occupancyCount > 0) !== occupied) return;
      if (!occupied && $('occupancyDialog').open) return;
      var ids = (occupied ? LIGHT_IDS.slice(1) : LIGHT_IDS).filter(function (id) {
        return id !== 'foco-4';
      });
      var command = occupied ? { ids: ids, on: true, brightness: 50 } : { ids: ids, on: false };
      await api('/api/lights/control', { method: 'POST', body: command, timeout: 45000 });
      await refreshState();
    });
  }

  function applyOccupancy(count, reset, direction) {
    var previous = occupancyCount;
    occupancyCount = count;
    if (reset || count !== previous) clearTimeout(occupancySleepTimer);
    if (reset) return;
    if (direction && !emergencyActive) {
      var assistant = window.EddyAssistant;
      if (assistant && !assistant.isOpen()) {
        var greeting = direction > 0 ? 'Olá!' : 'Até logo!';
        if ($('occupancyDialog').open) {
          nativeCall('assistantAnnounce', greeting);
        } else {
          if (document.body.dataset.sleep === 'true') wake(false);
          assistant.announceRocky(greeting, 'Eddy');
        }
      }
    }
    if (count === null) {
      if (previous !== null) scheduleSleep();
      return;
    }
    if (count === previous || emergencyActive) return;
    if (count > 0 && !(previous > 0)) {
      wake(false);
      applyRoomLights(true);
    } else if (count === 0 && previous > 0 && !$('occupancyDialog').open) {
      occupancySleepTimer = setTimeout(function () {
        if (occupancyCount !== 0 || emergencyActive || $('occupancyDialog').open) return;
        applyRoomLights(false);
        goToSleep();
      }, 3000);
    }
  }

  function repeatMotionLight() {
    if (roomDemoActive || motionLightBusy || emergencyActive || !serverOnline) return;
    var source = lightItems().find(light => light.id === 'foco-8');
    var target = lightItems().find(light => light.id === 'foco-4');
    if (!source || !target || source.reachable === false || target.reachable === false) return;
    if (source.on === true) {
      mirrorLightOwned = true;
      motionLightOwned = false;
      motionLightHandled = false;
      clearTimeout(motionLightTimer);
      motionLightOffAt = 0;
      var colorMatches = source.xy
        ? target.xy && source.xy.every((value, i) => Math.abs(value - target.xy[i]) < 0.001)
        : source.colorMode === 'hs'
          ? source.hue === target.hue && source.saturation === target.saturation && target.colorMode === 'hs'
          : source.temperature === target.temperature;
      if (target.on && target.brightness === source.brightness && colorMatches) return;
      var adjustment = { ids: ['foco-4'], on: true, brightness: Math.max(1, source.brightness) };
      if (source.xy) adjustment.xy = source.xy;
      else if (Number.isInteger(source.hue) && Number.isInteger(source.saturation)) {
        adjustment.hue = source.hue;
        adjustment.saturation = source.saturation;
      } else if (source.temperature) adjustment.temperature = Math.min(6500, Math.max(2000, source.temperature));
      motionLightBusy = true;
      queueAutomatedLights(async function () {
        if (roomDemoActive || emergencyActive || !serverOnline ||
            lightItems().find(light => light.id === 'foco-8') !== source) return;
        var result = await api('/api/lights/control', { method: 'POST', body: adjustment, timeout: 45000 });
        if (result.lights) state.lights = result.lights;
      }).finally(function () { motionLightBusy = false; });
      return;
    }
    if (mirrorLightOwned) {
      mirrorLightOwned = false;
      if (target.on) {
        motionLightBusy = true;
        queueAutomatedLights(async function () {
          if (roomDemoActive || emergencyActive || !serverOnline ||
              lightItems().some(light => light.id === 'foco-8' && light.on)) return;
          var result = await api('/api/lights/control', { method: 'POST', body: { ids: ['foco-4'], on: false }, timeout: 45000 });
          if (result.lights) state.lights = result.lights;
        }).finally(function () { motionLightBusy = false; repeatMotionLight(); });
        return;
      }
    }
    var presence = state && state.presence;
    if (!presence || !presence.online || presence.stale || typeof presence.motion !== 'boolean') return;
    var moving = motionSensorActive();
    if (moving) {
      clearTimeout(motionLightTimer);
      motionLightOffAt = 0;
    } else {
      motionLightHandled = false;
      if (motionLightOwned && !motionLightOffAt) {
        motionLightOffAt = Date.now() + 2000;
        motionLightTimer = setTimeout(repeatMotionLight, 2000);
      }
    }
    if (roomDemoActive || motionLightBusy || emergencyActive || !serverOnline) return;
    if (moving ? motionLightHandled || motionLightOwned || state.lights?.motionDark !== true
      : !motionLightOwned || Date.now() < motionLightOffAt) return;
    motionLightBusy = true;
    queueAutomatedLights(async function () {
      if (roomDemoActive || emergencyActive || !serverOnline) return;
      if (moving !== motionSensorActive() || lightItems().some(light => light.id === 'foco-8' && light.on)) return;
      var spot = lightItems().find(function (light) { return light.id === 'foco-4'; });
      if (!spot || spot.reachable === false) return;
      if (moving) {
        motionLightHandled = true;
        if (spot.on !== false) return;
        await api('/api/lights/control', { method: 'POST', body: { ids: ['foco-4'], on: true, brightness: 100 }, timeout: 45000 });
        motionLightOwned = true;
      } else {
        if (Date.now() < motionLightOffAt || !motionLightOffAt) return;
        // A manual change of brightness takes ownership away from the sensor.
        if (spot.on === true && spot.brightness === 100) {
          await api('/api/lights/control', { method: 'POST', body: { ids: ['foco-4'], on: false }, timeout: 45000 });
        }
        motionLightOwned = false;
        motionLightOffAt = 0;
      }
    }).finally(function () {
      motionLightBusy = false;
      if (moving && motionLightOwned && !motionSensorActive()) repeatMotionLight();
    });
  }

  setInterval(repeatMotionLight, 1000);

  function applyPresence(presence) {
    if (!presence || presence.online !== true || presence.stale === true || typeof presence.motion !== 'boolean' || !presence.revision || presence.revision === lastPresenceRevision) return;
    lastPresenceRevision = presence.revision;
    repeatMotionLight();
    if (occupancyCount !== null) return;
    if (presence.motion) { receivedPresence = true; motionWake(); }
    else noteAbsence(presence.changedAt);
  }

  async function refreshState() {
    if (pollBusy) return;
    pollBusy = true;
    try {
      var mode = document.body.dataset.sleep === 'true' ? 'sleep' : screen === 'clock' ? 'idle' : 'active';
      mergeState(await api('/api/state?mode=' + mode));
    } catch (error) {
      serverOnline = false;
    } finally {
      pollBusy = false;
      stateAttempted = true;
      render();
    }
  }

  async function poll() {
    clearTimeout(pollTimer);
    await refreshState();
    var delay = document.body.dataset.sleep === 'true' ? 10000 : screen === 'clock' ? 5000 : 1700;
    pollTimer = setTimeout(poll, delay);
  }

  function attachEvents() {
    if (!window.EventSource || eventStream) return;
    eventStream = new EventSource(API_BASE + '/api/events');
    eventStream.onopen = function () {
      roomDemoActive = false;
      if (window.EddyFrame) window.EddyFrame.invalidate();
    };
    var receive = function (event) {
      try { handleDeviceEvent(JSON.parse(event.data), event.type); } catch (error) { /* A malformed event is ignored. */ }
    };
    eventStream.onmessage = receive;
    ['button', 'motion', 'state', 'frame', 'lights'].forEach(function (type) { eventStream.addEventListener(type, receive); });
  }

  function handleDeviceEvent(event, eventType) {
    var type = event.type || eventType;
    if (type === 'video-call-signal') {
      window.dispatchEvent(new Event('eddy:call-signal'));
      return;
    }
    if (type === 'tablet-media') {
      if (emergencyActive || document.hidden) return;
      if (event.action === 'tv') $('watchLivingRoomTv').click();
      else if (['antena1', 'orbital', 'cidade', 'comercial'].includes(event.action) && window.EddyAudio) {
        var playback = window.EddyAudio.getState();
        if (playback.id !== event.action || playback.state !== 'playing') {
          window.EddyAudio.playRadio(event.action).catch(function (error) {
            if (error.name !== 'AbortError') showToast(error.message, true);
          });
        }
      }
      return;
    }
    if (type === 'room-demo-tv') {
      if (window.EddyAssistant) window.EddyAssistant.roomDemoLine({ type: 'room-demo-start' });
      if (eddyEnabled && !emergencyActive && typeof event.id === 'string') nativeCall('prepareDemoTvViewer', event.id);
      return;
    }
    if (['room-demo-start', 'room-demo-line', 'room-demo-blackout', 'room-demo-reveal', 'room-demo-end'].includes(type)) {
      if (type === 'room-demo-start') { roomDemoActive = true; if (!emergencyActive) wake(false); }
      if (type === 'room-demo-end') roomDemoActive = false;
      if (eddyEnabled && window.EddyAssistant) window.EddyAssistant.roomDemoLine(event);
      return;
    }
    if (type === 'smartthings-announcement') {
      if (emergencyActive || !eddyEnabled) return;
      if (announceOverTv(event.text, 'Eddy')) return;
      if (window.EddyAssistant && !window.EddyAssistant.isOpen()) {
        wake(false);
        window.EddyAssistant.announceRocky(event.text, 'Eddy', 'assistantSmartThingsAnnouncement');
      } else {
        nativeCall('assistantSmartThingsAnnouncement', event.text);
      }
      return;
    }
    if (type === 'motion') {
      if (event.motion === true) { receivedPresence = true; motionWake(); }
      else if (event.motion === false) noteAbsence(event.changedAt);
      return;
    }
    if (type === 'frame-photos') {
      if (!emergencyActive && window.EddyFrame) {
        window.EddyFrame.presentPhotos(event.ids);
        if (!tvControls && !(window.EddyAssistant && window.EddyAssistant.isOpen())) {
          wake(false);
          showClock(false);
        }
      }
      return;
    }
    if (type === 'frame') {
      if (window.EddyFrame) window.EddyFrame.invalidate(event.revision, event.presentationChanged);
      return;
    }
    if (type === 'lights') {
      if (!state) { refreshState(); return; }
      if (event.lights && Array.isArray(event.lights.items) && event.connection &&
          asTime(event.lights.updatedAt) >= asTime(state.lights && state.lights.updatedAt)) {
        state.lights = event.lights;
        state.connections.hue = event.connection;
        renderLights();
        renderFreshness();
      }
      return;
    }
    if (type === 'button') {
      if (event.action === 'assistant' && window.EddyEndCall?.()) return;
      if (window.EddyCallInProgress?.()) return;
      if (!emergencyActive && event.action !== 'assistant' && event.action !== 'clean-home') {
        nativeCall('showTemporaryTvControls');
      }
      if (emergencyActive || (document.hidden && !(event.action === 'clean-home' && nativeCall('tvViewerActive')))) return;
      var assistant = window.EddyAssistant;
      if (assistant && assistant.isOpen()) {
        rockySwitchAt = null;
        if (assistant.waitingForWallAnswer()) {
          if (event.action === 'assistant' || event.action === 'clean-home') assistant.answerWall(event.action === 'clean-home');
        } else assistant.close();
        return;
      }
      if (event.action === 'assistant') {
        if (window.AndroidSync && assistant) assistant.open();
        return;
      }
      if (event.action === 'clean-home') {
        handleRockySwitch();
        return;
      }
      wake(false);
      if (sheetOpen) closeCleaning();
      setView('lights');
      var group = event.group || event.target;
      if (Array.isArray(event.ids) && event.ids.length) {
        var ids = event.ids.filter(function (id) { return LIGHT_IDS.indexOf(id) >= 0; });
        if (!ids.length) return;
        cancelSelection();
        selectedLights = new Set(ids);
        renderLights();
      } else if (group === 'led' || group === 'sanca') chooseGroup('led');
      else if (group === 'spots' || group === 'focos') chooseGroup('spots');
      else if (group === 'all' || group === 'sala') chooseGroup('all');
      return;
    }
    if (type === 'state') refreshState();
  }

  function updateClock() {
    var date = new Date();
    var minute = date.getHours() * 60 + date.getMinutes();
    var volume = minute >= 600 && minute < 1230 ? 100 : (minute >= 480 && minute < 600 || minute >= 1230 && minute < 1350) ? 80 : 50;
    nativeCall('setScheduledMediaVolume', volume);
    var time = date.toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit', hour12: false });
    $('ambientTime').textContent = time;
    $('headerTime').textContent = time;
    var dateLabel = date.toLocaleDateString('pt-PT', { weekday: 'long', day: 'numeric', month: 'long' });
    $('ambientDate').textContent = dateLabel.charAt(0).toUpperCase() + dateLabel.slice(1);
    renderFreshness();
  }

  var absenceTimerEnabled = false;

  function scheduleSleep() {
    clearTimeout(sleepTimer);
    if (!absenceTimerEnabled || document.body.dataset.sleep === 'true' || occupancyCount > 0) return;
    var remaining = lastActivityAt + SLEEP_IDLE_MS - Date.now();
    if (remaining <= 0) goToSleep();
    else sleepTimer = setTimeout(goToSleep, remaining);
  }

  function noteAbsence(changedAt) {
    // A first current absence can predate a renderer restart. Later false reports
    // must not restart the countdown or cancel an intentional manual wake.
    if (!receivedPresence && !activityConfirmed) {
      var observedAt = asTime(changedAt);
      if (observedAt > 0) lastActivityAt = Math.min(Date.now(), observedAt);
    }
    receivedPresence = true;
    scheduleSleep();
    updateFrame();
  }

  function resetSleepTimer(confirmActivity) {
    lastActivityAt = Date.now();
    if (confirmActivity !== false) activityConfirmed = true;
    scheduleSleep();
  }

  function markInteraction(confirmActivity) {
    resetSleepTimer(confirmActivity !== false);
    if (window.EddyFrame) window.EddyFrame.noteActivity();
    clearTimeout(inactivityTimer);
    inactivityTimer = setTimeout(function checkIdle() {
      if ($('occupancyDialog').open || pointerDown || sheetOpen || (window.EddyAssistant && window.EddyAssistant.isOpen()) || (screen === 'robot' && window.EddyRockyCamera && window.EddyRockyCamera.keepScreenOpen())) { inactivityTimer = setTimeout(checkIdle, 10000); return; }
      if (screen !== 'clock') showClock();
    }, 10000);
  }

  function wake(openControls) {
    var wasSleeping = document.body.dataset.sleep === 'true';
    delete document.body.dataset.sleep;
    if (wasSleeping) nativeCall('setDimmed', false);
    resetSleepTimer();
    if (openControls) setView('lights');
    else if (wasSleeping) {
      showClock(false);
      refreshState();
    }
    updateFrame();
  }

  function motionWake() {
    var returned = document.body.dataset.sleep === 'true';
    wake(false);
    var clean = robotAlerts.some(function (alert) { return alert.id === 'clean-water-empty'; });
    var dirty = robotAlerts.some(isDirtyWaterAlert);
    if (returned && serverOnline && robotOnline() && (clean || dirty) && window.EddyAssistant && typeof window.EddyAssistant.waterReminder === 'function') {
      var message = clean && dirty ? 'O Rocky precisa de água limpa e de esvaziar a água suja.' : clean ? 'O Rocky precisa de água limpa. Podes encher o depósito da base?' : 'O depósito de água suja do Rocky precisa de ser esvaziado.';
      window.EddyAssistant.waterReminder(message);
    }
    if (returned && !emergencyActive && document.body.dataset.assistant !== 'true' && window.EddyClockWake) window.EddyClockWake.play();
  }

  function showClock(animate) {
    if (tvControls) {
      nativeCall('hideTemporaryTvControls');
      return;
    }
    var snapshot = null;
    if (screen !== 'clock' && animate !== false) {
      try { snapshot = window.EddyPanelTransition.captureView(screen); } catch (error) { /* The clock remains available during recovery. */ }
    }
    window.EddyPanelTransition.cancel();
    if (window.EddyPages) window.EddyPages.cancel();
    if (screen === 'lights') transitionPanel('room-out', snapshot ? 1300 : 520);
    closeCleaning();
    cancelSelection();
    $('lightScope').open = false;
    selectedLights = new Set(LIGHT_IDS);
    screen = 'clock';
    document.body.dataset.screen = 'clock';
    $('dashboard').setAttribute('aria-hidden', 'true');
    $('ambient').setAttribute('aria-hidden', 'false');
    renderLights();
    renderAmbient();
    if (snapshot) {
      try { window.EddyPanelTransition.play(snapshot, 'clock'); }
      catch (error) { window.EddyPanelTransition.cancel(); }
    }
  }

  function goToSleep() {
    if (window.EddyCallInProgress?.()) return;
    if ($('occupancyDialog').open) return;
    if (emergencyActive && !$('emergencyLight').hidden) { resetSleepTimer(); return; }
    if (window.EddyClockWake) window.EddyClockWake.cancel();
    clearTimeout(sleepTimer);
    clearTimeout(inactivityTimer);
    pointerDown = false;
    lightDrag = null;
    map.gesture = null;
    document.body.dataset.sleep = 'true';
    showClock(false);
    if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur();
    nativeCall('setDimmed', true);
  }

  function captureSleepWake(event) {
    // Consume the complete wake gesture before any hidden control can receive it.
    if (!$('emergencyLight').hidden) return;
    var sleeping = document.body.dataset.sleep === 'true';
    if (!sleeping && !wakeGestureActive && Date.now() >= suppressWakeInputUntil) return;
    if (sleeping) {
      wakeGestureActive = /(?:down|start)$/.test(event.type);
      suppressWakeInputUntil = Date.now() + 800;
      wake(false);
      if (robotOnline() && rockyHasCleaningTask(state && state.robot)) setView('robot', false);
    }
    if (/(?:up|end|cancel)$/.test(event.type)) {
      wakeGestureActive = false;
      suppressWakeInputUntil = Date.now() + 500;
    }
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
  }

  function openFromClock() {
    var robot = state && state.robot;
    var showRobot = robotOnline() && rockyHasCleaningTask(robot);
    var wasSleeping = document.body.dataset.sleep === 'true';
    wake(false);
    setView(showRobot ? 'robot' : 'lights', !wasSleeping);
  }

  function setView(view, withClockAnimation, slideGesture) {
    if (window.EddyClockWake) window.EddyClockWake.cancel();
    var previous = screen;
    var clockTransition = null;
    if (previous === 'clock') {
      $('lightsView').classList.remove('page-arrived');
      $('robotView').classList.remove('page-arrived');
      $('functionsView').classList.remove('page-arrived');
    }
    if (previous === 'clock' && withClockAnimation !== false) {
      try { clockTransition = window.EddyPanelTransition.capture(); } catch (error) { /* Navigation still works without the animation. */ }
    }
    window.EddyPanelTransition.cancel();
    var slide = slideGesture || (previous !== view && previous !== 'clock' && window.EddyPages ? window.EddyPages.prepare(previous, view) : null);
    if (!slide && window.EddyPages) window.EddyPages.cancel();
    if (view === 'lights' && previous === 'clock') {
      transitionPanel(clockTransition ? 'room-in' : 'room-tab', clockTransition ? 1300 : 520);
    } else {
      clearTimeout(panelTransitionTimer);
      delete document.body.dataset.panelTransition;
    }
    screen = view;
    document.body.dataset.screen = view;
    delete document.body.dataset.sleep;
    nativeCall('setDimmed', false);
    $('dashboard').setAttribute('aria-hidden', 'false');
    $('ambient').setAttribute('aria-hidden', 'true');
    $('lightsView').hidden = view !== 'lights';
    $('robotView').hidden = view !== 'robot';
    $('functionsView').hidden = view !== 'functions';
    renderAmbient();
    if (slide) window.EddyPages.play(slide);
    if (clockTransition) {
      try { window.EddyPanelTransition.play(clockTransition, view); }
      catch (error) { window.EddyPanelTransition.cancel(); }
    }
    document.querySelectorAll('[data-view]').forEach(function (button) {
      var active = button.dataset.view === view;
      button.classList.toggle('is-active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    if (view === 'robot') {
      cancelSelection();
      if (!robotBusy) loadMap(false);
    }
    if (view === 'functions') {
      cancelSelection();
      if (window.EddyFrame) window.EddyFrame.invalidate();
    }
    markInteraction();
    refreshState();
  }

  function transitionPanel(direction, duration) {
    clearTimeout(panelTransitionTimer);
    document.body.dataset.panelTransition = direction;
    panelTransitionTimer = setTimeout(function () {
      delete document.body.dataset.panelTransition;
    }, duration);
  }

  function shiftOLED() {
    var minute = Math.floor(Date.now() / 60000);
    var style = document.documentElement.style;
    style.setProperty('--oled-x', (Math.sin(minute / 60 * 2 * Math.PI) * 3).toFixed(2) + 'vw');
    style.setProperty('--oled-y-factor', Math.sin(minute / 720 * 2 * Math.PI).toFixed(4));
    style.setProperty('--alert-oled-x', (((minute % 7) - 3) * 3) + 'px');
    style.setProperty('--alert-oled-y', (((Math.floor(minute / 7) % 7) - 3) * 3) + 'px');
  }

  function buildFixtures() {
    var container = $('spotFixtures');
    for (var index = 1; index <= 8; index++) {
      var column = index > 4 ? 1 : 0;
      var row = 3 - ((index - 1) % 4);
      var group = document.createElementNS(SVG_NS, 'g');
      group.setAttribute('class', 'fixture is-unknown');
      group.setAttribute('data-light-id', 'foco-' + index);
      group.setAttribute('role', 'button');
      group.setAttribute('tabindex', '0');
      group.setAttribute('aria-label', 'Foco ' + index + ', a obter estado');
      group.setAttribute('transform', 'translate(' + (200 + column * 200) + ' ' + (170 + row * 180) + ')');
      [
        ['circle', { 'class': 'spot-well', r: 59 }],
        ['circle', { 'class': 'spot-glow emitted-glow', r: 40, filter: 'url(#softGlow)' }],
        ['circle', { 'class': 'spot-light emitted-light', r: 40 }],
        ['circle', { 'class': 'spot-center', r: 29 }],
        ['circle', { 'class': 'selection-outline', r: 63 }],
        ['circle', { 'class': 'spot-hit', r: 77 }]
      ].forEach(function (definition) {
        var shape = document.createElementNS(SVG_NS, definition[0]);
        Object.keys(definition[1]).forEach(function (key) { shape.setAttribute(key, definition[1][key]); });
        group.appendChild(shape);
      });
      var label = document.createElementNS(SVG_NS, 'text');
      label.setAttribute('class', 'spot-number');
      label.setAttribute('y', '6');
      label.textContent = index;
      group.appendChild(label);
      container.appendChild(group);
    }
    document.querySelectorAll('[data-light-id]').forEach(function (fixture) {
      fixture.addEventListener('click', function () { selectFixture(fixture.dataset.lightId); });
      fixture.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectFixture(fixture.dataset.lightId); }
      });
    });
  }

  function selectFixture(id) {
    if (lightBusy || Date.now() < suppressFixtureClickUntil) return;
    if (selecting) {
      if (selectedLights.has(id)) selectedLights.delete(id);
      else selectedLights.add(id);
    } else selectedLights = new Set([id]);
    markInteraction();
    renderLights();
  }

  function chooseGroup(group) {
    selecting = false;
    document.body.classList.remove('is-selecting');
    selectedLights = new Set(group === 'led' ? ['sanca'] : group === 'spots' ? LIGHT_IDS.slice(1) : LIGHT_IDS);
    renderLights();
  }

  function beginSelection() {
    if (lightBusy) return;
    selectionBackup = new Set(selectedLights);
    selectedLights.clear();
    selecting = true;
    document.body.classList.add('is-selecting');
    renderLights();
  }

  function cancelSelection() {
    if (!selecting) return;
    lightDrag = null;
    $('lightDragBox').hidden = true;
    selectedLights = new Set(selectionBackup);
    selecting = false;
    document.body.classList.remove('is-selecting');
    renderLights();
  }

  function finishSelection() {
    if (selectedLights.size === 0) return;
    selecting = false;
    document.body.classList.remove('is-selecting');
    renderLights();
  }

  function beginLightDrag(event) {
    if (!selecting || lightBusy || !event.isPrimary || event.button !== 0) return;
    if (event.target.closest('button')) return;
    lightDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, box: null };
  }

  function moveLightDrag(event) {
    if (!lightDrag || event.pointerId !== lightDrag.id) return;
    var dx = event.clientX - lightDrag.x;
    var dy = event.clientY - lightDrag.y;
    if (!lightDrag.box && Math.max(Math.abs(dx), Math.abs(dy)) < 14) return;
    var plan = $('roomPlan').getBoundingClientRect();
    var left = Math.max(plan.left, Math.min(lightDrag.x, event.clientX));
    var top = Math.max(plan.top, Math.min(lightDrag.y, event.clientY));
    var right = Math.min(plan.right, Math.max(lightDrag.x, event.clientX));
    var bottom = Math.min(plan.bottom, Math.max(lightDrag.y, event.clientY));
    lightDrag.box = { left: left, top: top, right: right, bottom: bottom };
    var box = $('lightDragBox');
    box.hidden = false;
    box.style.left = (left - plan.left) + 'px';
    box.style.top = (top - plan.top) + 'px';
    box.style.width = (right - left) + 'px';
    box.style.height = (bottom - top) + 'px';
    event.preventDefault();
  }

  function endLightDrag(event, cancelled) {
    if (!lightDrag || event.pointerId !== lightDrag.id) return;
    var box = lightDrag.box;
    lightDrag = null;
    $('lightDragBox').hidden = true;
    if (!box || cancelled) return;
    suppressFixtureClickUntil = Date.now() + 200;
    var hits = Array.from(document.querySelectorAll('#spotFixtures .fixture')).filter(function (fixture) {
      var target = fixture.querySelector('.spot-hit').getBoundingClientRect();
      return box.left <= target.right && box.right >= target.left && box.top <= target.bottom && box.bottom >= target.top;
    }).map(function (fixture) { return fixture.dataset.lightId; });
    var alreadySelected = hits.every(function (id) { return selectedLights.has(id); });
    hits.forEach(function (id) {
      if (alreadySelected) selectedLights.delete(id);
      else selectedLights.add(id);
    });
    renderLights();
  }

  function temperatureRGB(kelvin) {
    var temp = Math.max(2000, Math.min(6500, kelvin)) / 100;
    var red = temp <= 66 ? 255 : 329.698727446 * Math.pow(temp - 60, -.1332047592);
    var green = temp <= 66 ? 99.4708025861 * Math.log(temp) - 161.1195681661 : 288.1221695283 * Math.pow(temp - 60, -.0755148492);
    var blue = temp >= 66 ? 255 : temp <= 19 ? 0 : 138.5177312231 * Math.log(temp - 10) - 305.0447927307;
    return [red, green, blue].map(function (channel) { return Math.round(Math.max(0, Math.min(255, channel))); });
  }

  function renderLights() {
    var items = lightItems();
    var byId = {};
    items.forEach(function (item) { byId[item.id] = item; });
    document.querySelectorAll('[data-light-id]').forEach(function (fixture) {
      var id = fixture.dataset.lightId;
      var item = byId[id];
      var displayed = item;
      if (item && lightPreview && selectedLights.has(id)) displayed = Object.assign({}, item, lightPreview);
      var known = !!(displayed && typeof displayed.on === 'boolean');
      var rgb = displayed && Array.isArray(displayed.rgb) ? displayed.rgb : [190, 200, 190];
      if (displayed && lightPreview && selectedLights.has(id) && lightPreview.temperature) rgb = temperatureRGB(lightPreview.temperature);
      var brightness = displayed && number(displayed.brightness) !== null ? displayed.brightness : 0;
      fixture.style.setProperty('--light-rgb', rgb.map(function (n) { return Math.max(0, Math.min(255, Number(n) || 0)); }).join(', '));
      fixture.style.setProperty('--light-opacity', known && displayed.on ? (.32 + .68 * brightness / 100).toFixed(3) : '.065');
      fixture.classList.toggle('is-on', known && displayed.on);
      fixture.classList.toggle('is-unknown', !known);
      fixture.classList.toggle('is-unreachable', !!(item && item.reachable === false));
      fixture.classList.toggle('is-selected', selectedLights.has(id) && (selecting || selectedLights.size !== 9));
      fixture.setAttribute('aria-pressed', String(selectedLights.has(id)));
      var label = !known ? 'estado indisponível' : displayed.on ? 'ligado, ' + Math.round(brightness) + ' por cento' : 'desligado';
      if (known && (!serverOnline || !connection('hue').online || item.reachable === false)) label += ', última leitura';
      fixture.setAttribute('aria-label', lightName(id) + ', ' + label);
    });

    $('selectionHint').hidden = !selecting;
    $('selectionActions').hidden = !selecting;
    $('finishSelection').disabled = selectedLights.size === 0;
    $('selectedLightTitle').textContent = selectedTitle();
    var selected = items.filter(function (item) { return selectedLights.has(item.id); });
    var powered = selected.filter(function (item) { return item.on; });
    var available = serverOnline && connection('hue').online && selected.length > 0 && !selecting && !lightBusy;
    var allKnown = selected.length === selectedLights.size;
    var status = 'A obter estado';
    if (selectedLights.size === 0) status = 'Toca na planta para escolher';
    else if (!serverOnline || !connection('hue').online) status = items.length ? 'Último estado · sem ligação' : 'Sem ligação às luzes';
    else if (allKnown && powered.length === 0) status = selected.length === 1 ? 'Desligada' : 'Todas desligadas';
    else if (allKnown && powered.length === selected.length) status = selected.length === 1 ? 'Ligada' : 'Todas ligadas';
    else if (allKnown) status = powered.length + ' de ' + selected.length + ' ligadas';
    if (allKnown && selected.some(function (item) { return item.reachable === false; })) {
      status += ' · ligação parcial';
    }
    if (lightPreview) status = 'Pré-visualização';
    $('selectedLightStatus').textContent = status;
    $('lightPower').disabled = !available;
    $('lightPower').classList.toggle('is-on', powered.length > 0);
    $('lightPower').setAttribute('aria-label', (powered.length ? 'Apagar ' : 'Ligar ') + selectedTitle().toLowerCase());
    $('brightness').disabled = !available;
    $('temperature').disabled = !available;
    if (!lightPreview) {
      var reference = powered.length ? powered : selected;
      var values = reference.map(function (item) { return item.brightness; }).filter(function (value) { return number(value) !== null; });
      var temperatures = reference.map(function (item) { return item.temperature; }).filter(function (value) { return number(value) !== null; });
      var sameBrightness = values.length && values.every(function (value) { return Math.abs(value - values[0]) < 2; });
      var sameTemperature = temperatures.length && temperatures.every(function (value) { return Math.abs(value - temperatures[0]) < 100; });
      if (values.length) $('brightness').value = Math.round(values.reduce(function (sum, value) { return sum + value; }, 0) / values.length);
      if (temperatures.length) $('temperature').value = Math.round(temperatures.reduce(function (sum, value) { return sum + value; }, 0) / temperatures.length);
      $('brightnessValue').textContent = values.length ? sameBrightness ? Math.round(values[0]) + '%' : 'Misto' : '—';
      $('temperatureValue').textContent = temperatures.length ? sameTemperature ? Math.round(temperatures[0] / 50) * 50 + ' K' : 'Misto' : '—';
    }
    rangeFill($('brightness'));
    document.querySelectorAll('[data-light-group]').forEach(function (button) {
      var group = button.dataset.lightGroup;
      var active = group === 'all' ? selectedLights.size === 9 : group === 'led' ? selectedLights.size === 1 && selectedLights.has('sanca') : selectedLights.size === 8 && !selectedLights.has('sanca');
      button.classList.toggle('is-active', active && !selecting);
      button.disabled = lightBusy;
    });
    var syncOnline = serverOnline && connection('sync').online;
    var syncActive = !!(state && state.sync && state.sync.active);
    $('syncToggle').disabled = !syncOnline || syncBusy;
    $('syncToggle').setAttribute('aria-pressed', String(syncActive));
    $('syncSwitch').classList.toggle('is-on', syncActive);
    $('syncStatus').textContent = syncOnline ? syncActive ? 'As luzes acompanham a imagem' : 'Desativada' : 'Sem ligação à Sync Box';
  }

  function rangeFill(input) {
    var min = Number(input.min);
    var max = Number(input.max);
    input.style.setProperty('--range-fill', ((Number(input.value) - min) / (max - min) * 100) + '%');
  }

  function previewLight(property, value) {
    lightPreview = { on: true };
    lightPreview[property] = Number(value);
    $(property + 'Value').textContent = property === 'brightness' ? Math.round(value) + '%' : Math.round(value) + ' K';
    $('lightFeedback').textContent = 'A ajustar';
    $('lightFeedback').classList.remove('is-error');
    renderLights();
  }

  async function sendLightControl(change) {
    if (lightBusy || selecting || !selectedLights.size) return;
    lightBusy = true;
    $('lightFeedback').textContent = 'A confirmar nas luzes…';
    $('lightFeedback').classList.remove('is-error');
    renderLights();
    try {
      var result = await api('/api/lights/control', { method: 'POST', body: Object.assign({ ids: Array.from(selectedLights) }, change), timeout: 45000 });
      lightPreview = null;
      if (result && result.lights && state &&
          asTime(result.lights.updatedAt) >= asTime(state.lights && state.lights.updatedAt)) state.lights = result.lights;
      await refreshState();
      $('lightFeedback').textContent = 'Confirmado';
      if (result && Array.isArray(result.warnings) && result.warnings.length) showToast(result.warnings.join(' '), true);
    } catch (error) {
      lightPreview = null;
      $('lightFeedback').textContent = error.message;
      $('lightFeedback').classList.add('is-error');
      showToast(error.message, true);
    } finally {
      lightBusy = false;
      renderLights();
      markInteraction();
    }
  }

  async function toggleSync() {
    if (syncBusy || !state || !state.sync) return;
    syncBusy = true;
    $('syncToggle').classList.add('is-busy');
    renderLights();
    try {
      var result = await api('/api/sync', { method: 'POST', body: { active: !state.sync.active }, timeout: 45000 });
      var confirmed = result && result.sync;
      if (confirmed) state.sync = confirmed;
      await refreshState();
      showToast(confirmed ? confirmed.active ? 'Sincronização TV ativada' : 'Sincronização TV desativada' : 'Pedido de sincronização recebido');
    } catch (error) { showToast(error.message, true); }
    finally { syncBusy = false; $('syncToggle').classList.remove('is-busy'); renderLights(); markInteraction(); }
  }

  function isPaused(robot) {
    return robot && (robot.phase === 'paused' || robot.state === 'paused' || robot.stateCode === 10);
  }

  function isCleaning(robot) {
    return robot && ['vacuuming', 'mopping', 'vacuum_mop', 'cleaning', 'returning', 'mapping'].indexOf(robot.phase) >= 0;
  }
  function pendingRockyJob(robot) {
    return robot && robot.currentJob && ['accepted', 'preparing', 'starting', 'running', 'waiting', 'paused'].includes(robot.currentJob.status);
  }
  function rockyHasCleaningTask(robot) {
    if (!robot || robot.phase === 'drying_mops' || robot.state === 'stopping_drying') return false;
    return pendingRockyJob(robot) || robot.inCleaning > 0 ||
      ['vacuuming', 'mopping', 'vacuum_mop', 'cleaning'].includes(robot.phase);
  }
  function rockyMoving(robot) {
    return robot && (isCleaning(robot) || robot.inCleaning > 0 || robot.inReturning > 0 ||
      ['washing_mops', 'attaching_mops', 'detaching_mops', 'emptying_dust', 'patrol'].includes(robot.phase) ||
      ['starting', 'going_to_target', 'remote_control', 'manual', 'special_activity'].includes(robot.state));
  }
  function rockyActive(robot) {
    return robot && robot.phase !== 'drying_mops' && robot.state !== 'stopping_drying' && (pendingRockyJob(robot) || isPaused(robot) || rockyMoving(robot));
  }
  function rockyPauseAction(robot) {
    if (!rockyActive(robot)) return null;
    var job = robot.currentJob;
    return isPaused(robot) || (pendingRockyJob(robot) && job.status === 'paused' && job.startCommandSent === false && !job.trackingOnly) ? 'resume' : 'pause';
  }
  function isDirtyWaterAlert(alert) {
    return (alert.source === 'dock' || alert.source === 'robot') && alert.code === 39;
  }

  function renderRobot() {
    var robot = state && state.robot ? state.robot : {};
    var online = robotOnline();
    var label = robot.label || 'A obter estado';
    var job = robot.currentJob;
    var pauseAction = rockyPauseAction(robot);
    var hasMotion = rockyActive(robot);
    var atBase = rockyAtBase(robot);
    $('robotState').textContent = online ? label : robot.label ? 'Último estado · ' + label.toLowerCase() : 'Sem ligação ao Rocky';
    var detail = '';
    if (!online) detail = 'A tentar restabelecer a ligação';
    else if (hasMotion) detail = robot.location && robot.location.kind !== 'unknown' ? robot.location.label : 'Localização por confirmar';
    else if (robot.phase === 'idle' && !robotAlerts.length) detail = 'Pronto para a próxima limpeza';
    if (job && job.message && ['accepted', 'preparing', 'running', 'waiting', 'paused'].indexOf(job.status) >= 0) detail = job.message;
    if (job && job.resumeAt && isPaused(robot)) {
      detail = 'Retoma prevista às ' + new Date(job.resumeAt).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
    }
    $('robotStateDetail').textContent = detail;
    $('robotStateDetail').hidden = !detail;
    $('robotConnection').textContent = online ? 'Ligado' : 'Sem ligação';
    $('robotConnection').hidden = online;
    $('robotConnection').classList.toggle('is-offline', !online);
    $('robotVisual').classList.toggle('is-active', online && screen === 'robot' && (isCleaning(robot) || ['washing_mops', 'emptying_dust'].indexOf(robot.phase) >= 0));
    $('robotVisual').classList.toggle('has-alert', robotAlerts.length > 0);
    $('openCleaning').disabled = !online || robotBusy;
    $('openZoneCleaning').disabled = !online || robotBusy;
    updateRobotCommand(robot, online);
    var locking = robotBusy || (robotCommand && robotCommand.step === 'sent');
    $('robotPause').disabled = !online || locking || !pauseAction;
    $('robotHome').disabled = !online || locking || (atBase && !pendingRockyJob(robot));
    var inProgress = online && hasMotion;
    $('robotDestinations').hidden = inProgress;
    $('robotView').classList.toggle('has-current-cleaning', inProgress);
    $('robotPause').hidden = !online || (!pauseAction && !locking);
    $('robotHome').hidden = !online || (atBase && !pendingRockyJob(robot) && !locking);
    $('robotPause').querySelector('span').textContent = pauseAction === 'resume' ? 'Retomar' : 'Pausar';
    $('robotPause').querySelector('use').setAttribute('href', pauseAction === 'resume' ? '#i-play' : '#i-pause');
    var alerts = $('robotAlerts');
    var signature = JSON.stringify(robotAlerts) + online;
    if (alerts.dataset.signature !== signature) {
      alerts.dataset.signature = signature;
      renderRobotAlerts(alerts, online);
    }
    renderFreshness();
  }

  function renderRobotAlerts(alerts, online) {
    clear(alerts);
    robotAlerts.forEach(function (alert) {
      var card = document.createElement('div');
      card.className = 'device-alert' + (alert.severity === 'error' ? ' is-error' : '');
      card.appendChild(icon(alert.id === 'clean-water-empty' ? 'drop' : 'alert'));
      var copy = document.createElement('div');
      var title = document.createElement('strong');
      title.textContent = alert.title || 'Aviso do Rocky';
      copy.appendChild(title);
      var description = document.createElement('p');
      description.textContent = alert.detail || (alert.id === 'clean-water-empty' ? 'Enche o depósito da base e volta a colocá-lo.' : 'Consulta o estado do aspirador.');
      if (!online) description.textContent += ' Última informação confirmada. A atualizar a ligação.';
      copy.appendChild(description);
      card.appendChild(copy);
      alerts.appendChild(card);
    });
  }

  function renderFreshness() {
    var stamp = state && state.robot ? asTime(state.robot.updatedAt) : 0;
    $('robotConnection').title = stamp ? 'Última leitura às ' + new Date(stamp).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' }) : '';
  }

  function renderAmbient() {
    var clean = robotAlerts.some(function (alert) { return alert.id === 'clean-water-empty'; });
    var dirty = robotAlerts.some(isDirtyWaterAlert);
    var warning = clean || dirty;
    $('ambientAlert').hidden = !warning;
    $('ambient').classList.toggle('has-alert', !!warning);
    if (warning) {
      $('ambientAlertTitle').textContent = clean && dirty ? 'Trocar a água do Rocky' : clean ? 'Encher o depósito de água limpa' : 'Esvaziar o depósito de água suja';
      $('ambientAlertStatus').textContent = robotOnline() ? 'Rocky · água da base' : 'Rocky · último aviso de água';
    }
    updateFrame();
    var weatherElement = $('ambientWeather');
    var weather = state && state.weather ? state.weather : {};
    var rainToday = null;
    if (weather.rainForecastDate && weather.rainForecastTimeZone && number(weather.rainProbability) !== null) {
      try {
        var todayParts = new Intl.DateTimeFormat('en-CA', { timeZone: weather.rainForecastTimeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
        var today = Object.fromEntries(todayParts.map(function (part) { return [part.type, part.value]; }));
        if ([today.year, today.month, today.day].join('-') === weather.rainForecastDate) rainToday = weather.rainProbability;
      } catch (_) { /* Invalid or older cached forecasts are omitted. */ }
    }
    var signature = JSON.stringify([weather.outdoorTemperature, weather.indoorTemperature, rainToday]);
    if (weatherElement.dataset.signature === signature) return;
    weatherElement.dataset.signature = signature;
    clear(weatherElement);
    [
      { label: 'Fora', value: weather.outdoorTemperature, suffix: '°' },
      { label: 'Dentro', value: weather.indoorTemperature, suffix: '°' },
      { label: 'Chuva hoje', value: rainToday, suffix: '%', description: 'Maior probabilidade de precipitação prevista para o resto de hoje' }
    ].forEach(function (reading) {
      if (number(reading.value) === null) return;
      var span = document.createElement('span');
      if (reading.description) span.title = reading.description;
      var label = document.createElement('small');
      label.textContent = reading.label;
      span.appendChild(label);
      span.appendChild(document.createTextNode(Math.round(reading.value) + reading.suffix));
      weatherElement.appendChild(span);
    });
  }

  function updateFrame() {
    if (!window.EddyFrame) return;
    var awake = stateAttempted && !document.hidden && document.body.dataset.sleep !== 'true';
    window.EddyFrame.update({
      awake: awake,
      canPlay: screen === 'clock' && serverOnline && !emergencyActive && document.body.dataset.assistant !== 'true'
    });
  }

  function renderConnection() {
    var hue = serverOnline && connection('hue').online;
    var robot = robotOnline();
    var connected = hue && robot;
    var element = $('connectionStatus');
    element.classList.toggle('is-online', connected);
    element.classList.toggle('is-offline', !connected);
    element.querySelector('span:last-child').textContent = connected ? 'Ligado' : hue || robot ? 'Ligação parcial' : state ? 'Sem ligação' : 'A ligar';
    element.title = !serverOnline ? 'A restabelecer ligação ao painel' : [!hue ? 'Luzes sem ligação' : '', !robot ? 'Rocky sem ligação' : ''].filter(Boolean).join(' · ');
  }

  function render() {
    renderConnection();
    renderLights();
    renderRobot();
    renderAmbient();
    if (window.EddyJobFeedback && serverOnline) window.EddyJobFeedback.observe(state);
    if (sheetOpen) { renderRooms(); updateCleaning(); }
  }

  function saveDraft() {
    try { localStorage.setItem('eddy.cleaning.v2', JSON.stringify(draft)); } catch (error) { /* No command is stored or replayed. */ }
  }

  function openCleaning(tab) {
    setView('robot');
    clearTimeout(sheetCloseTimer);
    sheetOpen = true;
    $('sheetBackdrop').hidden = false;
    $('cleaningSheet').hidden = false;
    $('cleaningSettings').open = false;
    $('roomModePicker').open = false;
    $('cleaningError').hidden = true;
    $('suction').value = draft.suction;
    $('water').value = draft.water;
    setCleaningTab(tab || 'rooms');
    renderRooms();
    updateCleaning();
    requestAnimationFrame(function () {
      $('sheetBackdrop').classList.add('is-open');
      $('cleaningSheet').classList.add('is-open');
      $('closeCleaning').focus();
    });
  }

  function closeCleaning() {
    if (!sheetOpen) return;
    sheetOpen = false;
    saveDraft();
    $('sheetBackdrop').classList.remove('is-open');
    $('cleaningSheet').classList.remove('is-open');
    $('roomModePicker').open = false;
    sheetCloseTimer = setTimeout(function () {
      if (!sheetOpen) { $('sheetBackdrop').hidden = true; $('cleaningSheet').hidden = true; }
    }, 260);
    var opener = draft.tab === 'zone' ? $('openZoneCleaning') : $('openCleaning');
    if (!opener.disabled && !opener.closest('[hidden]')) opener.focus();
    markInteraction();
  }

  function setCleaningTab(tab) {
    draft.tab = tab;
    $('roomModePicker').open = false;
    $('selectAllRooms').hidden = tab !== 'rooms';
    $('roomsPanel').hidden = tab !== 'rooms';
    $('zonePanel').hidden = tab !== 'zone';
    $('roomsTab').classList.toggle('is-active', tab === 'rooms');
    $('zoneTab').classList.toggle('is-active', tab === 'zone');
    $('roomsTab').setAttribute('aria-selected', String(tab === 'rooms'));
    $('zoneTab').setAttribute('aria-selected', String(tab === 'zone'));
    if (tab === 'zone') {
      loadMap(true);
      requestAnimationFrame(drawMap);
    }
    renderRooms();
    updateCleaning();
  }

  function roomModeKeys() {
    return draft.roomMode === 'vacuum_mop' ? ['vacuumRooms', 'mopRooms'] : [draft.roomMode === 'mop' ? 'mopRooms' : 'vacuumRooms'];
  }

  function roomHasMode(id) {
    return roomModeKeys().every(function (key) { return draft[key].indexOf(id) >= 0; });
  }

  function toggleRoom(id) {
    var remove = roomHasMode(id);
    roomModeKeys().forEach(function (key) {
      var index = draft[key].indexOf(id);
      if (remove && index >= 0) draft[key].splice(index, 1);
      else if (!remove && index < 0) draft[key].push(id);
    });
    saveDraft();
    renderRooms();
    updateCleaning();
  }

  function selectAllRooms() {
    var rooms = state && Array.isArray(state.rooms) ? state.rooms : [];
    var allSelected = rooms.length && rooms.every(function (room) { return roomHasMode(room.id); });
    roomModeKeys().forEach(function (key) { draft[key] = allSelected ? [] : rooms.map(function (room) { return room.id; }); });
    saveDraft();
    renderRooms();
    updateCleaning();
  }

  function renderRooms() {
    var list = $('roomList');
    var rooms = state && Array.isArray(state.rooms) ? state.rooms : [];
    var validIds = rooms.map(function (room) { return room.id; });
    if (rooms.length) {
      draft.vacuumRooms = draft.vacuumRooms.filter(function (id) { return validIds.indexOf(id) >= 0; });
      draft.mopRooms = draft.mopRooms.filter(function (id) { return validIds.indexOf(id) >= 0; });
    }
    var signature = JSON.stringify(rooms) + JSON.stringify(draft.vacuumRooms) + JSON.stringify(draft.mopRooms) + draft.roomMode + robotOnline();
    if (list.dataset.signature === signature) return;
    list.dataset.signature = signature;
    clear(list);
    if (!rooms.length) {
      var empty = document.createElement('p');
      empty.className = 'empty-state';
      empty.textContent = robotOnline() ? 'A obter as divisões do mapa…' : 'Liga o Rocky para obter as divisões.';
      list.appendChild(empty);
      return;
    }
    rooms.forEach(function (room) {
      var row = document.createElement('button');
      var vacuum = draft.vacuumRooms.indexOf(room.id) >= 0;
      var mop = draft.mopRooms.indexOf(room.id) >= 0;
      var selected = roomHasMode(room.id);
      var partial = draft.roomMode === 'vacuum_mop' && vacuum !== mop;
      var name = room.name || 'Divisão ' + room.id;
      row.type = 'button';
      row.className = 'rocky-room-tile' + (selected ? ' is-selected' : '') + (partial ? ' is-partial' : '');
      row.dataset.roomId = room.id;
      row.setAttribute('aria-pressed', partial ? 'mixed' : String(selected));
      row.setAttribute('aria-label', name + (vacuum || mop ? ', ' + (vacuum && mop ? 'aspirar e depois lavar' : vacuum ? 'aspirar' : 'lavar') : ', sem limpeza selecionada'));
      var tick = document.createElement('span');
      tick.className = 'rocky-room-check';
      tick.appendChild(icon(selected ? 'check' : partial ? 'vacuum' : 'map'));
      row.appendChild(tick);
      var copy = document.createElement('span');
      copy.className = 'rocky-room-copy';
      var label = document.createElement('span');
      label.className = 'room-name';
      label.textContent = name;
      copy.appendChild(label);
      var modes = document.createElement('span');
      modes.className = 'rocky-room-modes';
      modes.textContent = vacuum && mop ? 'Aspirar → lavar' : vacuum ? 'Aspirar' : mop ? 'Lavar' : 'Por selecionar';
      copy.appendChild(modes);
      row.appendChild(copy);
      row.addEventListener('click', function () {
        toggleRoom(room.id);
        var replacement = list.querySelector('[data-room-id="' + room.id + '"]');
        if (replacement) replacement.focus({ preventScroll: true });
      });
      list.appendChild(row);
    });
  }

  function updateCleaning() {
    var zone = draft.tab === 'zone';
    var vacuum = zone ? draft.zoneMode !== 'mop' : draft.vacuumRooms.length > 0;
    var mop = zone ? draft.zoneMode !== 'vacuum' : draft.mopRooms.length > 0;
    var mode = zone ? draft.zoneMode : draft.roomMode;
    $('roomModeName').textContent = mode === 'vacuum_mop' ? 'Aspirar → lavar' : mode === 'mop' ? 'Lavar' : 'Aspirar';
    $('roomModeIcon').setAttribute('href', mode === 'mop' ? '#i-drop' : '#i-vacuum');
    document.querySelectorAll('[data-clean-mode]').forEach(function (button) {
      var active = button.dataset.cleanMode === mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    var rooms = state && Array.isArray(state.rooms) ? state.rooms : [];
    var allSelected = rooms.length && rooms.every(function (room) { return roomHasMode(room.id); });
    $('selectAllRooms').textContent = allSelected ? 'Desmarcar todas' : 'Todas';
    $('selectAllRooms').disabled = !rooms.length;
    $('selectAllRooms').setAttribute('aria-label', (allSelected ? 'Desmarcar' : 'Marcar') + ' todas para ' + $('roomModeName').textContent.toLowerCase());
    $('cleaningSettings').hidden = !vacuum && !mop;
    $('suctionSetting').hidden = !vacuum;
    $('waterSetting').hidden = !mop;
    $('suctionValue').textContent = SUCTION_LABELS[draft.suction] || 'Normal';
    $('waterValue').textContent = draft.water + ' / 30';
    $('cleaningSettingSummary').textContent = [vacuum ? SUCTION_LABELS[draft.suction] : '', mop ? 'Água ' + draft.water : ''].filter(Boolean).join(' · ');
    rangeFill($('suction'));
    rangeFill($('water'));
    var valid = robotOnline() && !robotBusy;
    var summary;
    if (zone) {
      valid = valid && !!(map.rectangle && map.transform && map.image && !map.error && !map.loading);
      summary = map.error || (map.loading ? 'A atualizar o mapa…' : map.transform ? 'Apenas a área selecionada será limpa.' : 'A obter a posição correta da área.');
    } else {
      valid = valid && (vacuum || mop);
      var parts = [];
      if (vacuum) parts.push(draft.vacuumRooms.length + ' para aspirar');
      if (mop) parts.push(draft.mopRooms.length + ' para lavar');
      summary = parts.length ? parts.join(' · ') : 'Escolhe pelo menos uma divisão.';
    }
    if (vacuum && mop && (!zone || !map.error && map.transform && !map.loading)) summary = '1. Aspirar sem mopas · 2. Lavar no final';
    if (!robotOnline()) summary = 'Aguardamos uma ligação atualizada ao Rocky.';
    $('cleaningSummary').textContent = summary;
    $('startCleaning').disabled = !valid;
  }

  async function startCleaning() {
    if (robotBusy || $('startCleaning').disabled) return;
    var body = { requestId: requestId(), vacuumRooms: draft.vacuumRooms.slice(), mopRooms: draft.mopRooms.slice(), suction: draft.suction, water: draft.water };
    if (draft.tab === 'zone') {
      var zone = calibratedZone();
      if (!zone) { $('cleaningError').textContent = 'O mapa ainda não permite confirmar esta área.'; $('cleaningError').hidden = false; return; }
      body.vacuumRooms = [];
      body.mopRooms = [];
      body.zones = [zone];
      body.zoneMode = draft.zoneMode;
    }
    robotBusy = true;
    $('startCleaning').classList.add('is-busy');
    $('cleaningError').hidden = true;
    updateCleaning();
    try {
      await api('/api/robot/clean', { method: 'POST', body: body, timeout: 45000 });
      closeCleaning();
      showToast('Pedido enviado ao Rocky.');
      await refreshState();
    } catch (error) {
      $('cleaningError').textContent = error.message;
      $('cleaningError').hidden = false;
    } finally {
      robotBusy = false;
      $('startCleaning').classList.remove('is-busy');
      renderRobot();
      updateCleaning();
      markInteraction();
    }
  }

  var robotCommandLabels = {
    pause: ['A pedir pausa…', 'Pausa confirmada.', 'A tarefa do Rocky ficou em pausa.'],
    resume: ['A pedir retoma…', 'Retoma confirmada.', 'A tarefa do Rocky foi retomada.'],
    home: ['A pedir regresso à base…', 'Regresso à base confirmado.', 'Mandei o Rocky voltar à base.']
  };

  function rockyAtBase(robot) {
    return robot && (['charging', 'charged', 'charging_complete', 'docked', 'charging_error', 'stopping_drying'].includes(robot.state) ||
      ['washing_mops', 'drying_mops', 'attaching_mops', 'detaching_mops', 'emptying_dust'].includes(robot.phase));
  }

  function handleRockySwitch() {
    if (!window.AndroidSync || !window.EddyAssistant) return;
    var now = performance.now();
    if (rockySwitchAt !== null && now - rockySwitchAt <= rockySwitchWindow) {
      rockySwitchAt = null;
      if (!robotOnline() || rockyAtBase(state && state.robot)) return;
      if (window.EddyAssistant.isOpen()) window.EddyAssistant.close();
      robotControl('home', true);
      setView('robot', false);
      return;
    }
    rockySwitchAt = null;
    if (robotBusy || (robotCommand && robotCommand.step === 'sent')) return;
    var robot = state && state.robot;
    var action = rockyAtBase(robot) && !pendingRockyJob(robot) ? null : rockyPauseAction(robot);
    if (!robotOnline()) return;
    if (action) {
      if (window.EddyAssistant.isOpen()) window.EddyAssistant.close();
      if (sheetOpen) closeCleaning();
      robotControl(action);
      setView('robot', false);
      if (!rockyAtBase(robot)) rockySwitchAt = now;
    } else window.EddyAssistant.wallClean();
  }

  function announceRobotCommand(text) {
    if (announceOverTv(text, 'Rocky')) return;
    if (window.EddyAssistant && !document.hidden && document.body.dataset.sleep !== 'true' && !emergencyActive) window.EddyAssistant.announceRocky(text);
  }

  function announceOverTv(text, label) {
    if (!eddyEnabled || emergencyActive || !nativeCall('tvViewerActive')) return false;
    nativeCall('showTvAnnouncement', text, label);
    return true;
  }

  function updateRobotCommand(robot, online) {
    var feedback = $('robotActionFeedback');
    if (robotCommand && robotCommand.step === 'sent') {
      var job = robot.currentJob;
      var pendingConfirmed = pendingRockyJob(robot) && job.startCommandSent === false && !job.trackingOnly &&
        asTime(job.updatedAt) > robotCommand.jobStamp &&
        (robotCommand.action === 'pause' ? job.status === 'paused' : robotCommand.action === 'resume' && job.status !== 'paused');
      var physicalConfirmed = online && asTime(robot.updatedAt) > robotCommand.stamp &&
        (robotCommand.action === 'pause' ? isPaused(robot) :
          robotCommand.action === 'resume' ? !isPaused(robot) && rockyMoving(robot) :
            robot.phase === 'returning' || robot.inReturning > 0 || ['charging', 'charged', 'docked', 'charging_complete'].includes(robot.state));
      if (pendingConfirmed || physicalConfirmed) {
        robotCommand.step = 'confirmed';
        robotCommand.text = robotCommandLabels[robotCommand.action][1];
        robotCommand.until = Date.now() + 5000;
        announceRobotCommand(robotCommandLabels[robotCommand.action][2]);
      } else if (Date.now() >= robotCommand.until) {
        robotCommand.step = 'unconfirmed';
        robotCommand.text = 'O Rocky ainda não confirmou o pedido.';
        robotCommand.until = Date.now() + 5000;
        announceRobotCommand(robotCommand.text);
      }
    }
    if (robotCommand && ['confirmed', 'unconfirmed', 'error'].includes(robotCommand.step) && Date.now() >= robotCommand.until) robotCommand = null;
    feedback.hidden = !robotCommand;
    feedback.dataset.status = robotCommand ? robotCommand.step : '';
    var message = robotCommand ? robotCommand.text : '';
    if (feedback.textContent !== message) feedback.textContent = message;
  }

  async function robotControl(action, switchDoublePress) {
    var supersedesPause = switchDoublePress && action === 'home' && robotCommand &&
      robotCommand.action !== 'home' && ['sending', 'sent'].includes(robotCommand.step);
    if (!robotCommandLabels[action] || !robotOnline() ||
        (!supersedesPause && (robotBusy || (robotCommand && robotCommand.step === 'sent')))) return;
    rockySwitchAt = null;
    if (supersedesPause) $('robotPause').classList.remove('is-busy');
    var current = state.robot;
    var command = robotCommand = { action: action, step: 'sending', text: robotCommandLabels[action][0],
      stamp: asTime(current.updatedAt), jobStamp: asTime(current.currentJob && current.currentJob.updatedAt) };
    robotBusy = true;
    var button = $(action === 'home' ? 'robotHome' : 'robotPause');
    button.classList.add('is-busy');
    renderRobot();
    try {
      await api('/api/robot/control', { method: 'POST', body: { requestId: requestId(), action: action }, timeout: 45000 });
      if (robotCommand !== command) return;
      command.step = 'sent';
      command.text = 'Pedido enviado. A aguardar o Rocky…';
      command.until = Date.now() + 18000;
    } catch (error) {
      if (robotCommand !== command) return;
      command.step = 'error';
      command.text = error.message;
      command.until = Date.now() + 6500;
      announceRobotCommand(command.text);
    } finally {
      if (robotCommand === command) {
        robotBusy = false;
        button.classList.remove('is-busy');
        renderRobot();
        markInteraction();
      }
    }
    if (robotCommand === command && command.step !== 'error') await refreshState();
    if (screen === 'robot' && !robotBusy) loadMap(false);
  }

  function calibrationTransform(calibration) {
    var points = Array.isArray(calibration) ? calibration : calibration && Array.isArray(calibration.points) ? calibration.points : [];
    if (points.length < 3) return null;
    var pairs = points.map(function (point) {
      var pixel = point.map || point.pixel || point.image;
      var vacuum = point.vacuum || point.robot;
      if (!pixel || !vacuum || [pixel.x, pixel.y, vacuum.x, vacuum.y].some(function (n) { return number(n) === null; })) return null;
      return { x: pixel.x, y: pixel.y, u: vacuum.x, v: vacuum.y };
    }).filter(Boolean);
    if (pairs.length < 3) return null;
    var p = pairs.slice(0, 3);
    var determinant = p[0].x * (p[1].y - p[2].y) + p[1].x * (p[2].y - p[0].y) + p[2].x * (p[0].y - p[1].y);
    if (Math.abs(determinant) < .0001) return null;
    function coefficients(key) {
      return {
        a: (p[0][key] * (p[1].y - p[2].y) + p[1][key] * (p[2].y - p[0].y) + p[2][key] * (p[0].y - p[1].y)) / determinant,
        b: (p[0][key] * (p[2].x - p[1].x) + p[1][key] * (p[0].x - p[2].x) + p[2][key] * (p[1].x - p[0].x)) / determinant,
        c: (p[0][key] * (p[1].x * p[2].y - p[2].x * p[1].y) + p[1][key] * (p[2].x * p[0].y - p[0].x * p[2].y) + p[2][key] * (p[0].x * p[1].y - p[1].x * p[0].y)) / determinant
      };
    }
    var transform = { x: coefficients('u'), y: coefficients('v') };
    var primary = Math.abs(transform.x.a * transform.y.b);
    var alternate = Math.abs(transform.x.b * transform.y.a);
    if (Math.max(primary, alternate) < .0001) return null;
    var xAngle = Math.min(Math.abs(transform.x.a), Math.abs(transform.x.b)) / Math.max(Math.abs(transform.x.a), Math.abs(transform.x.b));
    var yAngle = Math.min(Math.abs(transform.y.a), Math.abs(transform.y.b)) / Math.max(Math.abs(transform.y.a), Math.abs(transform.y.b));
    if (xAngle > .001 || yAngle > .001) return null;
    return transform;
  }

  function calibratedZone() {
    if (!map.transform || !map.rectangle) return null;
    var rect = map.rectangle;
    var points = [{ x: rect.x, y: rect.y }, { x: rect.x + rect.w, y: rect.y }, { x: rect.x + rect.w, y: rect.y + rect.h }, { x: rect.x, y: rect.y + rect.h }].map(function (point) {
      return { x: map.transform.x.a * point.x + map.transform.x.b * point.y + map.transform.x.c, y: map.transform.y.a * point.x + map.transform.y.b * point.y + map.transform.y.c };
    });
    return [Math.round(Math.min.apply(null, points.map(function (point) { return point.x; }))), Math.round(Math.min.apply(null, points.map(function (point) { return point.y; }))), Math.round(Math.max.apply(null, points.map(function (point) { return point.x; }))), Math.round(Math.max.apply(null, points.map(function (point) { return point.y; }))), 1];
  }

  async function loadMap(force) {
    if (map.loading || (!force && Date.now() - map.loadedAt < 60000)) return;
    if (map.gesture) return;
    map.loading = true;
    map.error = '';
    $('zoneMessage').textContent = 'A obter o mapa real…';
    $('zoneMessage').hidden = !!map.image;
    updateCleaning();
    try {
      var metadata = await api('/api/robot/map', { timeout: 45000 });
      if (!metadata || !metadata.imageUrl) throw new Error('O Rocky ainda não disponibilizou o mapa. Tenta novamente dentro de instantes.');
      var imageURL = new URL(metadata.imageUrl, API_BASE + '/');
      if (imageURL.origin !== new URL(API_BASE).origin) throw new Error('O mapa recebido tem uma origem inesperada.');
      var image = new Image();
      await new Promise(function (resolve, reject) {
        var timeout = setTimeout(function () { reject(new Error('O mapa demorou a chegar. Volta a abrir esta vista para tentar novamente.')); }, 15000);
        image.onload = function () { clearTimeout(timeout); resolve(); };
        image.onerror = function () { clearTimeout(timeout); reject(new Error('Não foi possível carregar a imagem do mapa.')); };
        image.src = imageURL.href;
      });
      var oldWidth = map.image ? map.image.naturalWidth : 0;
      var oldHeight = map.image ? map.image.naturalHeight : 0;
      var changedCalibration = map.metadata && JSON.stringify(map.metadata.calibration) !== JSON.stringify(metadata.calibration);
      map.metadata = metadata;
      map.image = image;
      var dimensionsMatch = metadata.width === image.naturalWidth && metadata.height === image.naturalHeight;
      map.transform = dimensionsMatch ? calibrationTransform(metadata.calibration) : null;
      map.loadedAt = Date.now();
      if (!map.rectangle || changedCalibration || oldWidth !== image.naturalWidth || oldHeight !== image.naturalHeight) {
        map.rectangle = { x: image.naturalWidth * .35, y: image.naturalHeight * .35, w: image.naturalWidth * .3, h: image.naturalHeight * .3 };
      }
      $('zoneCanvas').width = image.naturalWidth;
      $('zoneCanvas').height = image.naturalHeight;
      $('zoneCanvas').hidden = false;
      $('zoneMessage').hidden = true;
      if (!map.transform) map.error = 'A calibração do mapa está indisponível. A escolha por divisão continua disponível.';
      drawMap();
    } catch (error) {
      map.error = error.message;
      if (!map.image) { $('zoneMessage').textContent = map.error; $('zoneMessage').hidden = false; }
      else showToast(map.error, true);
    } finally {
      map.loading = false;
      updateCleaning();
    }
  }

  function drawMap() {
    if (!map.image || !sheetOpen || draft.tab !== 'zone') return;
    var canvas = $('zoneCanvas');
    var context = canvas.getContext('2d');
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(map.image, 0, 0);
    var rect = map.rectangle;
    if (!rect) return;
    var screenRect = canvas.getBoundingClientRect();
    var scale = screenRect.width > 0 ? canvas.width / screenRect.width : 3;
    context.fillStyle = 'rgba(137, 220, 175, .22)';
    context.strokeStyle = '#b9f2cf';
    context.lineWidth = 2 * scale;
    context.fillRect(rect.x, rect.y, rect.w, rect.h);
    context.strokeRect(rect.x, rect.y, rect.w, rect.h);
    [{ x: rect.x, y: rect.y }, { x: rect.x + rect.w, y: rect.y }, { x: rect.x, y: rect.y + rect.h }, { x: rect.x + rect.w, y: rect.y + rect.h }].forEach(function (point) {
      context.beginPath();
      context.arc(point.x, point.y, 6 * scale, 0, Math.PI * 2);
      context.fillStyle = '#d4f9e2';
      context.fill();
      context.strokeStyle = '#294c36';
      context.lineWidth = 1.5 * scale;
      context.stroke();
    });
  }

  function canvasPoint(event) {
    var canvas = $('zoneCanvas');
    var rect = canvas.getBoundingClientRect();
    return { x: (event.clientX - rect.left) * canvas.width / rect.width, y: (event.clientY - rect.top) * canvas.height / rect.height, scale: canvas.width / rect.width };
  }

  function startZoneGesture(event) {
    if (!map.rectangle || !map.image) return;
    event.preventDefault();
    var point = canvasPoint(event);
    var rect = map.rectangle;
    var threshold = 28 * point.scale;
    var action = null;
    [{ key: 'tl', x: rect.x, y: rect.y }, { key: 'tr', x: rect.x + rect.w, y: rect.y }, { key: 'bl', x: rect.x, y: rect.y + rect.h }, { key: 'br', x: rect.x + rect.w, y: rect.y + rect.h }].some(function (corner) {
      if (Math.abs(point.x - corner.x) <= threshold && Math.abs(point.y - corner.y) <= threshold) { action = corner.key; return true; }
      return false;
    });
    if (!action && point.x >= rect.x && point.x <= rect.x + rect.w && point.y >= rect.y && point.y <= rect.y + rect.h) action = 'move';
    if (!action) {
      rect.x = Math.max(0, Math.min(map.image.naturalWidth - rect.w, point.x - rect.w / 2));
      rect.y = Math.max(0, Math.min(map.image.naturalHeight - rect.h, point.y - rect.h / 2));
      action = 'move';
      drawMap();
    }
    map.gesture = { action: action, x: point.x, y: point.y, rectangle: Object.assign({}, rect) };
    $('zoneCanvas').setPointerCapture(event.pointerId);
  }

  function moveZoneGesture(event) {
    if (!map.gesture) return;
    event.preventDefault();
    var point = canvasPoint(event);
    var original = map.gesture.rectangle;
    var dx = point.x - map.gesture.x;
    var dy = point.y - map.gesture.y;
    var action = map.gesture.action;
    var width = map.image.naturalWidth;
    var height = map.image.naturalHeight;
    var minimum = Math.min(width, height) * .06;
    if (action === 'move') {
      map.rectangle.x = Math.max(0, Math.min(width - original.w, original.x + dx));
      map.rectangle.y = Math.max(0, Math.min(height - original.h, original.y + dy));
    } else {
      var left = original.x;
      var top = original.y;
      var right = original.x + original.w;
      var bottom = original.y + original.h;
      if (action.indexOf('l') >= 0) left = Math.max(0, Math.min(right - minimum, original.x + dx));
      if (action.indexOf('r') >= 0) right = Math.min(width, Math.max(left + minimum, original.x + original.w + dx));
      if (action.indexOf('t') >= 0) top = Math.max(0, Math.min(bottom - minimum, original.y + dy));
      if (action.indexOf('b') >= 0) bottom = Math.min(height, Math.max(top + minimum, original.y + original.h + dy));
      map.rectangle = { x: left, y: top, w: right - left, h: bottom - top };
    }
    drawMap();
  }

  function showEmergencyLight() {
    if (!emergencyActive || !$('emergencyLight').hidden) return;
    clearTimeout(emergencyTimer);
    emergencyTimer = null;
    window.EddyAssistant?.close(true);
    $('emergencyLight').hidden = false;
    document.documentElement.dataset.powerLight = 'true';
    nativeCall('setEmergencyBrightness', true);
    wake(false);
    showClock(false);
  }

  window.eddyPowerOutage = function (active) {
    if (active === emergencyActive) return;
    if (active) {
      window.EddyEndCall?.();
      emergencyActive = true;
      document.documentElement.dataset.powerBlackout = 'true';
      window.EddyAudio?.suspend('emergency');
      nativeCall('assistantSetSuspended', true);
      emergencyTimer = setTimeout(function () {
        if (!emergencyActive) return;
        wake(false);
        if (eddyEnabled) window.EddyAssistant?.open({ announcement: true, powerOutage: true });
        delete document.documentElement.dataset.powerBlackout;
        nativeCall('showPowerOutageStage');
        emergencyTimer = setTimeout(showEmergencyLight, 15000);
        if (typeof window.AndroidSync?.playPowerOutageWarning === 'function' && eddyEnabled) nativeCall('playPowerOutageWarning');
        else showEmergencyLight();
      }, 2000);
      return;
    }
    emergencyActive = false;
    clearTimeout(emergencyTimer);
    emergencyTimer = null;
    nativeCall('stopPowerOutageWarning');
    window.EddyAssistant?.close(true);
    $('emergencyLight').hidden = true;
    delete document.documentElement.dataset.powerLight;
    delete document.documentElement.dataset.powerBlackout;
    nativeCall('showPowerOutageStage');
    nativeCall('setEmergencyBrightness', false);
    nativeCall('assistantSetSuspended', false);
    updateFrame();
  };

  function bindEvents() {
    window.addEventListener('eddy:power-warning-ended', showEmergencyLight);
    var pairDialog = $('eddyPairDialog');
    $('closeEddyPair').addEventListener('click', function () { pairDialog.close(); });
    var connectedDialog = $('connectedPhonesDialog');
    async function refreshConnectedPhones() {
      if ($('functionsView').hidden && !connectedDialog.open) return;
      try {
        var result = await api('/api/assistant/connected-phones');
        var local = result.devices.filter(function (device) { return device.local; });
        var remote = result.devices.filter(function (device) { return !device.local; });
        $('connectedOnLan').textContent = local.length;
        $('connectedRemote').textContent = remote.length;
        if (!connectedDialog.open) return;
        var list = $('connectedPhoneNames');
        list.replaceChildren();
        [['Na mesma rede', local], ['Fora da rede', remote]].forEach(function (group) {
          var title = document.createElement('h3');
          title.textContent = group[0];
          list.append(title);
          var names = document.createElement('p');
          names.textContent = group[1].map(function (device) { return device.name; }).join(', ') || 'Nenhum';
          list.append(names);
        });
      } catch (_) {
        $('connectedOnLan').textContent = '–';
        $('connectedRemote').textContent = '–';
        if (connectedDialog.open) $('connectedPhoneNames').textContent = 'Ligação indisponível.';
      }
    }
    $('showConnectedPhones').onclick = function () {
      $('connectedPhoneNames').textContent = 'A atualizar…';
      connectedDialog.showModal();
      refreshConnectedPhones();
    };
    $('closeConnectedPhones').onclick = function () { connectedDialog.close(); };
    setInterval(refreshConnectedPhones, 5000);
    $('pairEddyPhone').addEventListener('click', async function () {
      var code = $('eddyPairCode');
      code.textContent = 'A gerar código…';
      pairDialog.showModal();
      try {
        var result = await api('/api/assistant/pair-create', { method: 'POST', body: {} });
        code.textContent = result.code;
      } catch (error) {
        code.textContent = error.message;
      }
    });
    window.addEventListener('eddy:call-visibility', function () { if (!emergencyActive) wake(false); });
    window.addEventListener('eddy:demo-clock-wake', function () {
      if (emergencyActive || document.hidden || !window.EddyClockWake || document.body.dataset.assistant === 'true') return;
      wake(false);
      showClock(false);
      var count = 0;
      var timer;
      function stopDemo() {
        clearTimeout(timer);
        document.removeEventListener('pointerdown', stopDemo, true);
      }
      function nextDemo() {
        if (count >= 45 || screen !== 'clock' || document.hidden || emergencyActive || document.body.dataset.assistant === 'true') { stopDemo(); return; }
        window.EddyClockWake.play({ phase: count % 3, group: Math.floor(count / 3) });
        count++;
        timer = setTimeout(nextDemo, 2450);
      }
      document.addEventListener('pointerdown', stopDemo, { capture: true });
      nextDemo();
    });
    var sleepDuration = $('sleepDuration');
    var sharedTabletSettings = {};
    function saveTabletSettings(changes) {
      return api('/api/frame/tablet-settings', { method: 'PUT', body: changes }).catch(function () {
        showToast('Não foi possível sincronizar a definição com o telemóvel.', true);
      });
    }
    function setDarkMode(enabled) {
      document.documentElement.dataset.darkMode = String(enabled);
      $('darkModeToggle').setAttribute('aria-checked', String(enabled));
      $('darkModeToggle').querySelector('.switch').classList.toggle('is-on', enabled);
      try { localStorage.setItem('eddy.darkMode', String(enabled)); } catch (_) {}
    }
    try { setDarkMode(localStorage.getItem('eddy.darkMode') !== 'false'); } catch (_) {}
    $('darkModeToggle').addEventListener('click', async function () {
      var previous = this.getAttribute('aria-checked') === 'true';
      this.disabled = true;
      setDarkMode(!previous);
      try { await api('/api/frame/tablet-settings', { method: 'PUT', body: { darkMode: !previous } }); }
      catch (_) { setDarkMode(previous); showToast('Não foi possível guardar o modo escuro.', true); }
      finally { this.disabled = false; }
    });
    $('showEddyFeatures').addEventListener('click', async function () {
      this.disabled = true;
      try {
        await api('/api/assistant/start-room-demo', { method: 'POST' });
      } catch (error) {
        showToast(error.message, true);
      } finally { this.disabled = false; }
    });
    if (sleepDuration) {
      sleepDuration.value = String(SLEEP_IDLE_MS / 60000);
      sleepDuration.addEventListener('change', function () {
        var minutes = Number(sleepDuration.value);
        if ([5, 10, 20, 30, 60, 120].indexOf(minutes) < 0) return;
        SLEEP_IDLE_MS = minutes * 60000;
        try { localStorage.setItem('eddy.presenceSleepMinutes', String(minutes)); } catch (_) { /* Session only. */ }
        scheduleSleep();
        saveTabletSettings({ sleepMinutes: minutes });
      });
    }
    if (window.EddyAudio) {
      var radioButtons = Array.from(document.querySelectorAll('[data-radio]'));
      $('watchLivingRoomTv').addEventListener('click', async function () {
        var button = this;
        if (button.disabled) return;
        if (!window.AndroidSync || typeof window.AndroidSync.openTvViewer !== 'function') {
          showToast('O SmartThings está disponível no tablet da sala.', true);
          return;
        }
        if (window.EddyAssistant && window.EddyAssistant.isOpen()) window.EddyAssistant.close();
        if (window.EddyAudio.getState().state === 'playing') window.EddyAudio.pause();
        button.disabled = true;
        button.textContent = 'A ligar…';
        try {
          await api('/api/assistant/watch-tv', { method: 'POST', timeout: 16000 });
        } catch (error) {
          // SmartThings can also wake the receiver from its official TV dialog.
        } finally {
          button.disabled = false;
          button.textContent = 'Ver TV';
        }
        nativeCall('openTvViewer');
      });
      window.addEventListener('eddy:tv-unavailable', function () { showToast('Não consegui abrir o SmartThings.', true); });
      var radioStatus = $('radioPlaybackStatus');
      var radioPanel = $('radioNowPlaying');
      var radioStation = $('radioNowStation');
      var radioVolume = $('radioVolume');
      var radioVolumeValue = $('radioVolumeValue');
      $('stopRadio').addEventListener('click', function () { window.EddyAudio.stop('requested'); markInteraction(); });
      radioVolume.addEventListener('input', function () {
        var value = Number(radioVolume.value);
        if (window.EddyAudio.getState().pioneerVolume !== null) window.EddyAudio.setPioneerVolume(value);
        else window.EddyAudio.setVolume(value / 100);
        markInteraction();
      });
      window.EddyAudio.mount({ onState: function (audio) {
        radioButtons.forEach(function (button) {
          button.setAttribute('aria-pressed', String(audio.kind === 'radio' && audio.id === button.dataset.radio &&
            ['playing', 'loading', 'buffering'].includes(audio.state)));
        });
        radioStatus.hidden = audio.kind !== 'radio';
        radioStatus.textContent = audio.error || (audio.playing ? 'A ouvir ' + audio.title : audio.state === 'paused' ?
          'Em pausa · ' + audio.title : audio.title ? 'A ligar a ' + audio.title + '…' : '');
        radioPanel.hidden = audio.kind !== 'radio' || audio.state === 'idle';
        if (radioStation.textContent !== radioStatus.textContent) radioStation.textContent = radioStatus.textContent;
        var showVolume = !(window.AndroidSync && typeof window.AndroidSync.playPioneerRadio === 'function') || audio.pioneerVolume !== null;
        radioVolume.hidden = !showVolume;
        radioVolume.disabled = !showVolume;
        radioVolumeValue.closest('label').hidden = !showVolume;
        var percent = Math.round(audio.volume * 100);
        var db = audio.pioneerVolume;
        radioVolume.min = db === null ? 0 : -80;
        radioVolume.max = db === null ? 100 : 0;
        radioVolume.step = db === null ? 1 : 0.5;
        radioVolume.value = db === null ? percent : db;
        radioVolumeValue.textContent = db === null ? percent + '%' : db.toFixed(1).replace('.', ',') + ' dB';
      } });
      radioButtons.forEach(function (button) {
        button.addEventListener('click', function () {
          if (emergencyActive) return;
          var audio = window.EddyAudio.getState();
          if (button.getAttribute('aria-pressed') === 'true') window.EddyAudio.stop('requested');
          else (audio.id === button.dataset.radio && audio.state === 'paused' ?
            window.EddyAudio.resume() : window.EddyAudio.playRadio(button.dataset.radio))
            .catch(function (error) { if (error.name !== 'AbortError') showToast(error.message, true); });
        });
      });
    }
    var assistantMuted = false;
    if (window.AndroidSync && typeof window.AndroidSync.occupancyStatus === 'function') {
      $('occupancySettings').hidden = false;
      var debugDialog = $('occupancyDialog');
      var debugFields = ['occupancyLeft', 'occupancyRight', 'occupancyThreshold'];
      var calibration = [10, 40, 9];
      try { calibration = JSON.parse(localStorage.getItem('eddy.occupancyCalibration.v3')) || calibration; } catch (_) {}
      debugFields.forEach(function (id, i) {
        var slider = $(id);
        var value = document.createElement('output');
        value.htmlFor = id;
        slider.before(value);
        function showValue() { value.textContent = slider.value + (i < 2 ? '%' : ''); }
        slider.value = calibration[i];
        slider.addEventListener('input', showValue);
        showValue();
      });
      window.addEventListener('eddy:panel-ready', function () {
        window.AndroidSync.configureOccupancy(calibration[0], calibration[1], calibration[2]);
      }, { once: true });
      window.AndroidSync.configureOccupancy(calibration[0], calibration[1], calibration[2]);
      var lastCameraTouch = 0;
      function cameraTouch() {
        if (Date.now() - lastCameraTouch < 250) return;
        lastCameraTouch = Date.now();
        window.AndroidSync.occupancyTouch();
      }
      ['pointerdown', 'pointermove', 'touchstart'].forEach(function (event) {
        document.addEventListener(event, cameraTouch, { capture: true, passive: true });
      });
      var debugTimer;
      $('occupancyDebug').onclick = function () {
        clearTimeout(inactivityTimer);
        if (debugDialog.open) return;
        debugDialog.showModal();
        window.AndroidSync.occupancyDebug(true);
        debugTimer = setInterval(function () {
          var data = JSON.parse(window.AndroidSync.occupancyDiagnostics());
          if (!data.zones) return;
          var jpeg = window.AndroidSync.occupancyPreview();
          if (jpeg) $('occupancyPreview').src = 'data:image/jpeg;base64,' + jpeg;
          $('occupancyDiagnostics').textContent = data.result + '\n' + data.zones.map(function (zone, index) {
            var line = $(index === 0 ? 'occupancyLeftLine' : 'occupancyRightLine');
            line.style.left = (index === 0 ? data.left : data.right) + '%';
            line.classList.toggle('occupied', zone.active);
            $(index === 0 ? 'occupancyColorLeft' : 'occupancyColorRight').style.backgroundColor = '#' + zone.color;
            return (index === 0 ? 'Esq.' : 'Dir.') + ' ' + zone.diff.toFixed(1) + '/' + data.threshold +
              ' · ON ' + (zone.on < 0 ? '—' : zone.on) + ' · OFF ' + (zone.off < 0 ? '—' : zone.off);
          }).join('\n');
        }, 250);
      };
      function closeOccupancyDebug() {
        if (debugDialog.open) debugDialog.close();
        clearInterval(debugTimer);
        window.AndroidSync.occupancyDebug(false);
        $('occupancyPreview').removeAttribute('src');
        markInteraction();
      }
      debugDialog.addEventListener('cancel', function (event) { event.preventDefault(); closeOccupancyDebug(); });
      $('occupancyBackground').onclick = function () { window.AndroidSync.occupancyCaptureBackground(); };
      $('occupancyClose').onclick = closeOccupancyDebug;
      $('occupancyDebugOff').onclick = function () {
        closeOccupancyDebug();
        window.AndroidSync.setOccupancy(false);
      };
      $('occupancyApply').onclick = function () {
        var values = debugFields.map(function (id) { return Number($(id).value); });
        if (values[1] - values[0] < 10) {
          showToast('Separa as linhas por pelo menos 10%.', true);
          return;
        }
        calibration = values;
        window.AndroidSync.configureOccupancy(values[0], values[1], values[2]);
        try { localStorage.setItem('eddy.occupancyCalibration.v3', JSON.stringify(values)); } catch (_) {}
        showToast('Calibração aplicada.');
      };
      function updateOccupancy(event) {
        var data = JSON.parse(window.AndroidSync.occupancyStatus());
        var active = data.status === 'active';
        var enabled = data.enabled === true;
        $('occupancyToggle').setAttribute('aria-checked', String(enabled));
        $('occupancyToggle').querySelector('.switch').classList.toggle('is-on', enabled);
        $('occupancyControls').hidden = !enabled;
        $('occupancyDebug').hidden = !enabled;
        if (!enabled && debugDialog.open) closeOccupancyDebug();
        applyOccupancy(active && Number.isInteger(data.count) ? data.count : null, event && event.detail && event.detail.reset === true, event && event.detail && event.detail.direction);
        $('occupancyReset').disabled = !active;
        if (event && event.detail && event.detail.reset === true) showToast('Contagem reposta a zero.');
        $('occupancyCount').textContent = active ?
          (data.count === null ? 'A contar…' : data.count + (data.count === 1 ? ' pessoa' : ' pessoas')) :
          ({ error: 'Câmara indisponível', permission: 'Autoriza a câmara' }[data.status] || 'A contar…');
      }
      $('occupancyToggle').addEventListener('click', function () {
        var enabled = $('occupancyToggle').getAttribute('aria-checked') !== 'true';
        window.AndroidSync.setOccupancy(enabled);
        saveTabletSettings({ camera: enabled });
        markInteraction();
      });
      $('occupancyReset').addEventListener('click', function () { markInteraction(); window.AndroidSync.resetOccupancy(); });
      window.addEventListener('eddy:occupancy', updateOccupancy);
      updateOccupancy();
    }
    if (window.EddyJobFeedback) window.EddyJobFeedback.mount({
      canAnnounce: function () {
        return eddyEnabled && serverOnline && !document.hidden && !emergencyActive && !assistantMuted && document.body.dataset.sleep !== 'true' &&
          !(window.EddyAssistant && window.EddyAssistant.isOpen()) && !!(window.AndroidSync && typeof window.AndroidSync.assistantAnnounce === 'function');
      },
      announce: function (message) { showToast(message); nativeCall('assistantAnnounce', message); }
    });
    if (window.EddyAssistant) window.EddyAssistant.mount({
      request: api,
      cleanHome: function () {
        var rooms = state && Array.isArray(state.rooms) ? state.rooms.map(function (room) { return room.id; }) : [];
        if (!robotOnline()) throw new Error('O Rocky está sem ligação.');
        if (!rooms.length) throw new Error('O mapa do Rocky ainda não tem divisões disponíveis.');
        return api('/api/robot/clean', {
          method: 'POST', timeout: 15000,
          body: { requestId: requestId(), vacuumRooms: rooms, mopRooms: rooms, suction: draft.suction, water: draft.water }
        }).then(function (result) { refreshState(); return result; });
      },
      openRocky: function () { setView('robot'); markInteraction(); },
      nativeCall: nativeCall,
      onWake: function (request) {
        if ((emergencyActive && !request.powerOutage) || !eddyEnabled) return false;
        document.body.dataset.assistant = 'true';
        nativeCall('prioritizeEddyOnTv');
        wake(false); markInteraction(); updateFrame();
        return true;
      },
      onActivity: markInteraction,
      onClose: function (automaticReminder, announcement) {
        delete document.body.dataset.assistant;
        if (!announcement) showClock();
        if (!automaticReminder) markInteraction();
        updateFrame();
      }
    });
    function assistantSettings(data) {
      if (data && typeof data.eddyEnabled === 'boolean') renderEddyEnabled(data.eddyEnabled);
      assistantMuted = data && data.muted === true;
      var enabled = data && (typeof data.microphoneEnabled === 'boolean' ? data.microphoneEnabled : data.enabled) === true;
      $('assistantToggle').setAttribute('aria-checked', String(enabled));
      $('assistantToggle').querySelector('.switch').classList.toggle('is-on', enabled);
      $('assistantSettingsStatus').textContent = assistantMuted ? 'Som e microfone em pausa. Ativa o microfone para retomar.' : enabled ? 'Chama «Eddy Teddy», «Hey Eddy» ou «Olá Eddy».' : 'Microfone desligado.';
      if (window.EddyAssistant) window.EddyAssistant.handleNative(Object.assign({ type: 'settings' }, data));
    }
    var initialAssistant = nativeCall('getAssistantSettings');
    try { assistantSettings(initialAssistant ? JSON.parse(initialAssistant) : {}); } catch (_) { assistantSettings({}); }
    var microphoneControl = window.AndroidSync && typeof window.AndroidSync.assistantSetMicrophoneEnabled === 'function' ? 'assistantSetMicrophoneEnabled' : 'assistantSetEnabled';
    function renderEddyEnabled(enabled) {
      eddyEnabled = enabled;
      $('eddyMasterToggle').setAttribute('aria-checked', String(enabled));
      $('eddyMasterToggle').querySelector('.switch').classList.toggle('is-on', enabled);
      $('showEddyFeatures').disabled = !enabled;
      if (!enabled && window.EddyAssistant && window.EddyAssistant.isOpen()) window.EddyAssistant.close();
    }
    $('eddyMasterToggle').disabled = !(window.AndroidSync && typeof window.AndroidSync.setEddyEnabled === 'function');
    $('eddyMasterToggle').addEventListener('click', function () {
      var enabled = !eddyEnabled;
      renderEddyEnabled(enabled);
      nativeCall('setEddyEnabled', enabled);
      saveTabletSettings({ eddy: enabled });
      markInteraction();
    });
    $('assistantToggle').disabled = !(window.AndroidSync && typeof window.AndroidSync[microphoneControl] === 'function');
    $('assistantToggle').addEventListener('click', function () {
      markInteraction();
      if ($('assistantToggle').getAttribute('aria-checked') === 'true') {
        nativeCall(microphoneControl, false);
        saveTabletSettings({ microphone: false });
        return;
      }
      $('assistantToggle').disabled = true;
      $('assistantSettingsStatus').textContent = 'A verificar a ligação…';
      window.EddyAssistant.refreshStatus().then(function (status) {
        if (status.capabilities && status.capabilities.transcription === true) {
          nativeCall(microphoneControl, true);
          saveTabletSettings({ microphone: true });
        }
        else $('assistantSettingsStatus').textContent = 'Falta ligar a conta gratuita de IA para conversar por voz.';
      }).finally(function () { $('assistantToggle').disabled = false; });
    });
    window.addEventListener('eddy:assistant-native', function (event) {
      if (event.detail && event.detail.type === 'settings') assistantSettings(event.detail);
      else if (event.detail && event.detail.state === 'preparing') $('assistantSettingsStatus').textContent = 'A preparar a chamada por voz…';
      else if (event.detail && event.detail.state === 'idle' && $('assistantToggle').getAttribute('aria-checked') === 'true') $('assistantSettingsStatus').textContent = 'Chama «Eddy Teddy», «Hey Eddy» ou «Olá Eddy».';
      else if (event.detail && event.detail.type === 'error') $('assistantSettingsStatus').textContent = event.detail.message || 'A voz precisa de atenção.';
    });
    var backgroundTap = null;
    var backgroundDown = null;
    function tapContext() {
      return window.EddyAssistant && window.EddyAssistant.isOpen() ? 'assistant' : screen;
    }
    function isBlankBackground(target) {
      if (emergencyActive || document.body.dataset.sleep === 'true' || !(target instanceof Element)) return false;
      if (target.closest('button, input, select, textarea, a, summary, details, label, [role="button"], [role="slider"]')) return false;
      if (tapContext() === 'assistant') return true;
      if (target.closest('.sheet')) return false;
      if (screen === 'clock' || sheetOpen || selecting) return false;
      if (target.closest('#robotMap, canvas, video, iframe, .rocky-camera') || (target.closest('svg') && !target.closest('#lightPlan'))) return false;
      if (!target.closest('#dashboard') && !target.matches('body, #app')) return false;
      var text = Array.from(target.childNodes).some(function (node) { return node.nodeType === 3 && node.textContent.trim(); });
      return !text;
    }
    document.addEventListener('pointerdown', function (event) {
      if (screen === 'clock') suppressClockClickUntil = 0;
      if (event.isPrimary === false || event.button > 0 || !isBlankBackground(event.target)) { backgroundTap = null; backgroundDown = null; return; }
      backgroundDown = { x: event.clientX, y: event.clientY, time: performance.now(), view: tapContext(), pointer: event.pointerId };
    }, { passive: true });
    document.addEventListener('pointermove', function (event) {
      if (backgroundDown && Math.hypot(event.clientX - backgroundDown.x, event.clientY - backgroundDown.y) > 18) {
        backgroundDown = null; backgroundTap = null;
      }
    }, { passive: true });
    document.addEventListener('pointercancel', function () { backgroundDown = null; backgroundTap = null; }, { passive: true });
    document.addEventListener('pointerup', function (event) {
      var start = backgroundDown; backgroundDown = null;
      var view = tapContext();
      if (!start || start.pointer !== event.pointerId || start.view !== view || !isBlankBackground(event.target) || performance.now() - start.time > 300 || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 18) { backgroundTap = null; return; }
      var tap = { x: event.clientX, y: event.clientY, time: performance.now(), view: view };
      if (backgroundTap && backgroundTap.view === view && tap.time - backgroundTap.time <= 500 && Math.hypot(tap.x - backgroundTap.x, tap.y - backgroundTap.y) <= 55) {
        backgroundTap = null;
        suppressClockClickUntil = Date.now() + 350;
        if (view === 'assistant') window.EddyAssistant.close();
        else showClock();
        markInteraction();
      } else backgroundTap = tap;
    }, { passive: true });
    if (window.EddyFrame) window.EddyFrame.mount({ request: api, apiBase: API_BASE, onDismiss: function () {
      if (robotOnline() && rockyHasCleaningTask(state && state.robot)) openFromClock();
      else markInteraction();
    }, onSettings: function (settings) {
      setDarkMode(settings.darkMode !== false);
      if (typeof settings.eddy === 'boolean' && settings.eddy !== sharedTabletSettings.eddy) {
        renderEddyEnabled(settings.eddy);
        nativeCall('setEddyEnabled', settings.eddy);
      }
      if ([5, 10, 20, 30, 60, 120].includes(settings.sleepMinutes) && settings.sleepMinutes !== sharedTabletSettings.sleepMinutes) {
        SLEEP_IDLE_MS = settings.sleepMinutes * 60000;
        if (sleepDuration) sleepDuration.value = String(settings.sleepMinutes);
        try { localStorage.setItem('eddy.presenceSleepMinutes', String(settings.sleepMinutes)); } catch (_) {}
        scheduleSleep();
      }
      if (typeof settings.microphone === 'boolean' && settings.microphone !== sharedTabletSettings.microphone) {
        var permission;
        try { permission = JSON.parse(nativeCall('getAssistantSettings') || '{}'); } catch (_) { permission = {}; }
        if (!settings.microphone || permission.microphoneGranted) nativeCall(microphoneControl, settings.microphone);
      }
      if (typeof settings.camera === 'boolean' && settings.camera !== sharedTabletSettings.camera) {
        nativeCall('setOccupancy', settings.camera);
      }
      if (!sharedTabletSettings.initialized) {
        var defaults = {};
        try {
          var occupancy = JSON.parse(nativeCall('occupancyStatus') || '{}');
          var assistant = JSON.parse(nativeCall('getAssistantSettings') || '{}');
          if (typeof settings.camera !== 'boolean' && typeof occupancy.enabled === 'boolean') defaults.camera = occupancy.enabled;
          if (typeof settings.microphone !== 'boolean' && typeof assistant.microphoneEnabled === 'boolean') defaults.microphone = assistant.microphoneEnabled;
        } catch (_) {}
        if (Object.keys(defaults).length) saveTabletSettings(defaults);
      }
      sharedTabletSettings = settings;
      sharedTabletSettings.initialized = true;
    }, onPresent: function () {
      if (document.body.dataset.sleep !== 'true' && !emergencyActive && !(window.EddyAssistant && window.EddyAssistant.isOpen())) { showClock(false); updateFrame(); }
    } });
    ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'touchstart', 'touchmove', 'touchend', 'touchcancel', 'mousedown', 'mouseup', 'click', 'keydown', 'keyup'].forEach(function (type) {
      document.addEventListener(type, captureSleepWake, { capture: true, passive: false });
    });
    $('ambient').addEventListener('click', function (event) {
      if (Date.now() < suppressClockClickUntil) return;
      if (event.target.closest('#ambientAlert')) { wake(false); setView('robot'); }
      else openFromClock();
    });
    $('clockButton').addEventListener('click', showClock);
    window.addEventListener('eddy:tv-controls-open', function () {
      tvControls = true;
      $('clockButton').setAttribute('aria-label', 'Voltar à TV');
      wake(true);
      markInteraction();
      refreshState();
    });
    window.addEventListener('eddy:tv-controls-closed', function () {
      tvControls = false;
      $('clockButton').setAttribute('aria-label', 'Voltar ao relógio');
    });
    window.addEventListener('eddy:tv-announcement', function (event) {
      if (!eddyEnabled || !window.EddyAssistant) { nativeCall('finishTvAnnouncement'); return; }
      tvAnnouncement = true;
      document.body.dataset.tvAnnouncement = 'true';
      window.EddyAssistant.announceRocky(event.detail.text, event.detail.label, 'speakTvAnnouncement');
    });
    window.addEventListener('eddy:assistant-stage-hidden', function () {
      if (tvAnnouncement) nativeCall('finishTvAnnouncement');
      nativeCall('returnFromEddyToTv');
    });
    window.addEventListener('eddy:tv-announcement-closed', function () {
      tvAnnouncement = false;
      delete document.body.dataset.tvAnnouncement;
      if (window.EddyAssistant && window.EddyAssistant.isOpen()) window.EddyAssistant.close();
    });
    document.querySelectorAll('[data-view]').forEach(function (button) { button.addEventListener('click', function () { setView(button.dataset.view); }); });
    if (window.EddyPages) window.EddyPages.mount({
      getView: function () { return screen; },
      canSwipe: function () { return screen !== 'clock' && !sheetOpen && !selecting && !emergencyActive && document.body.dataset.sleep !== 'true' && document.body.dataset.assistant !== 'true'; },
      onNavigate: function (view, token) { setView(view, false, token); },
      onInteraction: function () { markInteraction(); }
    });
    $('selectLights').addEventListener('click', function () { $('lightScope').open = false; beginSelection(); });
    $('cancelSelection').addEventListener('click', cancelSelection);
    $('finishSelection').addEventListener('click', finishSelection);
    $('roomPlan').addEventListener('pointerdown', beginLightDrag);
    document.addEventListener('pointermove', moveLightDrag, { passive: false });
    document.addEventListener('pointerup', function (event) { endLightDrag(event, false); });
    document.addEventListener('pointercancel', function (event) { endLightDrag(event, true); });
    document.querySelectorAll('[data-light-group]').forEach(function (button) {
      button.addEventListener('click', function () {
        $('lightScope').open = false;
        chooseGroup(button.dataset.lightGroup);
      });
    });
    document.addEventListener('click', function (event) {
      if (!event.target.closest('#lightScope')) $('lightScope').open = false;
    });
    $('lightPower').addEventListener('click', function () {
      var anyOn = lightItems().some(function (item) { return selectedLights.has(item.id) && item.on; });
      sendLightControl({ on: !anyOn });
    });
    ['brightness', 'temperature'].forEach(function (property) {
      $(property).addEventListener('input', function () { previewLight(property, $(property).value); markInteraction(); });
      $(property).addEventListener('change', function () {
        var change = {};
        change[property] = Number($(property).value);
        sendLightControl(change);
      });
    });
    $('syncToggle').addEventListener('click', toggleSync);
    $('openCleaning').addEventListener('click', function () { openCleaning('rooms'); });
    $('openZoneCleaning').addEventListener('click', function () { openCleaning('zone'); });
    $('closeCleaning').addEventListener('click', closeCleaning);
    $('sheetBackdrop').addEventListener('click', closeCleaning);
    $('roomsTab').addEventListener('click', function () { setCleaningTab('rooms'); });
    $('zoneTab').addEventListener('click', function () { setCleaningTab('zone'); });
    $('selectAllRooms').addEventListener('click', selectAllRooms);
    document.querySelectorAll('[data-clean-mode]').forEach(function (button) {
      button.addEventListener('click', function () {
        if (draft.tab === 'zone') draft.zoneMode = button.dataset.cleanMode;
        else draft.roomMode = button.dataset.cleanMode;
        $('roomModePicker').open = false;
        saveDraft();
        renderRooms();
        updateCleaning();
      });
    });
    document.addEventListener('click', function (event) {
      if (!event.target.closest('#roomModePicker')) $('roomModePicker').open = false;
    });
    $('suction').addEventListener('input', function () { draft.suction = Number($('suction').value); saveDraft(); updateCleaning(); });
    $('water').addEventListener('input', function () { draft.water = Number($('water').value); saveDraft(); updateCleaning(); });
    $('startCleaning').addEventListener('click', startCleaning);
    $('robotPause').addEventListener('click', function () { robotControl(rockyPauseAction(state && state.robot)); });
    $('robotHome').addEventListener('click', function () { robotControl('home'); });
    $('zoneCanvas').addEventListener('pointerdown', startZoneGesture);
    $('zoneCanvas').addEventListener('pointermove', moveZoneGesture);
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(function (type) { $('zoneCanvas').addEventListener(type, function () { map.gesture = null; updateCleaning(); }); });
    document.addEventListener('pointerdown', function () { pointerDown = true; markInteraction(); }, { passive: true });
    document.addEventListener('pointerup', function () { pointerDown = false; markInteraction(); }, { passive: true });
    document.addEventListener('pointercancel', function () { pointerDown = false; }, { passive: true });
    document.addEventListener('input', markInteraction, { passive: true });
    document.addEventListener('keydown', function (event) {
      markInteraction();
      if (event.key === 'Escape') {
        if (window.EddyAssistant && window.EddyAssistant.isOpen()) { window.EddyAssistant.close(); return; }
        if (window.EddyFrame && window.EddyFrame.dismiss()) return;
        if (sheetOpen) closeCleaning();
        else if (selecting) cancelSelection();
        else showClock();
      }
      if (event.key === 'Tab' && sheetOpen) {
        var focusable = Array.from($('cleaningSheet').querySelectorAll('button:not(:disabled), input:not(:disabled), summary')).filter(function (element) { return element.offsetParent !== null; });
        if (!focusable.length) return;
        var first = focusable[0];
        var last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    });
    document.addEventListener('visibilitychange', function () {
      updateFrame();
      if (!document.hidden) { updateClock(); refreshState(); }
    });
    window.addEventListener('resize', function () {
      // In-flight pointer coordinates use the old viewport. A partial drag
      // must never select lamps or change the intended cleaning area on rotate.
      lightDrag = null;
      $('lightDragBox').hidden = true;
      if (map.gesture) {
        map.rectangle = Object.assign({}, map.gesture.rectangle);
        map.gesture = null;
        updateCleaning();
      }
      backgroundDown = null;
      backgroundTap = null;
      pointerDown = false;
      drawMap();
      renderAmbient();
    });
    window.addEventListener('eddy:back', function () {
      if (emergencyActive) return;
      if (window.EddyAssistant && window.EddyAssistant.isOpen()) {
        window.EddyAssistant.close();
      } else if (sheetOpen) {
        closeCleaning();
      } else if (selecting) {
        cancelSelection();
      } else {
        if (window.EddyFrame && window.EddyFrame.dismiss()) { markInteraction(); return; }
        showClock();
      }
    });
    window.addEventListener('pagehide', function () {
      if (window.EddyJobFeedback) window.EddyJobFeedback.close();
      if (window.EddyAssistant) window.EddyAssistant.close();
      clearTimeout(pollTimer);
      if (eventStream) eventStream.close();
      clearTimeout(emergencyTimer);
      if (window.EddyFrame) window.EddyFrame.shutdown();
      rememberSnapshot(true);
    });
  }

  window.receberDadosSyncBox = function (json) {
    try {
      var data = typeof json === 'string' ? JSON.parse(json) : json;
      if (state && data && typeof data.syncActive === 'boolean') { state.sync = { active: data.syncActive }; renderLights(); }
    } catch (error) { /* Native compatibility callback. */ }
  };
  window.receberDadosDaBridge = function (encoded) {
    try {
      var events = JSON.parse(atob(encoded));
      events.forEach(function (event) {
        if (!Array.isArray(event.data)) return;
        event.data.forEach(function (item) {
          if (item.type === 'motion' && item.motion && typeof item.motion.motion === 'boolean') {
            handleDeviceEvent({ type: 'motion', motion: item.motion.motion });
          }
          if (item.type === 'button' && item.button && item.button.last_event === 'initial_press') wake(true);
        });
      });
    } catch (error) { /* Native compatibility callback. */ }
  };

  buildFixtures();
  restoreSnapshot();
  bindEvents();
  updateClock();
  shiftOLED();
  render();
  markInteraction(false);
  setInterval(updateClock, 15000);
  setInterval(shiftOLED, 60000);
  attachEvents();
  poll();
}());
