(() => {
  const button = document.getElementById('startEddyCall');
  const phone = Boolean(button);
  const mobile = window.EddyMobile;
  const tablet = window.AndroidSync;
  if (phone ? mobile?.molduraOnly?.() !== true : !tablet) return;

  const overlay = document.createElement('dialog');
  overlay.className = phone ? 'eddy-call eddy-call-phone' : 'eddy-call';
  overlay.setAttribute('aria-label', 'Videochamada Eddy');
  overlay.innerHTML = '<video class="eddy-call-remote" autoplay muted playsinline></video>' +
    '<video class="eddy-call-local" autoplay muted playsinline></video>' +
    '<div class="eddy-call-loader" role="status"><i aria-hidden="true"></i><strong>A ligar ao EDDY…</strong></div><div class="eddy-call-actions">' +
    '<button type="button" aria-pressed="false">Silenciar</button>' +
    '<button type="button">Desligar</button></div>';
  document.body.append(overlay);
  const [remote, local] = overlay.querySelectorAll('video');
  const [mute, hangup] = overlay.querySelectorAll('button');
  let active;
  let polling = false;

  async function exchange(message) {
    const headers = { 'Content-Type': 'application/json' };
    if (phone) {
      headers.Authorization = mobile.authorization();
      headers['X-Eddy-Client'] = 'android';
      headers['X-Eddy-Tunnel-Key'] = mobile.tunnelHeader();
      headers['X-Eddy-Tablet-Key'] = mobile.tabletViewerKey();
    }
    const response = await fetch(phone ? '/api/eddy-call' : '/api/assistant/call-tablet', {
      method: 'POST', headers, body: JSON.stringify(message), signal: AbortSignal.timeout(4500)
    });
    if (!response.ok) {
      const details = await response.text();
      let message;
      try { message = JSON.parse(details).error; } catch { message = details; }
      throw new Error((message || 'Chamada indisponível') + ' (' + response.status + ')');
    }
    return response.json();
  }

  function end(notify = true) {
    const call = active;
    if (!call) return false;
    active = null;
    clearTimeout(call.deadline);
    clearTimeout(call.announcementDeadline);
    call.peer?.close();
    call.stream?.getTracks().forEach(track => track.stop());
    local.srcObject = remote.srcObject = null;
    remote.muted = true;
    if (overlay.open) overlay.close();
    if (phone) {
      mobile.callAudioActive?.(false);
      mobile.tabletViewerFullscreen?.(false);
    }
    else {
      tablet.videoCallActive?.(false);
      window.dispatchEvent(new Event('eddy:call-visibility'));
    }
    if (notify && call.id) exchange({ action: 'end', id: call.id }).catch(() => {});
    return true;
  }

  function failure(reason) {
    end();
    if (phone) window.alert(reason || 'A chamada não conseguiu ligar. Verifica se os aparelhos estão na mesma rede.');
  }

  async function connect(call) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: { facingMode: 'user', width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 24 } }
    });
    if (active !== call) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    call.stream = stream;
    local.srcObject = stream;
    const relayPort = mobile?.callRelayPort?.();
    const requiresRelay = phone ? relayPort > 0 : call.relayed;
    const relay = requiresRelay ? await exchange({ action: 'relay' }) : {};
    if (active !== call) return;
    if (requiresRelay && !relay.credential) throw new Error('O encaminhamento privado está indisponível.');
    call.relayed = requiresRelay;
    const host = phone ? '127.0.0.1:' + relayPort : relay.address + ':3478';
    const peer = new RTCPeerConnection(requiresRelay ? {
      iceTransportPolicy: 'relay',
      iceServers: [{ urls: 'turn:' + host + '?transport=tcp', username: relay.username, credential: relay.credential }]
    } : { iceServers: [] });
    call.peer = peer;
    if (!phone) stream.getAudioTracks().forEach(track => { track.enabled = false; });
    stream.getTracks().forEach(track => peer.addTrack(track, stream));
    peer.ontrack = event => {
      if (active === call && event.streams[0]) remote.srcObject = event.streams[0];
    };
    peer.onconnectionstatechange = () => {
      if (active !== call) return;
      if (peer.connectionState === 'connected') {
        if (phone) mobile.callAudioActive?.(true);
        poll();
      } else if (peer.connectionState === 'failed') failure();
    };
    if (!phone) await peer.setRemoteDescription({ type: 'offer', sdp: call.offer });
    await peer.setLocalDescription(phone ? await peer.createOffer() : await peer.createAnswer());
    if (peer.iceGatheringState !== 'complete') await new Promise(resolve => {
      const finish = () => {
        peer.removeEventListener('icegatheringstatechange', check);
        clearTimeout(timer);
        resolve();
      };
      const check = () => { if (peer.iceGatheringState === 'complete') finish(); };
      const timer = setTimeout(finish, requiresRelay ? 7000 : 2500);
      peer.addEventListener('icegatheringstatechange', check);
      check();
    });
    if (active !== call) return;
    if (requiresRelay && !peer.localDescription.sdp.includes(' typ relay')) {
      throw new Error('O vídeo não conseguiu chegar ao encaminhamento privado.');
    }
    const reply = await exchange({
      action: phone ? 'offer' : 'answer', id: call.id, name: call.name, relayed: call.relayed, sdp: peer.localDescription.sdp
    });
    if (active !== call) {
      if (reply.id) exchange({ action: 'end', id: reply.id }).catch(() => {});
      return;
    }
    if (!reply.id) throw new Error('A chamada terminou.');
    call.id = reply.id;
  }

  function launchMedia(call) {
    if (call.connecting) return;
    call.connecting = true;
    connect(call).catch(error => {
      if (active === call) failure('Não foi possível iniciar a chamada. ' + (error.message || error.name));
    });
  }

  function start(call) {
    active = call;
    overlay.classList.remove('eddy-call-ready');
    delete overlay.dataset.audioReady;
    mute.textContent = 'Silenciar';
    mute.setAttribute('aria-pressed', 'false');
    call.deadline = setTimeout(failure, 35000);
    if (phone) {
      overlay.showModal();
      mobile.callAudioActive?.(true);
      mobile.tabletViewerFullscreen?.(true);
      call.relayed = mobile.callRelayPort?.() > 0;
      exchange({ action: 'invite', name: call.name, relayed: call.relayed }).then(result => {
        if (active !== call) {
          if (result.id) exchange({ action: 'end', id: result.id }).catch(() => {});
          return;
        }
        call.id = result.id;
        launchMedia(call);
      }).catch(error => { if (active === call) failure(error.message); });
    } else {
      window.dispatchEvent(new Event('eddy:call-visibility'));
      tablet.videoCallActive?.(true);
      call.announced = false;
      call.announcementDeadline = setTimeout(() => {
        call.announced = true;
        if (call.offer) launchMedia(call);
      }, 18000);
      window.EddyAssistant?.open({ announcement: true });
      tablet.announceVideoCall?.(call.id, call.name);
      if (call.offer && call.announced) launchMedia(call);
    }
  }

  function showCall(call) {
    clearTimeout(call.deadline);
    overlay.classList.add('eddy-call-ready');
    if (!overlay.open) overlay.showModal();
    if (!overlay.dataset.audioReady) {
      overlay.dataset.audioReady = '1';
      remote.muted = false;
      if (!phone) call.stream.getAudioTracks().forEach(track => { track.enabled = true; });
    }
  }

  async function poll() {
    if (polling || (phone && !active?.id)) return;
    polling = true;
    const call = active;
    try {
      const ready = Boolean(call?.peer?.connectionState === 'connected' &&
        remote.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && remote.videoWidth &&
        local.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && (phone || call.announced));
      const result = await exchange({ action: 'poll', id: call?.id, ready });
      if (call !== active) return;
      if (!call && result.id) start(result);
      else if (call && !result.id) end(false);
      else if (call) {
        if (phone && call.peer && result.answer && !call.peer.remoteDescription) {
          await call.peer.setRemoteDescription({ type: 'answer', sdp: result.answer });
        } else if (!phone && result.offer && !call.connecting) {
          call.offer = result.offer;
          if (call.announced) launchMedia(call);
        }
        if (ready && result.ready) showCall(call);
      }
    } catch { /* A transient loss is handled by the call leases. */ }
    finally { polling = false; }
  }

  window.addEventListener('eddy:call-announced', event => {
    if (active?.id !== event.detail) return;
    clearTimeout(active.announcementDeadline);
    active.announced = true;
    if (active.offer) launchMedia(active);
    poll();
  });
  window.addEventListener('eddy:call-signal', poll);
  mute.addEventListener('click', () => {
    const tracks = active?.stream?.getAudioTracks();
    if (!tracks?.length) return;
    const muted = tracks[0].enabled;
    tracks.forEach(track => { track.enabled = !muted; });
    mute.setAttribute('aria-pressed', String(muted));
    mute.textContent = muted ? 'Ativar microfone' : 'Silenciar';
  });
  hangup.addEventListener('click', () => end());
  overlay.addEventListener('cancel', event => { event.preventDefault(); end(); });
  window.addEventListener('pagehide', () => end());
  window.EddyEndCall = () => end();
  window.EddyCallInProgress = () => Boolean(active);
  if (phone) {
    document.addEventListener('visibilitychange', () => { if (document.hidden && active?.id) end(); });
    const closeOverlay = window.EddyCloseOverlay;
    button.hidden = !mobile.tabletViewerKey() || typeof mobile.deviceName !== 'function';
    const confirmation = document.createElement('dialog');
    confirmation.className = 'eddy-call-confirm';
    confirmation.setAttribute('aria-labelledby', 'eddyCallTitle');
    document.body.append(confirmation);
    function warmAnnouncement(name) {
      if (name && !button.hidden) exchange({ action: 'prepare-announcement', name }).catch(() => {});
    }
    function showNameSetup() {
      if (confirmation.open) return;
      confirmation.innerHTML = '<form method="dialog"><h2 id="eddyCallTitle">Nome deste dispositivo</h2>' +
        '<label>Como te chamas?<input name="caller" required maxlength="40" autocomplete="given-name"></label>' +
        '<div><button type="submit">Guardar</button></div></form>';
      confirmation.querySelector('form').addEventListener('submit', event => {
        event.preventDefault();
        const name = mobile.setInitialDeviceName?.(event.currentTarget.elements.caller.value);
        if (name) {
          confirmation.close();
          warmAnnouncement(name);
        }
      });
      window.addEddyPopupClose?.(confirmation);
      confirmation.showModal();
    }
    function confirmCall(name) {
      confirmation.innerHTML = '<form method="dialog"><h2 id="eddyCallTitle">Iniciar videochamada com EDDY?</h2>' +
        '<div><button value="cancel">Cancelar</button><button value="connect">Ligar</button></div></form>';
      confirmation.returnValue = '';
      confirmation.addEventListener('close', () => {
        if (confirmation.returnValue === 'connect' && !active) start({ name });
      }, { once: true });
      window.addEddyPopupClose?.(confirmation);
      confirmation.showModal();
    }
    window.EddyCloseOverlay = () => {
      if (confirmation.open) { confirmation.close(); return true; }
      return end() || closeOverlay?.();
    };
    button.addEventListener('click', () => {
      if (active || confirmation.open) return;
      const name = mobile.deviceName?.();
      if (name) confirmCall(name);
      else showNameSetup();
    });
    if (typeof mobile.deviceName === 'function') {
      const name = mobile.deviceName();
      if (name) warmAnnouncement(name);
      else showNameSetup();
    }
  }
  setInterval(poll, phone ? 650 : 1000);
})();
