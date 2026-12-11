(function () {
  'use strict';

  var idleDelay = 30000;
  var slideDelay = 10000;
  var options;
  var elements;
  var album = null;
  var context = { awake: false, canPlay: false };
  var nextRefresh = true;
  var loading = false;
  var saving = false;
  var error = '';
  var idleSince = Date.now();
  var timer = null;
  var imageTimeout = null;
  var pendingImage = null;
  var currentImage = null;
  var resizeTimer = null;
  var outgoingImage = null;
  var transition = null;
  var cursor = 0;
  var clockLayout = null;
  var clockMovement = null;
  var presentationRequested = false;
  var immediate = false;
  var exiting = false;
  var expiryTimer = null;
  var serverOffset = 0;
  var facesByPhoto = Object.create(null), facesRequested = new Set();

  function placeClock(image) {
    if (!elements.clock || !image) return;
    var w = elements.slide.clientWidth;
    var h = elements.slide.clientHeight;
    if (!w || !h) return;
    var boxW = Math.min(w * .47, 680);
    var boxH = Math.min(h * .4, 335);
    var split = w > h && image.naturalHeight > image.naturalWidth;
    elements.ambient.classList.toggle('frame-split', split);
    if (split) elements.slide.style.setProperty('--frame-backdrop', 'url("' + image.src + '")');
    else elements.slide.style.removeProperty('--frame-backdrop');
    var margin = Math.min(24, w * .03);
    var travel = w - boxW - 2 * margin;
    var xs = [margin, margin + travel / 3, margin + travel * 2 / 3, margin + travel];
    var positions = [Math.max(28, h * .055), h - boxH - Math.max(28, h * .055)];
    var canvas = document.createElement('canvas');
    canvas.width = 80; canvas.height = Math.max(1, Math.round(h / w * 80));
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    var best = { x: xs[0], y: positions[0], score: Infinity };
    try {
      if (ctx) {
        ctx.fillStyle = '#000'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        var scale = Math.min(canvas.width / image.naturalWidth, canvas.height / image.naturalHeight);
        var iw = image.naturalWidth * scale, ih = image.naturalHeight * scale;
        var imageX = split ? canvas.width - iw : (canvas.width - iw) / 2;
        var imageY = (canvas.height - ih) / 2;
        ctx.drawImage(image, imageX, imageY, iw, ih);
        var pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        xs.forEach(function (x) { positions.forEach(function (y) {
          var score = 0, count = 0, prev = 0;
          var sx = Math.floor(x / w * canvas.width), ex = Math.ceil((x + boxW) / w * canvas.width);
          var sy = Math.floor(y / h * canvas.height), ey = Math.min(canvas.height, Math.ceil((y + boxH) / h * canvas.height));
          for (var py = sy; py < ey; py++) for (var px = sx; px < ex; px++) {
            var index = (py * canvas.width + px) * 4;
            var r = pixels[index], g = pixels[index + 1], b = pixels[index + 2];
            var light = .2126 * r + .7152 * g + .0722 * b;
            // Prefer quiet, dark space; warm skin tones are a conservative subject-avoidance hint.
            var skin = r > 75 && r > g * 1.12 && g > b * 1.04 && r - b > 22 ? 100 : 0;
            score += light * .7 + Math.abs(light - prev) * 1.2 + skin; prev = light; count++;
          }
          score = score / Math.max(1, count) + (clockLayout && Math.abs(y - clockLayout.y) > 10 ? 5 : 0);
          var faces = facesByPhoto[image.dataset.photoId] || [];
          faces.forEach(function (face) {
            var fx = (imageX + face.x * iw) / canvas.width * w, fy = (imageY + face.y * ih) / canvas.height * h;
            var fw = face.w * iw / canvas.width * w, fh = face.h * ih / canvas.height * h;
            var pad = Math.max(fw, fh) * .35;
            var overlap = Math.max(0, Math.min(x + boxW, fx + fw + pad) - Math.max(x, fx - pad)) * Math.max(0, Math.min(y + boxH, fy + fh + pad) - Math.max(y, fy - pad));
            score += 10000 * overlap / Math.max(1, (fw + 2 * pad) * (fh + 2 * pad));
          });
          if (score < best.score) best = { x: x, y: y, score: score };
        }); });
      }
    } catch (ignored) { /* Cross-origin photos retain the readable gradient fallback. */ }
    canvas.width = canvas.height = 1;
    var previous = elements.clock.getBoundingClientRect();
    if (clockMovement) clockMovement.cancel();
    clockMovement = null;
    elements.ambient.classList.add('with-frame');
    elements.clock.style.setProperty('--frame-clock-top', best.y + 'px');
    elements.clock.style.setProperty('--frame-clock-left', (best.x + boxW / 2) + 'px');
    elements.clock.style.setProperty('--frame-clock-width', boxW + 'px');
    elements.ambient.dataset.frameClock = best.y < h / 2 ? 'top' : 'bottom';
    clockLayout = best;
    if (typeof elements.clock.animate === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      var next = elements.clock.getBoundingClientRect();
      var dx = previous.left + previous.width / 2 - next.left - next.width / 2;
      var dy = previous.top + previous.height / 2 - next.top - next.height / 2;
      var scale = next.width ? previous.width / next.width : 1;
      if (Math.abs(dy) > 2 || Math.abs(dx) > 2 || Math.abs(scale - 1) > .02) {
        clockMovement = elements.clock.animate([
          { translate: dx + 'px ' + dy + 'px', scale: String(scale) },
          { translate: '0 0', scale: '1' }
        ], { duration: 1250, easing: 'cubic-bezier(.22,.7,.2,1)' });
      }
    }
  }

  function safeManageAddress(value) {
    if (typeof value !== 'string' || !value) return '';
    try {
      var address = new URL(value);
      return /^https?:$/.test(address.protocol) && !address.username && !address.password && !address.search && !address.hash ? address.href : '';
    } catch (ignored) { return ''; }
  }

  function setAlbum(data, keepAddress) {
    if (!data || typeof data.enabled !== 'boolean' || !Array.isArray(data.photos)) throw new Error('O painel devolveu um álbum inválido.');
    if (options.onSettings) options.onSettings(data.tabletSettings || {});
    var photos = data.photos.filter(function (photo) {
      return photo && /^[a-f0-9]{32}$/.test(photo.id) && photo.url === '/api/frame/photos/' + photo.id;
    });
    if (window.AndroidSync && typeof window.AndroidSync.prunePhotoFaces === 'function') {
      try { window.AndroidSync.prunePhotoFaces(JSON.stringify(photos.map(function (photo) { return photo.id; }))); } catch (_) { /* Keep cached data until the next refresh. */ }
    }
    var address = keepAddress && album && data.manageUrl === undefined ? album.address : safeManageAddress(data.manageUrl);
    if (Number.isFinite(data.serverNow)) serverOffset = data.serverNow - Date.now();
    var changedPresentation = presentationRequested || !!(album && data.presentationRevision && data.presentationRevision !== album.presentationRevision);
    album = { enabled: data.enabled, photos: photos, revision: data.revision, address: address, durationMinutes: data.durationMinutes || 30, expiresAt: data.expiresAt || null, presentationRevision: data.presentationRevision };
    presentationRequested = false;
    clearTimeout(expiryTimer);
    if (album.enabled && album.expiresAt) expiryTimer = setTimeout(function () {
      if (!album || !album.expiresAt || album.expiresAt > Date.now() + serverOffset) return;
      album.enabled = false; stop(context.awake); renderSettings(); invalidate();
    }, Math.max(0, album.expiresAt - (Date.now() + serverOffset)));
    if (changedPresentation && album.enabled) {
      immediate = true;
      if (context.awake && options.onPresent) options.onPresent();
    }
    if (currentImage) {
      var currentIndex = photos.findIndex(function (photo) { return photo.id === currentImage.dataset.photoId; });
      if (currentIndex === -1) stop();
      else cursor = currentIndex + 1;
    }
    if (outgoingImage && !photos.some(function (photo) { return photo.id === outgoingImage.dataset.photoId; })) clearTransition();
    if (pendingImage && !photos.some(function (photo) { return photo.id === pendingImage.dataset.photoId; })) stop();
    if (currentImage && photos.length > 1 && timer === null && !transition) schedule(slideDelay, nextPhoto);
  }

  function renderSettings() {
    var enabled = !!(album && album.enabled);
    elements.toggle.disabled = !album || loading || saving;
    elements.toggle.setAttribute('aria-checked', String(enabled));
    elements.switchVisual.classList.toggle('is-on', enabled);
    elements.duration.disabled = !album || loading || saving;
    if (album && !document.getElementById('frameDurationDialog').open) elements.duration.value = String(album.durationMinutes);
    var label = error || '';
    elements.status.hidden = !error;
    if (elements.status.textContent !== label) elements.status.textContent = label;
    elements.status.classList.toggle('is-error', !!error);
    elements.retry.hidden = !error || saving || loading;
  }

  async function refresh() {
    if (!options || !context.awake || !nextRefresh || loading || saving) return;
    nextRefresh = false;
    loading = true;
    error = '';
    renderSettings();
    try {
      setAlbum(await options.request('/api/frame'));
    } catch (failure) {
      error = failure.message || 'Não foi possível abrir o álbum.';
    } finally {
      loading = false;
      renderSettings();
      planIdle();
      if (nextRefresh) refresh();
    }
  }

  function invalidate(revision, present) {
    if (album && revision !== undefined && revision === album.revision) return;
    nextRefresh = true;
    presentationRequested = presentationRequested || present === true;
    refresh();
  }

  async function saveFrame(enabled, durationMinutes) {
    if (!album || saving || loading) return;
    saving = true;
    error = '';
    renderSettings();
    try {
      presentationRequested = true;
      setAlbum(await options.request('/api/frame/settings', { method: 'PUT', body: { enabled: enabled, durationMinutes: durationMinutes } }), true);
    } catch (failure) {
      error = failure.message || 'Não foi possível guardar a definição.';
    } finally {
      saving = false;
      renderSettings();
      planIdle();
      if (nextRefresh) refresh();
    }
  }

  function canPlay() {
    return context.awake && context.canPlay && album && album.enabled && (!album.expiresAt || album.expiresAt > Date.now() + serverOffset) && album.photos.length > 0;
  }

  function schedule(delay, callback) {
    clearTimeout(timer);
    timer = setTimeout(function () { timer = null; callback(); }, delay);
  }

  var motionVideo = null;

  function stopMotion() {
    if (!motionVideo) return;
    motionVideo.pause();
    motionVideo.removeAttribute('src');
    motionVideo.load();
    motionVideo.remove();
    motionVideo = null;
  }

  function playMotion(image) {
    if (!image.dataset.motion || currentImage !== image) return;
    var video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.loop = true;
    video.hidden = true;
    video.src = image.dataset.motion;
    video.addEventListener('playing', function () {
      if (motionVideo === video && currentImage === image) video.hidden = false;
    });
    video.addEventListener('error', function () { if (motionVideo === video) stopMotion(); });
    elements.slide.appendChild(video);
    motionVideo = video;
    video.play().catch(function () { if (motionVideo === video) stopMotion(); });
  }

  function release(image) {
    if (!image) return;
    image.onload = null;
    image.onerror = null;
    image.removeAttribute('src');
    image.remove();
  }

  function clearTransition() {
    if (transition) transition.cancel();
    transition = null;
    release(outgoingImage);
    outgoingImage = null;
    exiting = false;
  }

  function stop(animated) {
    stopMotion();
    if (exiting && animated) return;
    clearTimeout(timer);
    timer = null;
    clearTimeout(imageTimeout);
    clearTransition();
    release(pendingImage);
    var old = currentImage;
    pendingImage = null;
    currentImage = null;
    var previous = elements.clock.getBoundingClientRect();
    elements.ambient.classList.remove('with-frame');
    elements.ambient.classList.remove('frame-split');
    elements.slide.style.removeProperty('--frame-backdrop');
    delete elements.ambient.dataset.frameClock;
    if (elements.clock && elements.clock.getAnimations) elements.clock.getAnimations().forEach(function (animation) { animation.cancel(); });
    clockLayout = null;
    if (old && animated && typeof old.animate === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      outgoingImage = old;
      exiting = true;
      var next = elements.clock.getBoundingClientRect();
      var animations = [old.animate([{ opacity: 1, transform: 'scale(1)', filter: 'blur(0)' }, { opacity: 0, transform: 'scale(1.04)', filter: 'blur(8px)' }], { duration: 1450, easing: 'cubic-bezier(.22,.7,.2,1)', fill: 'forwards' }),
        elements.clock.animate([{ translate: '0 ' + (previous.top - next.top) + 'px', scale: String(previous.width / next.width) }, { translate: '0 0', scale: '1' }], { duration: 1600, easing: 'cubic-bezier(.22,.7,.2,1)' })];
      var handle = { cancel: function () { animations.forEach(function (animation) { animation.cancel(); }); } };
      transition = handle;
      Promise.allSettled(animations.map(function (animation) { return animation.finished; })).then(function () { if (transition === handle) { clearTransition(); elements.slide.hidden = true; } });
    } else { release(old); elements.slide.hidden = true; }
  }

  function dismiss() {
    if (!currentImage) return false;
    stop();
    noteActivity();
    return true;
  }

  function display(image) {
    stopMotion();
    clearTransition();
    var previous = currentImage;
    currentImage = image;
    image.hidden = false;
    elements.slide.hidden = false;
    placeClock(image);
    if (previous && window.EddyFrameTransitions) {
      outgoingImage = previous;
      transition = window.EddyFrameTransitions.play(elements.slide, previous, image, function () {
        clearTransition();
        playMotion(image);
        if (canPlay() && album.photos.length > 1) schedule(slideDelay, nextPhoto);
      });
      if (transition) return true;
      clearTransition();
    } else {
      release(previous);
      if (image.animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) image.animate([{ opacity: 0, transform: 'scale(1.035)', filter: 'blur(8px)' }, { opacity: 1, transform: 'scale(1)', filter: 'blur(0)' }], { duration: 1800, easing: 'cubic-bezier(.22,.7,.2,1)' });
    }
    playMotion(image);
    return false;
  }

  var requestedPhotos = [];

  function nextPhoto() {
    if (!canPlay() || pendingImage) return;
    var photos = album.photos;
    var requestedIndex = -1;
    while (requestedPhotos.length && requestedIndex < 0) {
      var id = requestedPhotos.shift();
      requestedIndex = photos.findIndex(function (photo) { return photo.id === id; });
    }
    if (requestedIndex < 0 && currentImage && photos.length === 1) return;
    var index = requestedIndex < 0 ? cursor % photos.length : requestedIndex;
    if (requestedIndex < 0 && currentImage && photos[index].id === currentImage.dataset.photoId) index = (index + 1) % photos.length;
    var photo = photos[index];
    cursor = index + 1;

    var image = document.createElement('img');
    image.alt = '';
    image.decoding = 'async';
    image.hidden = true;
    image.dataset.photoId = photo.id;
    if (photo.motion === true) image.dataset.motion = new URL(photo.url + '/motion', options.apiBase).href;
    if (!facesRequested.has(photo.id) && window.AndroidSync && typeof window.AndroidSync.analysePhotoFaces === 'function') {
      facesRequested.add(photo.id);
      try { window.AndroidSync.analysePhotoFaces(photo.id); } catch (_) { facesRequested.delete(photo.id); }
    }
    pendingImage = image;
    function finish(success) {
      if (pendingImage !== image) return;
      clearTimeout(imageTimeout);
      image.onload = null;
      image.onerror = null;
      pendingImage = null;
      if (!canPlay()) { release(image); return; }
      if (success) {
        if (display(image)) return;
      }
      else release(image);
      if (!currentImage || album.photos.length > 1) schedule(slideDelay, nextPhoto);
    }
    image.onload = function () { finish(true); };
    image.onerror = function () { finish(false); };
    imageTimeout = setTimeout(function () { finish(false); }, 8000);
    elements.slide.appendChild(image);
    image.src = new URL(photo.url, options.apiBase).href;
  }

  function planIdle() {
    if (!canPlay()) { stop(context.awake && album && !album.enabled); return; }
    if (!currentImage && !pendingImage && timer === null) {
      schedule(immediate ? 0 : Math.max(0, idleDelay - (Date.now() - idleSince)), function () { immediate = false; nextPhoto(); });
    }
  }

  function noteActivity() {
    idleSince = Date.now();
    if (!currentImage) {
      stop();
      planIdle();
    }
  }

  function update(nextContext) {
    if (!options) return;
    var wasPlaying = context.awake && context.canPlay;
    context = nextContext;
    if (!wasPlaying && context.awake && context.canPlay) idleSince = Date.now();
    planIdle();
    refresh();
  }

  window.EddyFrame = {
    mount: function (configuration) {
      if (options) return;
      options = configuration;
      elements = {
        ambient: document.getElementById('ambient'),
        clock: document.querySelector('.ambient-center'),
        slide: document.getElementById('frameSlide'),
        toggle: document.getElementById('frameToggle'),
        switchVisual: document.getElementById('frameSwitchVisual'),
        retry: document.getElementById('frameRetry'),
        status: document.getElementById('frameStatus'),
        duration: document.getElementById('frameDuration')
      };
      var durationDialog = document.getElementById('frameDurationDialog');
      elements.toggle.addEventListener('click', function () {
        if (!album || saving || loading) return;
        if (album.enabled) saveFrame(false, album.durationMinutes);
        else durationDialog.showModal();
      });
      document.getElementById('cancelFrameDuration').addEventListener('click', function () { durationDialog.close(); });
      durationDialog.querySelector('form').addEventListener('submit', function (event) {
        event.preventDefault();
        var minutes = Number(elements.duration.value);
        durationDialog.close();
        if (album && !album.enabled) saveFrame(true, minutes);
      });
      elements.retry.addEventListener('click', function () { invalidate(); });
      elements.slide.addEventListener('click', function (event) {
        event.stopPropagation();
        dismiss();
        options.onDismiss();
      });
      window.addEventListener('resize', function () {
        clearTimeout(resizeTimer);
        if (!currentImage || !context.awake || !context.canPlay) return;
        resizeTimer = setTimeout(function () {
          resizeTimer = null;
          if (currentImage && context.awake && context.canPlay) placeClock(currentImage);
        }, 120);
      });
      window.addEventListener('eddy:photo-faces', function (event) {
        if (!event.detail || !/^[a-f0-9]{32}$/.test(event.detail.id)) return;
        if (!Array.isArray(event.detail.faces)) { facesRequested.delete(event.detail.id); return; }
        facesByPhoto[event.detail.id] = event.detail.faces.filter(function (f) { return f && ['x','y','w','h'].every(function (key) { return Number.isFinite(f[key]); }); });
        if (currentImage && currentImage.dataset.photoId === event.detail.id && context.awake && context.canPlay) placeClock(currentImage);
      });
    },
    update: update,
    invalidate: invalidate,
    presentPhotos: function (ids) {
      if (!Array.isArray(ids)) return;
      requestedPhotos = ids;
      stop();
      immediate = true;
      invalidate(undefined, true);
    },
    noteActivity: noteActivity,
    dismiss: dismiss,
    shutdown: function () {
      clearTimeout(resizeTimer);
      resizeTimer = null;
      update({ awake: false, canPlay: false });
    }
  };
}());
