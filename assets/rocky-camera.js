(function () {
  'use strict';
  var base = window.EDDY_API_BASE || 'http://127.0.0.1:3000';
  var panel, video, label, status, form, pin, retry, changePin;
  var generation = 0, wanted = false, started = false, queue = Promise.resolve(), timer = null;
  var configured = false, connecting = false, live = false;
  function active() {
    return document.body.dataset.screen === 'robot' && document.body.dataset.sleep !== 'true' && document.body.dataset.assistant !== 'true' && !document.hidden;
  }
  function request(path, method, body, timeout) {
    var controller = new AbortController();
    var deadline = setTimeout(function () { controller.abort(); }, timeout || 12000);
    return fetch(base + path, {
      method: method || 'GET', cache: 'no-store', signal: controller.signal,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    }).then(function (response) {
      if (!response.ok) throw new Error('unavailable');
      if (response.status === 204) return {};
      return response.json();
    }).finally(function () { clearTimeout(deadline); });
  }
  function show(message, setup, canRetry) {
    status.textContent = message;
    form.hidden = !setup;
    retry.hidden = !canRetry;
    changePin.hidden = !canRetry || !configured;
    if (canRetry || setup) connecting = false;
    panel.classList.toggle('is-setup', !!setup);
  }
  function disconnectVideo() {
    clearTimeout(timer); timer = null;
    connecting = false; live = false;
    label.classList.remove('is-live');
    label.textContent = 'Câmara do Rocky';
    video.pause(); video.removeAttribute('src'); video.load();
    pin.value = '';
  }
  function closeSession() {
    if (!started) return Promise.resolve();
    started = false;
    return request('/api/rocky-camera/session', 'DELETE').catch(function () {});
  }
  function connect(myGeneration) {
    if (!active() || generation !== myGeneration) return Promise.resolve();
    connecting = true;
    show('A ligar à câmara…', false, false);
    return request('/api/rocky-camera/status').then(function (result) {
      if (!active() || generation !== myGeneration) return;
      configured = result.configured === true;
      if (!result.available) { show('Câmara indisponível de momento.', false, true); return; }
      if (!result.configured) { show('Introduz o código da câmara uma vez.', true, false); return; }
      return request('/api/rocky-camera/session', 'POST', {}, 30000).then(function () {
        started = true;
        if (!active() || generation !== myGeneration) return closeSession();
        video.src = base + '/api/rocky-camera/video';
        video.load();
        var playing = video.play();
        if (playing && typeof playing.catch === 'function') playing.catch(function () {});
        clearTimeout(timer);
        timer = setTimeout(function () {
          if (generation === myGeneration && active() && video.readyState < 2) show('Ainda não recebemos imagem do Rocky.', false, true);
        }, 20000);
      });
    }).catch(function () {
      if (active() && generation === myGeneration) show('Não foi possível ligar à câmara.', false, true);
    });
  }
  function run(action) { queue = queue.catch(function () {}).then(action); }
  function reconcile() {
    var next = active();
    if (next === wanted) return;
    wanted = next;
    var now = ++generation;
    if (next) {
      panel.hidden = false;
      run(function () { return connect(now); });
    } else {
      disconnectVideo();
      panel.hidden = true;
      run(closeSession);
    }
  }
  function mount() {
    panel = document.getElementById('rockyCamera');
    video = document.getElementById('rockyCameraVideo');
    label = document.getElementById('rockyCameraLabel');
    status = document.getElementById('rockyCameraStatus');
    form = document.getElementById('rockyCameraPinForm');
    pin = document.getElementById('rockyCameraPin');
    retry = document.getElementById('rockyCameraRetry');
    changePin = document.getElementById('rockyCameraChangePin');
    if (!panel || !video || !form || !pin) return;
    video.addEventListener('playing', function () {
      if (!active()) return;
      live = true; connecting = false;
      clearTimeout(timer); label.classList.add('is-live'); label.textContent = 'Em direto'; show('', false, false);
    });
    video.addEventListener('error', function () {
      if (active() && started && video.getAttribute('src')) { live = false; show('Não foi possível mostrar a imagem.', false, true); }
    });
    changePin.addEventListener('click', function () {
      var now = ++generation;
      disconnectVideo();
      run(function () { return closeSession().then(function () {
        if (active() && generation === now) { show('Introduz o código da câmara.', true, false); pin.focus(); }
      }); });
    });
    retry.addEventListener('click', function () {
      var now = ++generation;
      disconnectVideo();
      run(function () { return closeSession().then(function () { return connect(now); }); });
    });
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      var value = pin.value;
      pin.value = '';
      if (!/^[0-9]{4,32}$/.test(value)) { show('Escreve pelo menos 4 algarismos.', true, false); return; }
      var now = generation;
      connecting = true;
      show('A guardar o código…', false, false);
      run(function () {
        if (!active() || generation !== now) { value = ''; return; }
        var pending = request('/api/rocky-camera/pin', 'PUT', { pin: value });
        value = '';
        return pending.then(function () { return connect(now); }).catch(function () {
          if (active() && generation === now) show('Não foi possível guardar o código. Tenta novamente.', true, false);
        });
      });
    });
    new MutationObserver(reconcile).observe(document.body, { attributes: true, attributeFilter: ['data-screen', 'data-sleep', 'data-assistant'] });
    document.addEventListener('visibilitychange', reconcile);
    window.addEventListener('pagehide', function () {
      wanted = false; ++generation; disconnectVideo();
      if (started) { started = false; fetch(base + '/api/rocky-camera/session', { method: 'DELETE', keepalive: true }).catch(function () {}); }
    });
    reconcile();
  }
  window.EddyRockyCamera = { keepScreenOpen: function () { return active() && (connecting || live || (form && !form.hidden)); } };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
}());
