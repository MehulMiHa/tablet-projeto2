(function () {
  'use strict';

  // Only application-owned station entries can supply a remote media address.
  // Assistant replies select an ID; they cannot turn this player into a URL fetcher.
  var stations = {
    cidade: { id: "cidade", title: "Cidade FM", url: "https://stream-icy.bauermedia.pt/cidade.mp3" },
    comercial: { id: "comercial", title: "Rádio Comercial", url: "https://stream-icy.bauermedia.pt/comercial.mp3" },
    orbital: { id: 'orbital', title: 'Rádio Orbital', url: 'https://ec2.yesstreaming.net:3025/stream' },
    antena1: { id: 'antena1', title: 'Antena 1', url: 'https://streaming-live.rtp.pt/liveradio/antena180a/playlist.m3u8', hls: true }
  };
  var options = null;
  var current = null;
  var pausedRadio = null;
  var generation = 0;
  var volume = 1;
  var ducked = false;
  var pioneerSource = null;
  var pioneerVolume = null;
  var volumePoll;
  var volumePending = null;
  var lastVolumeChange = 0;
  var state = { state: 'idle', playing: false, kind: null, id: null, title: '', error: '', reason: '' };

  function failure(message, name) {
    var error = new Error(message);
    error.name = name || 'Error';
    return error;
  }
  function snapshot() {
    return Object.assign({}, state, { volume: volume, ducked: ducked, pioneerVolume: pioneerVolume });
  }
  function publish(changes) {
    state = Object.assign({}, state, changes);
    var value = snapshot();
    window.dispatchEvent(new CustomEvent('eddy:audio-state', { detail: value }));
    if (options && typeof options.onState === 'function') {
      try { options.onState(value); } catch (_) { /* A view must not interrupt media cleanup. */ }
    }
    return value;
  }
  function isCurrent(entry) { return current === entry && entry.generation === generation; }
  function applyVolume() {
    if (current) current.audio.volume = Math.max(0, Math.min(1, volume * (ducked ? .08 : 1)));
  }
  function clearWatchdog(entry) {
    clearTimeout(entry.watchdog);
    entry.watchdog = null;
  }
  function settle(entry, error) {
    if (!entry.pending) return;
    var pending = entry.pending;
    entry.pending = null;
    if (error) pending.reject(error); else pending.resolve(snapshot());
  }
  function release(entry, error) {
    if (!entry) return;
    if (current === entry) current = null;
    clearWatchdog(entry);
    entry.listeners.forEach(function (item) { entry.audio.removeEventListener(item[0], item[1]); });
    entry.listeners = [];
    if (entry.hls) entry.hls.destroy();
    try { entry.audio.pause(); } catch (_) { /* The element may have failed before preparation. */ }
    try { entry.audio.removeAttribute('src'); entry.audio.load(); } catch (_) { /* Release as far as possible. */ }
    settle(entry, error || failure('A reprodução foi cancelada.', 'AbortError'));
  }
  function fail(entry, message) {
    if (!isCurrent(entry)) return;
    var error = failure(message);
    generation++;
    pausedRadio = null;
    release(entry, error);
    publish({ state: 'error', playing: false, error: message, reason: '' });
  }
  function watch(entry) {
    if (entry.watchdog) return;
    entry.watchdog = setTimeout(function () {
      fail(entry, 'A ligação de áudio demorou demasiado. Tenta novamente.');
    }, 20000);
  }
  function on(entry, name, callback) {
    var listener = function () { if (isCurrent(entry)) callback(); };
    entry.listeners.push([name, listener]);
    entry.audio.addEventListener(name, listener);
  }
  function attempt(entry) {
    if (entry.pending) return entry.pending.promise;
    var resolve, reject;
    var promise = new Promise(function (yes, no) { resolve = yes; reject = no; });
    entry.pending = { promise: promise, resolve: resolve, reject: reject };
    // The return value is useful to callers, while this handler also avoids an
    // unhandled rejection if a fire-and-forget UI command is cancelled later.
    promise.catch(function () {});
    publish({ state: 'loading', playing: false, error: '', reason: '' });
    watch(entry);
    try {
      Promise.resolve(entry.audio.play()).catch(function (error) {
        if (!isCurrent(entry)) return;
        fail(entry, error && error.name === 'NotAllowedError'
          ? 'Toca em reproduzir para permitir o áudio neste dispositivo.'
          : 'Não consegui iniciar o áudio. Tenta novamente.');
      });
    } catch (_) { fail(entry, 'Não consegui iniciar o áudio. Tenta novamente.'); }
    return promise;
  }
  function play(source) {
    if (!options) mount();
    pausedRadio = null;
    generation++;
    release(current);
    var audio;
    try { audio = new Audio(); } catch (_) {
      publish({ state: 'error', playing: false, error: 'A reprodução de áudio não está disponível neste dispositivo.' });
      return Promise.reject(failure(state.error));
    }
    var entry = { audio: audio, source: source, generation: generation, listeners: [], watchdog: null, pending: null };
    current = entry;
    state = { state: 'loading', playing: false, kind: source.kind, id: source.id, title: source.title, error: '', reason: '' };
    audio.preload = 'none';
    audio.autoplay = false;
    audio.loop = false;
    applyVolume();
    on(entry, 'playing', function () {
      if (entry.audio.paused) return;
      clearWatchdog(entry);
      publish({ state: 'playing', playing: true, error: '', reason: '' });
      settle(entry);
    });
    on(entry, 'waiting', function () { if (!entry.audio.paused) { publish({ state: 'buffering', playing: false }); watch(entry); } });
    on(entry, 'stalled', function () { if (!entry.audio.paused) { publish({ state: 'buffering', playing: false }); watch(entry); } });
    on(entry, 'pause', function () {
      if (!entry.audio.paused) return;
      clearWatchdog(entry);
      publish({ state: 'paused', playing: false });
      settle(entry, failure('A reprodução ficou em pausa.', 'AbortError'));
    });
    on(entry, 'error', function () { fail(entry, 'A emissão ou o ficheiro está indisponível. Tenta novamente.'); });
    on(entry, 'ended', function () {
      generation++;
      release(entry, failure('A reprodução terminou.', 'AbortError'));
      publish({ state: 'idle', playing: false, reason: 'ended' });
    });
    if (source.hls && window.Hls && window.Hls.isSupported()) {
      entry.hls = new window.Hls({ enableWorker: false, maxBufferLength: 16, liveSyncDurationCount: 2 });
      entry.hls.on(window.Hls.Events.ERROR, function (_, data) {
        if (data.fatal) fail(entry, 'Não consegui ligar à emissão da Antena 1.');
      });
      entry.hls.attachMedia(audio);
      entry.hls.loadSource(source.url);
    } else if (source.hls && !audio.canPlayType('application/vnd.apple.mpegurl')) {
      fail(entry, 'O leitor deste dispositivo não suporta a emissão da Antena 1.');
      return Promise.reject(failure(state.error));
    } else audio.src = source.url;
    return attempt(entry);
  }
  function mount(configuration) {
    if (options) return snapshot();
    options = configuration || {};
    window.addEventListener('pagehide', onPageHide);
    return snapshot();
  }
  function onPageHide() { stop('page_hidden'); }
  function playRadio(id) {
    var station = stations[id || 'orbital'];
    if (!station || !Object.prototype.hasOwnProperty.call(stations, id || 'orbital')) return Promise.reject(failure('Essa estação ainda não está configurada no Eddy.'));
    return playThroughPioneer({ kind: 'radio', id: station.id, title: station.title, url: station.url, hls: station.hls });
  }
  async function playThroughPioneer(source) {
    var bridge = window.AndroidSync;
    if (!bridge || typeof bridge.playPioneerRadio !== 'function') return play(source);
    pausedRadio = null;
    generation++;
    var token = generation;
    release(current);
    publish({ state: 'loading', playing: false, kind: 'radio', id: source.id, title: source.title, error: '', reason: '' });
    // Let the view paint the loading state before the native command.
    await new Promise(function (resolve) { setTimeout(resolve, 40); });
    if (token !== generation) throw failure('A reprodução foi cancelada.', 'AbortError');
    pioneerSource = source;
    var success = await new Promise(function (resolve) {
      function finish(result) {
        clearTimeout(timeout);
        window.removeEventListener('eddy:pioneer-radio', onResult);
        resolve(result);
      }
      function onResult(event) {
        if (event.detail.request === token) finish(event.detail.success);
      }
      var timeout = setTimeout(function () { finish(false); }, 35000);
      window.addEventListener('eddy:pioneer-radio', onResult);
      bridge.playPioneerRadio(source.id, -25, token);
    });
    if (token !== generation) throw failure('A reprodução foi cancelada.', 'AbortError');
    if (!success) {
      stopPioneer();
      var message = 'Não consegui sintonizar a rádio no Pioneer.';
      publish({ state: 'error', playing: false, error: message });
      throw failure(message);
    }
    clearInterval(volumePoll);
    volumePending = null;
    syncPioneerVolume();
    volumePoll = setInterval(syncPioneerVolume, 1500);
    return publish({ state: 'playing', playing: true, error: '' });
  }
  function syncPioneerVolume() {
    if (volumePending !== null || Date.now() - lastVolumeChange < 700) return;
    volumePending = generation;
    window.AndroidSync.getPioneerRadioVolume(generation);
  }
  window.addEventListener('eddy:pioneer-volume', function (event) {
    var reply = event.detail;
    if (reply.request !== volumePending) return;
    volumePending = null;
    if (reply.request !== generation || !pioneerSource || Date.now() - lastVolumeChange < 700) return;
    if (Number.isFinite(reply.volume) && reply.volume !== pioneerVolume) {
      pioneerVolume = reply.volume;
      publish({});
    }
  });
  window.addEventListener('eddy:pioneer-stop', function (event) {
    if (event.detail.request !== generation || event.detail.success || state.state === 'error') return;
    publish({ state: 'error', playing: false, error: 'O Pioneer não confirmou que desligou.' });
  });
  function stopPioneer() {
    clearInterval(volumePoll);
    volumePending = null;
    pioneerVolume = null;
    if (!pioneerSource) return;
    pioneerSource = null;
    window.AndroidSync.stopPioneerRadio(generation);
  }
  function pause() {
    if (pioneerSource) {
      var source = pioneerSource;
      generation++;
      stopPioneer();
      pausedRadio = source;
      return publish({ state: 'paused', playing: false, reason: '' });
    }
    if (!current) return snapshot();
    // Reopen the live broadcast on resume so it stays at the live position.
    pausedRadio = current.source;
    generation++;
    release(current, failure('A reprodução ficou em pausa.', 'AbortError'));
    return publish({ state: 'paused', playing: false, reason: '' });
  }
  function resume() {
    if (!current && pausedRadio) return playThroughPioneer(pausedRadio);
    if (!current) return Promise.reject(failure('Não há áudio em pausa para retomar.'));
    if (!current.audio.paused && state.playing) return Promise.resolve(snapshot());
    return attempt(current);
  }
  function stop(reason) {
    generation++;
    pausedRadio = null;
    release(current);
    stopPioneer();
    return publish({ state: 'idle', playing: false, kind: null, id: null, title: '', error: '', reason: typeof reason === 'string' ? reason.slice(0, 80) : '' });
  }
  function suspend(reason) { return stop(reason || 'suspended'); }
  function setDucked(value) { ducked = value === true; applyVolume(); return publish({}); }
  function setVolume(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw failure('Usa um volume entre 0 e 1.');
    volume = value;
    applyVolume();
    return publish({});
  }
  function setPioneerVolume(db) {
    if (!pioneerSource || !Number.isFinite(db)) return;
    lastVolumeChange = Date.now();
    pioneerVolume = Math.max(-80, Math.min(0, db));
    window.AndroidSync.setPioneerRadioVolume(pioneerVolume);
    publish({});
  }
  function close() {
    stop('closed');
    window.removeEventListener('pagehide', onPageHide);
    options = null;
  }

  window.EddyAudio = { mount: mount, playRadio: playRadio, pause: pause, resume: resume, stop: stop, suspend: suspend, setDucked: setDucked, setVolume: setVolume, setPioneerVolume: setPioneerVolume, getState: snapshot, close: close };
}());
