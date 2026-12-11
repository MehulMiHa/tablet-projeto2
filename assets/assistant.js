(function () {
  'use strict';
  var options = null;
  var elements = null;
  var active = false;
  var quiet = true;
  var preview = false;
  var announcement = false;
  var muted = false;
  var settingsEnabled = true;
  var phase = 'idle';
  var generation = 0;
  var sessionId = '';
  var ready = { ready: false, capabilities: [], provider: '' };
  var pending = false;
  var messageController = null;
  var pendingMedia = null;
  var frame = 0;
  var startedAt = 0;
  var nextBlink = 0;
  var blinkUntil = 0;
  var playbackLevel = 0;
  var listenTimer = null;
  var enterTimer = null;
  var exitTimer = null;
  var clearDeparturePose = null;
  var idleTimer = null;
  var ambientWait = false;
  var showingRoom = false;
  var externalVoice = null;
  var questionRetries = 0;
  var wallAnswers = null;
  var observer = null;
  var previousFocus = null;
  var reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  var entrances = ['curtain', 'interference'];
  var wallCleanStarted = null;
  var wallCleanTimer = null;
  var entranceDuration = 1500;
  var departureDuration = 2000;

  function nativeCall(name, value, extra) {
    if (!options || typeof options.nativeCall !== 'function') return;
    try { return arguments.length > 2 ? options.nativeCall(name, value, extra) : arguments.length > 1 ? options.nativeCall(name, value) : options.nativeCall(name); }
    catch (_) { return undefined; }
  }
  function duckAudio(value) { if (window.EddyAudio) window.EddyAudio.setDucked(value === true); }
  function mediaAllowed(token) {
    return active && generation === token && !quiet && !preview && !document.hidden && document.body.dataset.sleep !== 'true' && !emergencyVisible();
  }
  function playClientAudio(start, token) {
    if (!window.EddyAudio) throw new Error('A reprodução de áudio ainda não está disponível nesta versão.');
    var operation = { token: token };
    pendingMedia = operation;
    return Promise.resolve().then(function () {
      if (!mediaAllowed(token) || pendingMedia !== operation) return null;
      return start();
    }).then(function (result) {
      if (pendingMedia === operation) pendingMedia = null;
      if (!mediaAllowed(token) || !result) return null;
      if (result.playing !== true) throw new Error('O áudio ainda não começou a tocar. Tenta novamente.');
      return { text: 'A tocar ' + (result.title || 'a rádio') + '.' };
    }).catch(function (error) { if (pendingMedia === operation) pendingMedia = null; throw error; });
  }
  function clientAction(action, token) {
    if (!mediaAllowed(token)) return Promise.resolve(null);
    if (!action || typeof action !== 'object') throw new Error('O pedido de reprodução é inválido.');
    if (action.type === 'room-demo') {
      var audio = window.EddyAudio;
      var playing = audio && audio.getState().state === 'playing';
      var stopped = playing ? new Promise(function (resolve) {
        var radioTimer = setTimeout(finishStop, 3800);
        function finishStop() {
          clearTimeout(radioTimer);
          window.removeEventListener('eddy:pioneer-stop', finishStop);
          resolve();
        }
        window.addEventListener('eddy:pioneer-stop', finishStop);
        audio.pause();
      }) : Promise.resolve();
      showingRoom = true;
      elements.reply.textContent = 'Demonstração da sala';
      setPhase('thinking');
      return stopped.then(function () {
        if (!mediaAllowed(token)) return null;
        return options.request('/api/assistant/room-demo', { method: 'POST', timeout: 205000, signal: messageController.signal });
      }).then(function () {
        if (generation === token) close();
        return { closed: true };
      }).finally(function () { showingRoom = false; });
    }
    if (action.type === 'watch-tv') {
      document.getElementById('watchLivingRoomTv').click();
      return Promise.resolve({ closed: true });
    }
    if (action.type === 'rocky-camera') {
      close();
      options.openRocky();
      return { closed: true };
    }
    if (action.type === 'frame' && typeof action.enabled === 'boolean') {
      return options.request('/api/frame/settings', { method: 'PUT', body: { enabled: action.enabled } }).then(function () {
        if (window.EddyFrame) window.EddyFrame.invalidate(undefined, true);
        return { text: action.enabled ? 'A moldura está ligada.' : 'A moldura está desligada.' };
      });
    }
    if (action.type === 'radio') return playClientAudio(function () { return window.EddyAudio.playRadio(action.stationId); }, token);
    if (!['pause', 'resume', 'stop'].includes(action.type)) throw new Error('Esse comando de reprodução não está disponível.');
    if (action.type === 'stop') {
      if (window.EddyAudio) window.EddyAudio.stop('requested');
      return Promise.resolve({ text: 'A reprodução está parada.' });
    }
    if (!window.EddyAudio) throw new Error('Não há áudio para ' + (action.type === 'pause' ? 'pausar.' : 'retomar.'));
    if (action.type === 'resume') return playClientAudio(function () { return window.EddyAudio.resume(); }, token);
    var paused = window.EddyAudio.pause();
    return Promise.resolve({ text: paused.state === 'paused' ? 'A reprodução está em pausa.' : 'Não há áudio a tocar.' });
  }
  function noteActivity() { if (options && typeof options.onActivity === 'function') options.onActivity(); }
  function emergencyVisible() {
    var emergency = document.getElementById('emergencyLight');
    return emergency && !emergency.hidden;
  }
  function setPhase(next, label) {
    phase = next;
    elements.stage.dataset.state = next;
    var labels = { idle: 'Estou aqui.', listening: 'Estou a ouvir.', thinking: 'Um instante…', speaking: 'Eddy', error: 'Não consegui concluir.', disabled: 'Ainda estou a ser preparado.' };
    elements.state.textContent = label || labels[next] || labels.idle;
    elements.input.disabled = pending;
    elements.send.disabled = pending;
  }
  function resetMouth() {
    elements.mouth.setAttribute('d', 'M 79 124 L 141 124 Q 110 126 79 124 Z');
    elements.head.style.transform = '';
  }
  function tick(now) {
    if (!active) { frame = 0; return; }
    if (document.hidden) { frame = 0; return; }
    if (elements.stage.classList.contains('is-entering')) {
      frame = requestAnimationFrame(tick);
      return;
    }
    var elapsed = now - startedAt;
    if (now > nextBlink) { blinkUntil = now + 110; nextBlink = now + 3400 + Math.random() * 3600; }
    elements.stage.classList.toggle('is-blinking', now < blinkUntil);
    var speaking = phase === 'speaking';
    var openness = speaking ? playbackLevel : 0;
    if (externalVoice) {
      var index = Math.floor((now - externalVoice.start) / 40);
      openness = index < 0 ? 0 : externalVoice.levels[index] || 0;
      if (index >= externalVoice.levels.length) externalVoice = null;
    }
    var bottom = 124 + openness * 35;
    var mouthPath = 'M 79 124 L 141 124 Q 141 ' + bottom.toFixed(2) + ' 110 ' + bottom.toFixed(2) + ' Q 79 ' + bottom.toFixed(2) + ' 79 124 Z';
    if (elements.mouth.getAttribute('d') !== mouthPath) elements.mouth.setAttribute('d', mouthPath);
    if (!reducedMotion.matches) {
      var tilt = speaking ? Math.sin(elapsed / 620) * .65 : (phase === 'listening' ? -1.3 : Math.sin(elapsed / 2400) * .18);
      elements.head.style.transform = 'rotate(' + tilt.toFixed(3) + 'deg)';
    }
    frame = requestAnimationFrame(tick);
  }
  function startAnimation() {
    if (frame || !active || document.hidden) return;
    startedAt = performance.now(); nextBlink = startedAt + 2100;
    frame = requestAnimationFrame(tick);
  }
  function clearListeningTimer() { clearTimeout(listenTimer); listenTimer = null; }
  function forgetSession() { sessionId = ''; nativeCall('assistantSession', ''); }
  function canTranscribe() {
    var capabilities = ready.capabilities;
    return ready.ready && (Array.isArray(capabilities) ? capabilities.indexOf('transcription') !== -1 : capabilities && capabilities.transcription === true);
  }
  function voiceUnavailable() {
    clearListeningTimer();
    setPhase('disabled', 'Conversa por voz indisponível');
    elements.reply.textContent = 'Falta ligar a conta gratuita de IA. Os comandos escritos continuam disponíveis.';
  }
  function beginListening(delay) {
    clearListeningTimer();
    if (!active || quiet || preview || muted || !settingsEnabled || pending || emergencyVisible()) return;
    if (!canTranscribe()) { if (wallCleanStarted === null) voiceUnavailable(); return; }
    var token = generation;
    listenTimer = setTimeout(function () {
      listenTimer = null;
      if (token !== generation || !active || quiet || preview || muted || !settingsEnabled || pending || emergencyVisible() || document.body.dataset.sleep === 'true') return;
      if (!canTranscribe()) { voiceUnavailable(); return; }
      setPhase('listening'); nativeCall('assistantStartListening');
    }, delay || 0);
  }
  function sourceList(citations) {
    elements.sources.replaceChildren();
    (Array.isArray(citations) ? citations : []).slice(0, 4).forEach(function (citation) {
      if (!citation || typeof citation.url !== 'string') return;
      var url;
      try { url = new URL(citation.url); } catch (_) { return; }
      if (url.protocol !== 'https:' || url.username || url.password) return;
      var item = document.createElement('li');
      item.textContent = (typeof citation.title === 'string' && citation.title.trim() ? citation.title.trim().slice(0, 110) + ' · ' : '') + url.hostname;
      elements.sources.appendChild(item);
    });
    elements.sources.hidden = !elements.sources.childElementCount;
  }
  function presentReply(text, speechId) {
    questionRetries = /\?\s*[»”"')]*\s*$/.test(text.trim()) ? 2 : 0;
    var choice = text.trim().match(/(?:^|[.!?]\s+)(?:Preferes|Queres|Escolhes)\s+«([^»]+)»\s+ou\s+«([^»]+)»\?$/i);
    var yesNo = /(?:^|[.!?]\s+)(?:Queres|Preferes|Confirmas|Posso|Devo|Avanço|Continuo|Faço|Era|É|Estás|Tens|Gostavas)\b[^?]*\?$/i.test(text.trim()) && !/\bou\b/i.test(text.split(/[.!]\s+/).pop());
    wallAnswers = !quiet && !preview && !announcement && (choice ? [choice[1], choice[2]] : yesNo ? ['Sim', 'Não'] : null);
    elements.wallHint.hidden = !wallAnswers;
    elements.wallHint.textContent = wallAnswers ? '↖ ' + wallAnswers[0] + '     ↗ ' + wallAnswers[1] : '';
    elements.reply.textContent = text;
    setPhase('thinking', quiet || muted ? 'Resposta em texto' : 'A preparar a voz…');
    playbackLevel = 0;
    if (!quiet && !preview && !muted) {
      if (speechId && window.AndroidSync && typeof window.AndroidSync.assistantSpeakLive === 'function') nativeCall('assistantSpeakLive', text, speechId);
      else nativeCall('assistantSpeak', text);
    }
    else setPhase('idle', preview ? 'Pré-visualização silenciosa' : 'Estou aqui.');
  }
  function refreshStatus() {
    if (!options || typeof options.request !== 'function') return Promise.resolve(ready);
    return Promise.resolve().then(function () { return options.request('/api/assistant/status', { timeout: 10000 }); }).then(function (data) {
      var capabilities = data && data.capabilities;
      ready = { ready: !!(data && data.ready), capabilities: Array.isArray(capabilities) ? capabilities.slice() : capabilities && typeof capabilities === 'object' ? Object.assign({}, capabilities) : [], provider: data && typeof data.provider === 'string' ? data.provider : '' };
      return ready;
    }).catch(function () { ready = { ready: false, capabilities: [], provider: '' }; return ready; });
  }
  function build() {
    var stage = document.createElement('section');
    stage.id = 'assistantStage'; stage.hidden = true;
    stage.style.setProperty('--eddy-departure-duration', departureDuration + 'ms');
    stage.setAttribute('role', 'dialog'); stage.setAttribute('aria-modal', 'true'); stage.setAttribute('aria-label', 'Eddy');
    stage.tabIndex = -1;
    stage.innerHTML = window.EddyPortrait.markup() +
      '<div class="eddy-assistant-copy" aria-live="polite" aria-atomic="false"><p class="eddy-assistant-state"></p><p class="eddy-assistant-reply"></p><p class="eddy-wall-hint" hidden></p><p class="eddy-assistant-transcript" hidden></p><ul class="eddy-assistant-sources" hidden></ul></div>' +
      '<footer class="eddy-assistant-footer"><button class="eddy-assistant-write" type="button">Escrever</button><form class="eddy-assistant-form" hidden><input class="eddy-assistant-input" type="text" aria-label="Mensagem para o Eddy" autocomplete="off" maxlength="4000" placeholder="Diz-me o que precisas…"><button class="eddy-assistant-send" type="submit">Enviar</button></form><div class="eddy-assistant-confirmation" hidden><button type="button">Começar limpeza</button><button type="button">Cancelar</button></div><p class="eddy-assistant-note" hidden></p></footer>';
    document.body.appendChild(stage);
    var settingsPortrait = document.getElementById('eddySettingsPortrait');
    if (settingsPortrait) {
      var portrait = stage.firstElementChild.cloneNode(true);
      portrait.querySelector('.eddy-assistant-guides').remove();
      portrait.querySelector('.eddy-assistant-scan').remove();
      settingsPortrait.appendChild(portrait);
    }
    stage.addEventListener('animationend', function (event) {
      if (event.target === stage && event.animationName === 'eddy-power-off') hideStage();
    });
    elements = { stage: stage, state: stage.querySelector('.eddy-assistant-state'), reply: stage.querySelector('.eddy-assistant-reply'), transcript: stage.querySelector('.eddy-assistant-transcript'), sources: stage.querySelector('.eddy-assistant-sources'), mouth: stage.querySelector('.eddy-assistant-mouth'), head: stage.querySelector('.eddy-assistant-head'), write: stage.querySelector('.eddy-assistant-write'), form: stage.querySelector('form'), input: stage.querySelector('input'), send: stage.querySelector('.eddy-assistant-send'), note: stage.querySelector('.eddy-assistant-note') };
    elements.wallHint = stage.querySelector('.eddy-wall-hint');
    elements.confirmation = stage.querySelector('.eddy-assistant-confirmation');
    elements.confirmation.firstElementChild.addEventListener('click', confirmWallClean);
    elements.confirmation.lastElementChild.addEventListener('click', close);
    elements.write.addEventListener('click', function () {
      elements.form.hidden = !elements.form.hidden;
      elements.write.textContent = elements.form.hidden ? 'Escrever' : 'Fechar teclado';
      if (!elements.form.hidden) {
        clearListeningTimer();
        if (!quiet && !preview) nativeCall('assistantStop');
        elements.input.focus();
      }
      noteActivity();
    });
    elements.form.addEventListener('submit', function (event) {
      event.preventDefault(); var text = elements.input.value.trim();
      if (text) { elements.input.value = ''; elements.input.blur(); message(text); }
    });
    stage.addEventListener('pointerdown', noteActivity, { passive: true });
    document.addEventListener('keydown', function (event) {
      if (!active) return;
      if (event.key === 'Escape') { event.preventDefault(); close(); }
      else if (event.key === 'Tab') {
        var controls = Array.from(stage.querySelectorAll('button:not([disabled]), input:not([disabled])')).filter(function (node) { return !node.hidden && node.getClientRects().length; });
        if (!controls.length) { event.preventDefault(); return; }
        var first = controls[0], last = controls[controls.length - 1];
        if (event.shiftKey && (document.activeElement === first || document.activeElement === stage)) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden && !showingRoom) { close(); if (frame) cancelAnimationFrame(frame); frame = 0; }
      else startAnimation();
    });
    window.addEventListener('eddy:voice-transcript', function (event) { var data = event.detail; if (active && !quiet && !preview && settingsEnabled && !muted) message(typeof data === 'string' ? data : data && data.text, 'voice', data && data.audioTurn); });
    window.addEventListener('eddy:assistant-native', function (event) { handleNative(event.detail); });
    observer = new MutationObserver(function (records) {
      if (records.some(function (record) { return record.target === document.body || record.target.id === 'emergencyLight'; }) && (document.body.dataset.sleep === 'true' || emergencyVisible())) close();
    });
    observer.observe(document.body, { attributes: true, subtree: true, attributeFilter: ['hidden', 'data-sleep'] });
  }
  function mount(configuration) {
    if (options) return;
    options = configuration || {};
    build();
  }
  function open(configuration) {
    if (!options) return false;
    var request = configuration || {};
    if (emergencyVisible()) return false;
    if (active) close();
    if (exitTimer !== null) hideStage();
    if (typeof options.onWake === 'function' && options.onWake(request) === false) return false;
    if (document.body.dataset.sleep === 'true') return false;
    wallAnswers = null;
    elements.wallHint.hidden = true;
    active = true; quiet = request.silent === true || request.preview === true; preview = request.preview === true;
    announcement = request.announcement === true;
    if (!quiet && !preview) duckAudio(true);
    pending = false; generation++; previousFocus = document.activeElement;
    var token = generation;
    elements.stage.dataset.entrance = entrances[Math.floor(Math.random() * entrances.length)];
    elements.stage.hidden = false;
    elements.stage.inert = false;
    elements.stage.classList.add('is-present');
    if (!reducedMotion.matches) elements.stage.classList.add('is-entering');
    elements.stage.dataset.quiet = String(quiet);
    elements.stage.dataset.preview = String(preview);
    elements.stage.classList.remove('is-blinking');
    elements.reply.textContent = preview ? 'Chamaste?' : '';
    elements.transcript.hidden = true; elements.sources.hidden = true; elements.sources.replaceChildren();
    elements.form.hidden = true; elements.input.value = ''; elements.write.textContent = 'Escrever'; elements.write.hidden = preview || quiet || announcement;
    elements.note.hidden = !quiet; elements.note.textContent = quiet ? 'Pré-visualização · sem microfone e sem som' : '';
    playbackLevel = 0; resetMouth();
    setPhase('idle', quiet ? 'Pré-visualização silenciosa' : 'A ligar…');
    startAnimation(); noteActivity(); elements.stage.focus({ preventScroll: true });
    clearTimeout(enterTimer); enterTimer = setTimeout(function () { elements.stage.classList.remove('is-entering'); }, entranceDuration);
    if (!announcement) refreshStatus().then(function (status) {
      if (!active || generation !== token || quiet || preview || wallCleanStarted !== null || pending) return;
      if (muted || !settingsEnabled) setPhase('idle', muted ? 'Som e microfone em pausa' : 'Microfone desligado · podes escrever');
      else if (canTranscribe()) { if (request.alreadyListening) setPhase('listening'); else beginListening(200); }
      else voiceUnavailable();
    });
    return true;
  }
  function hideStage() {
    clearTimeout(exitTimer);
    exitTimer = null;
    elements.stage.hidden = true;
    elements.stage.classList.remove('is-present', 'is-entering', 'is-leaving', 'is-blinking');
    delete elements.stage.dataset.entrance;
    if (clearDeparturePose) clearDeparturePose();
    clearDeparturePose = null;
    window.dispatchEvent(new Event('eddy:assistant-stage-hidden'));
  }
  function preserveEntrancePose() {
    var stage = elements.stage;
    var panel = getComputedStyle(stage, '::before');
    var panelMatrix = new DOMMatrixReadOnly(panel.transform === 'none' ? undefined : panel.transform);
    var pieces = Array.from(stage.querySelectorAll('[data-stroke], .eddy-assistant-copy, .eddy-assistant-footer'));
    // Read every pose before writing styles, so interrupting the reveal cannot
    // jump to the fully assembled portrait or force a layout for each stroke.
    var poses = pieces.map(function (piece) {
      var style = getComputedStyle(piece);
      return [style.transform, style.opacity];
    });
    stage.style.setProperty('--release-panel-width', panelMatrix.a);
    stage.style.setProperty('--release-panel-height', panelMatrix.d);
    stage.style.setProperty('--release-panel-opacity', panel.opacity);
    pieces.forEach(function (piece, index) {
      piece.style.setProperty('--release-from', poses[index][0]);
      piece.style.setProperty('--release-opacity', poses[index][1]);
    });
    return function () {
      stage.style.removeProperty('--release-panel-width');
      stage.style.removeProperty('--release-panel-height');
      stage.style.removeProperty('--release-panel-opacity');
      pieces.forEach(function (piece) {
        piece.style.removeProperty('--release-from');
        piece.style.removeProperty('--release-opacity');
      });
    };
  }
  function close(automaticReminder) {
    ambientWait = false;
    showingRoom = false;
    externalVoice = null;
    delete document.body.dataset.eddyDemoBlackout;
    var immediate = reducedMotion.matches || document.hidden || document.body.dataset.sleep === 'true' || emergencyVisible();
    if (!active) {
      if (immediate && exitTimer !== null) hideStage();
      return;
    }
    if (!immediate && elements.stage.classList.contains('is-entering')) clearDeparturePose = preserveEntrancePose();
    var stoppedAudio = !quiet && !preview;
    var wasAnnouncement = announcement;
    announcement = false;
    active = false; pending = false; generation++;
    forgetSession();
    wallAnswers = null;
    elements.wallHint.hidden = true;
    clearWallClean();
    if (pendingMedia) { pendingMedia = null; if (window.EddyAudio) window.EddyAudio.stop('cancelled'); }
    duckAudio(false);
    if (messageController) messageController.abort();
    messageController = null;
    clearListeningTimer(); clearTimeout(enterTimer); clearTimeout(idleTimer); idleTimer = null;
    if (frame) cancelAnimationFrame(frame); frame = 0;
    if (stoppedAudio) nativeCall('assistantStop');
    elements.stage.inert = true;
    elements.stage.classList.remove('is-entering', 'is-blinking');
    elements.form.hidden = true; elements.input.blur(); resetMouth();
    if (immediate) hideStage();
    else {
      elements.stage.classList.add('is-leaving');
      exitTimer = setTimeout(hideStage, departureDuration + 150);
    }
    if (typeof options.onClose === 'function') options.onClose(automaticReminder === true, wasAnnouncement);
    if (previousFocus && document.contains(previousFocus) && typeof previousFocus.focus === 'function') previousFocus.focus({ preventScroll: true });
    previousFocus = null;
  }
  function clearWallClean() {
    wallCleanStarted = null;
    clearTimeout(wallCleanTimer);
    wallCleanTimer = null;
    elements.confirmation.hidden = true;
  }
  function wallClean() {
    if (!options || typeof options.cleanHome !== 'function' || document.hidden || emergencyVisible() || pending) return;
    if (wallCleanStarted !== null) {
      var elapsed = performance.now() - wallCleanStarted;
      if (elapsed < 20000) return;
      close();
    }
    if (!open()) return;
    wallCleanStarted = performance.now();
    elements.confirmation.hidden = false;
    elements.write.hidden = true;
    var token = generation;
    wallCleanTimer = setTimeout(function () { if (token === generation) close(); }, 20000);
    presentReply('O Rocky vai aspirar a casa toda e lavar a seguir. Posso começar?');
    return true;
  }
  function confirmWallClean() {
    if (wallCleanStarted === null || !active || document.hidden || emergencyVisible()) return;
    if (performance.now() - wallCleanStarted >= 20000) { close(); return; }
    clearWallClean();
    clearListeningTimer();
    clearTimeout(idleTimer); idleTimer = null;
    nativeCall('assistantStop');
    pending = true;
    var token = generation;
    elements.reply.textContent = 'A enviar o pedido ao Rocky…';
    setPhase('thinking');
    Promise.resolve().then(function () { return options.cleanHome(); }).then(function (result) {
      if (window.EddyJobFeedback && result) window.EddyJobFeedback.track([{ name: 'clean_rooms', ok: result.ok, jobId: result.jobId }]);
      if (generation !== token) return;
      pending = false;
      presentReply('Pedido enviado. O Rocky vai aspirar primeiro e lavar a seguir.');
    }).catch(function (error) {
      if (generation !== token) return;
      pending = false;
      presentReply(error.message || 'Não consegui enviar o pedido ao Rocky.');
    });
  }
  function answerWall(left) {
    if (!active || pending || quiet || preview || announcement) return false;
    if (wallCleanStarted !== null) {
      if (left) {
        if (phase === 'speaking' || performance.now() - wallCleanStarted < 1000) return true;
        confirmWallClean();
      } else close();
      return true;
    }
    if (!wallAnswers) return false;
    var answer = wallAnswers[left ? 0 : 1];
    nativeCall('assistantStop');
    message(answer, 'wall');
    return true;
  }
  function waitingForWallAnswer() {
    return active && (wallCleanStarted !== null || Boolean(wallAnswers));
  }
  function endIntent(value) {
    var line = value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[.!?,;:]+/g, ' ').replace(/[-–—]/g, ' ').replace(/\s+/g, ' ').trim();
    // An exact user command, never quoted or reported speech, owns dismissal.
    line = line.replace(/^(?:(?:hey+|hei+|ola) edd(?:y|ie)|edd(?:y|ie)(?: teddy)?)\s+/, '')
      .replace(/^(?:por favor |podes |podias )/, '').replace(/ (?:por favor|sff|se faz favor)$/, '').trim();
    if (/^(?:desliga|desligar|desativa|desactivar|desativar|desactiva) (?:o |o teu |teu )?microfone$/.test(line)) return 'microphone';
    if (/^(?:desliga te|desligar te|desligate|fecha(?: te)?|fechar|fecha a conversa|fecha o assistente|encerra(?: a conversa)?|encerrar|sai|sair|adeus|ate logo|obrigad[oa](?: eddy)?)$/.test(line)) return 'conversation';
    return null;
  }
  function message(value, source, audioTurn) {
    var text = typeof value === 'string' ? value.trim().slice(0, 4000) : '';
    if (!active || quiet || preview || announcement || !text || source === 'voice' && (!settingsEnabled || muted)) return Promise.resolve(null);
    var end = endIntent(text);
    if (end) {
      if (window.EddyJobFeedback) window.EddyJobFeedback.cancel();
      forgetSession(); close();
      if (end === 'microphone') {
        settingsEnabled = false;
        nativeCall(window.AndroidSync && typeof window.AndroidSync.assistantSetMicrophoneEnabled === 'function' ? 'assistantSetMicrophoneEnabled' : 'assistantSetEnabled', false);
      }
      return Promise.resolve(null);
    }
    if (wallCleanStarted !== null) {
      var answer = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[.!?,]/g, '').trim();
      if (/^(?:sim(?: podes comecar)?|confirmo|confirmar|podes comecar|comeca|avanca)$/.test(answer)) confirmWallClean();
      else if (/^(?:nao|cancela|cancelar)$/.test(answer)) close();
      else beginListening(350);
      return Promise.resolve(null);
    }
    if (pending) return Promise.resolve(null);
    wallAnswers = null;
    elements.wallHint.hidden = true;
    ambientWait = false;
    clearListeningTimer(); clearTimeout(idleTimer); idleTimer = null; noteActivity(); pending = true;
    var requestController = new AbortController();
    messageController = requestController;
    var token = generation;
    elements.transcript.textContent = text; elements.transcript.hidden = false;
    elements.reply.textContent = ''; elements.sources.hidden = true;
    setPhase('thinking');
    return Promise.resolve().then(function () {
      if (!active || generation !== token || requestController.signal.aborted) return null;
      return options.request('/api/assistant/message', { method: 'POST', body: { text: text, audioTurn: audioTurn, sessionId: sessionId || undefined, source: source === 'voice' ? 'voice' : 'text' }, timeout: 60000, signal: requestController.signal });
    }).then(function (reply) {
      if (!active || token !== generation) return null;
      if (reply && reply.dismiss === true) {
        pending = false;
        if (reply.waitMs === 5000) {
          ambientWait = true;
          beginListening(0);
          idleTimer = setTimeout(function () { if (ambientWait && active && token === generation) close(); }, 5000);
        } else if (questionRetries > 0) { questionRetries--; beginListening(300); }
        else { forgetSession(); close(); }
        return null;
      }
      if (!reply || typeof reply.text !== 'string' || !reply.text.trim()) throw new Error('O Eddy não devolveu uma resposta.');
      if (typeof reply.sessionId === 'string') {
        sessionId = reply.sessionId.slice(0, 256); nativeCall('assistantSession', sessionId);
      }
      if (window.EddyJobFeedback) window.EddyJobFeedback.track(reply.actions);
      sourceList(/\b(fontes?|links?|refer[eê]ncias?|onde (?:viste|leste)|de onde (?:tiraste|vem))\b/i.test(text) ? reply.citations : []);
      return Promise.resolve(reply.clientAction ? clientAction(reply.clientAction, token) : { text: reply.text.trim().slice(0, 12000) }).then(function (result) {
        if (!result || result.closed || !active || token !== generation) return null;
        pending = false;
        presentReply(result.text, reply.speechId);
        return reply;
      });
    }).catch(function (error) {
      if (!active || token !== generation) return null;
      if (error && error.status === 410) {
        forgetSession();
        pending = false;
        presentReply('A conversa anterior terminou. Repete o pedido, por favor.');
        return null;
      }
      pending = false; setPhase('error');
      elements.reply.textContent = error && typeof error.message === 'string' ? error.message.slice(0, 500) : 'Não consegui responder. Volta a tentar.';
      return null;
    }).finally(function () { if (messageController === requestController) messageController = null; });
  }
  function handleNative(event) {
    var data = typeof event === 'string' ? { state: event } : event || {};
    var type = data.type || '';
    if (type === 'settings') {
      if (typeof data.microphoneEnabled === 'boolean') settingsEnabled = data.microphoneEnabled;
      else if (typeof data.enabled === 'boolean') settingsEnabled = data.enabled;
      if (typeof data.muted === 'boolean') muted = data.muted;
      if (active && (muted || !settingsEnabled)) { clearListeningTimer(); setPhase('idle', muted ? 'Som e microfone em pausa' : 'Microfone desligado · podes escrever'); }
      return;
    }
    var state = type === 'wake' ? 'wake' : type === 'speaking_interrupted' ? 'speaking_interrupted' : type === 'speaking_end' || type === 'speech_end' ? 'speech_end' : type === 'error' ? 'error' : data.state || type;
    if (state === 'wake') {
      if (!settingsEnabled || muted) return;
      if (!active) open({ silent: data.silent === true, preview: data.preview === true, alreadyListening: data.state === 'listening' });
      if (active && !quiet && !preview && canTranscribe() && data.state === 'listening') setPhase('listening');
      return;
    }
    if (!active && type === 'state' && state === 'speaking') open({ announcement: true });
    if (!active) return;
    if (ambientWait && (type === 'speech_detected' || state === 'thinking')) {
      ambientWait = false;
      clearTimeout(idleTimer); idleTimer = null;
    }
    if (type === 'speech_level') {
      playbackLevel = Math.max(0, Math.min(1, Number(data.level) || 0));
      return;
    }
    if (type === 'state' && state === 'speaking') { setPhase('speaking'); return; }
    if (type === 'error' && data.state === 'speech') {
      playbackLevel = 0;
      resetMouth();
      if (announcement) { close(); return; }
      setPhase('error', 'Voz indisponível · resposta no ecrã');
      if (questionRetries > 0) beginListening(300);
      return;
    }
    if (announcement) {
      if (type === 'announcement_end' || state === 'speech_end') {
        clearTimeout(idleTimer);
        setPhase('idle', 'Eddy');
        idleTimer = setTimeout(close, 900);
      }
      return;
    }
    if (state === 'transcript') { if (!quiet && !preview && settingsEnabled && !muted) message(data.text || data.message, 'voice'); return; }
    if (state === 'speaking_interrupted') { clearListeningTimer(); clearTimeout(idleTimer); idleTimer = null; playbackLevel = 0; resetMouth(); setPhase('listening'); duckAudio(true); return; }
    if (state === 'speech_end') { if (showingRoom) { playbackLevel = 0; resetMouth(); setPhase('idle'); return; } if (phase === 'listening') return; playbackLevel = 0; resetMouth();
      if (questionRetries > 0 || wallCleanStarted !== null) { setPhase('idle'); beginListening(300); }
      else { forgetSession(); close(); }
      return; }
    if (state === 'idle' && !pending) {
      if (listenTimer !== null) return;
      if (questionRetries > 0 && phase === 'listening' && settingsEnabled && !muted && canTranscribe()) {
        questionRetries--;
        beginListening(300);
        return;
      }
      setPhase('idle', typeof data.message === 'string' ? data.message.slice(0, 150) : undefined);
      if (wallCleanStarted !== null) return;
      clearTimeout(idleTimer);
      var token = generation;
      idleTimer = setTimeout(function () { if (active && generation === token && !pending && phase === 'idle') close(); }, 2000);
      return;
    }
    if (['listening', 'thinking', 'speaking', 'error', 'disabled'].indexOf(state) !== -1) {
      if (state !== 'speaking') playbackLevel = 0;
      setPhase(state, typeof data.message === 'string' ? data.message.slice(0, 150) : undefined);
    }
  }
  function roomDemoLine(event) {
    if (emergencyVisible()) return;
    if (event.type === 'room-demo-end') {
      if (active && showingRoom) close();
      return;
    }
    if (event.type === 'room-demo-start') {
      if (!active && open({ announcement: true })) {
        announcement = false;
        showingRoom = true;
        elements.reply.textContent = 'Demonstração da sala';
      }
      return;
    }
    if (!active || !showingRoom) return;
    if (event.type === 'room-demo-blackout' || event.type === 'room-demo-reveal') {
      if (event.type === 'room-demo-blackout') document.body.dataset.eddyDemoBlackout = 'true';
      else delete document.body.dataset.eddyDemoBlackout;
      return;
    }
    noteActivity();
    elements.reply.textContent = event.text;
    externalVoice = null;
    if (Array.isArray(event.levels)) {
      externalVoice = { start: performance.now() + (event.external ? 0 : 1150), levels: event.levels };
      setPhase('speaking');
    } else if (!event.external && !muted) nativeCall('assistantSpeak', event.text);
  }
  function waterReminder(text) {
    if (active || !open({ preview: true })) return false;
    elements.note.hidden = true;
    elements.reply.textContent = text;
    var token = generation;
    nativeCall('assistantWaterReminder', text);
    setTimeout(function () { if (active && generation === token) close(true); }, 9000);
    return true;
  }
  function announceRocky(text, label, speechMethod) {
    if (!open({ announcement: true })) return;
    elements.reply.textContent = text;
    setPhase(muted ? 'idle' : 'thinking', label || 'Rocky');
    if (!muted) nativeCall(speechMethod || 'assistantAnnounce', text);
    idleTimer = setTimeout(close, speechMethod && !muted ? 45000 : 6500);
  }
  window.EddyAssistant = { mount: mount, open: open, close: close, wallClean: wallClean, answerWall: answerWall, waitingForWallAnswer: waitingForWallAnswer, waterReminder: waterReminder, announceRocky: announceRocky, roomDemoLine: roomDemoLine, handleNative: handleNative, message: message, isOpen: function () { return active; }, refreshStatus: refreshStatus, getStatus: function () { return { ready: ready.ready, provider: ready.provider, capabilities: Array.isArray(ready.capabilities) ? ready.capabilities.slice() : Object.assign({}, ready.capabilities) }; } };
})();
