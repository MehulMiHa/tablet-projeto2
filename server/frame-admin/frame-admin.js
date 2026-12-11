'use strict';

const byId = id => document.getElementById(id);
const photoId = /^[a-f0-9]{32}$/;
const views = {
  photos: { panel: 'photoView', picker: 'filePicker', add: 'addPhotos', placeholder: 'photoPlaceholder', path: '/api/frame', itemPath: '/api/frame/photos', list: 'photos', nameHeader: 'X-Photo-Name', data: null, busy: false },
  family: { panel: 'familyView', picker: 'familyPicker', add: 'addFiles', placeholder: 'familyPlaceholder', path: '/api/family', itemPath: '/api/family/files', list: 'files', nameHeader: 'X-File-Name', data: null, busy: false }
};
const dialog = byId('preview');
const previewImage = byId('previewImage');
const previewMotion = byId('previewMotion');
const previewText = byId('previewText');
const previewDownload = byId('downloadItem');
const units = ['B', 'KB', 'MB', 'GB'];
const decimal = new Intl.NumberFormat('pt-PT', { maximumFractionDigits: 1 });
const dates = new Intl.DateTimeFormat('pt-PT', { day: 'numeric', month: 'short', year: 'numeric' });
const safeImages = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif']);
const safeText = new Set(['text/plain', 'text/csv', 'text/markdown', 'application/json']);
const maxSourceBytes = 32 * 1024 * 1024;
const previewTextBytes = 512 * 1024;
const previewImageBytes = 16 * 1024 * 1024;
let role = '';
let active = 'photos';
let mutation = false;
let frameSaving = false;
let framePoll = null;
let serverOffset = 0;
let connectionPending = false;
let selection = null;
let previewController = null;
let previewUrl = null;
let dismissNotice = 0;
let familyParent = null;
let familyGeneration = 0;
let moveGeneration = 0;
let moveParent = null;
let nameMode = '';
let uploadRequest = null;
let uploadCancelled = false;
let folderUploadActive = false;
let frameMutationRevision = 0;
let selectingPhotos = false;
const selectedPhotos = new Set();
const actionConfirm = byId('actionConfirm');
let pendingConfirmation = null;
const mediaVideo = byId('previewVideo');
const mediaAudio = byId('previewAudio');

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#icon-' + name);
  svg.append(use);
  return svg;
}

function prettySize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return decimal.format(bytes) + ' ' + units[index];
}

function prettyDate(value) {
  const stamp = new Date(value);
  return Number.isNaN(stamp.getTime()) ? '' : dates.format(stamp);
}

function setNetwork(status) {
  document.body.dataset.network = status;
  const labels = { connecting: 'A ligar…', online: 'Ligado ao tablet', offline: 'Sem ligação' };
  const element = byId('connectionStatus');
  if (element.textContent !== labels[status]) element.textContent = labels[status];
}

async function request(path, options = {}) {
  const { timeout = 15000, ...fetchOptions } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const headers = new Headers(fetchOptions.headers);
    if (typeof window.EddyMobile?.authorization === 'function') headers.set('Authorization', window.EddyMobile.authorization());
    if (typeof window.EddyMobile?.tunnelHeader === 'function') headers.set('X-Eddy-Tunnel-Key', window.EddyMobile.tunnelHeader());
    if (fetchOptions.method && window.EddyMobile) headers.set('X-Eddy-Client', 'android');
    const response = await fetch(path, {
      ...fetchOptions, headers, cache: 'no-store', credentials: 'same-origin', signal: controller.signal
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 401) throw new Error('Volta a iniciar sessão para aceder ao Eddy.');
      const detail = data && (data.message || data.error);
      throw new Error(typeof detail === 'string' ? detail : 'O tablet não aceitou o pedido.');
    }
    if (!data || typeof data !== 'object') throw new Error('A resposta do tablet está incompleta.');
    setNetwork('online');
    return data;
  } catch (error) {
    if (error.name === 'AbortError') {
      setNetwork('offline');
      throw new Error('A ligação demorou demasiado. Atualiza a lista antes de repetir.');
    }
    if (error instanceof TypeError) {
      setNetwork('offline');
      throw new Error('Perdeu-se a ligação ao tablet. Confirma o Tailscale e tenta novamente.');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function notice(message, tone = 'info', failures = []) {
  clearTimeout(dismissNotice);
  const box = byId('notice');
  const files = byId('noticeFiles');
  box.hidden = !message;
  box.dataset.tone = tone;
  byId('noticeMessage').textContent = message;
  files.replaceChildren();
  files.hidden = !failures.length;
  for (const failure of failures) {
    const row = document.createElement('li');
    row.textContent = failure;
    files.append(row);
  }
  if (message && tone !== 'error') dismissNotice = setTimeout(() => { box.hidden = true; }, 4500);
}

function progress(message, position, total) {
  const meter = byId('transferProgress');
  const box = byId('transfer');
  box.hidden = !message;
  byId('transferTitle').textContent = message;
  meter.max = Math.max(1, total || 0);
  meter.value = position || 0;
}

function updateControls() {
  byId('frameToggle').disabled = mutation || frameSaving || views.photos.busy || !views.photos.data;
  byId('frameDuration').disabled = mutation || frameSaving || views.photos.busy || !views.photos.data;
  for (const [name, view] of Object.entries(views)) {
    byId(view.add).disabled = mutation || !view.data;
    const reload = document.querySelector('[data-reload="' + name + '"]');
    reload.disabled = mutation || view.busy || connectionPending;
  }
  byId('removeItem').disabled = mutation;
  byId('confirmRemove').disabled = mutation;
  byId('newFolder').disabled = mutation || !views.family.data;
  byId('uploadFolder').disabled = mutation || !views.family.data;
  byId('saveName').disabled = mutation;
  byId('renameItem').disabled = mutation;
  byId('moveItem').disabled = mutation;
  byId('finishSelectingPhotos').disabled = mutation;
  byId('deleteSelectedPhotos').disabled = mutation || !selectedPhotos.size;
  byId('sendSelectedPhotos').disabled = mutation || !selectedPhotos.size;
}

function goodItems(data, view) {
  if (!Array.isArray(data[view.list])) throw new Error('A resposta do tablet está incompleta.');
  return data[view.list].filter(item => item && photoId.test(item.id) && typeof item.name === 'string' && item.url === view.itemPath + '/' + item.id);
}

function accept(name, data) {
  const view = views[name];
  view.data = { ...data, [view.list]: goodItems(data, view) };
  if (name === 'family') view.data.folders = Array.isArray(data.folders) ? data.folders.filter(item => photoId.test(item.id) && typeof item.name === 'string' && item.url === '/api/family/folders/' + item.id) : [];
  render(name);
}

function setPlaceholder(name, text) {
  const node = byId(views[name].placeholder);
  node.hidden = !text;
  node.textContent = text;
}

function count(label, singular, plural, size) {
  const element = byId(label);
  element.textContent = size + ' ' + (size === 1 ? singular : plural);
  element.hidden = false;
}

function renderPhotos() {
  const data = views.photos.data;
  if (!data) return;
  renderTabletBattery(data.battery);
  byId('frameStatus').textContent = data.enabled ? 'Moldura ligada no tablet' : 'Moldura desligada no tablet';
  renderFrameControl();
  count('photoCount', 'foto', 'fotos', data.photos.length);
  const knownPhotos = new Set(data.photos.map(photo => photo.id));
  for (const id of selectedPhotos) if (!knownPhotos.has(id)) selectedPhotos.delete(id);
  if (!data.photos.length) selectingPhotos = false;
  renderPhotoSelection();
  setPlaceholder('photos', data.photos.length ? '' : 'Adiciona as primeiras fotos para a moldura.');
  const fragment = document.createDocumentFragment();
  for (const photo of data.photos.slice().reverse()) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    const img = document.createElement('img');
    const label = document.createElement('span');
    button.className = 'photo';
    button.type = 'button';
    button.dataset.photoId = photo.id;
    let pressTimer;
    let origin;
    let held = false;
    const clearPress = () => { clearTimeout(pressTimer); origin = undefined; };
    if (document.body.classList.contains('eddy-mobile-photos')) {
      button.addEventListener('contextmenu', event => event.preventDefault());
      button.addEventListener('pointerdown', event => {
        clearPress();
        held = false;
        if (!event.isPrimary || event.button !== 0 || mutation || selectingPhotos) return;
        origin = [event.clientX, event.clientY];
        pressTimer = setTimeout(() => {
          if (!button.isConnected || mutation) return;
          held = true;
          beginPhotoSelection(photo.id);
        }, 550);
      });
      button.addEventListener('pointermove', event => {
        if (origin && Math.hypot(event.clientX - origin[0], event.clientY - origin[1]) > 12) clearPress();
      });
      ['pointerup', 'pointercancel', 'pointerleave'].forEach(type => button.addEventListener(type, clearPress));
      button.addEventListener('keydown', event => {
        if (!mutation && !selectingPhotos && event.shiftKey && event.code === 'Space') {
          event.preventDefault();
          beginPhotoSelection(photo.id);
        }
      });
    }
    button.addEventListener('click', () => {
      if (held) { held = false; return; }
      if (!selectingPhotos) { openDetail('photos', photo); return; }
      if (mutation) return;
      if (selectedPhotos.has(photo.id)) selectedPhotos.delete(photo.id);
      else selectedPhotos.add(photo.id);
      button.setAttribute('aria-pressed', String(selectedPhotos.has(photo.id)));
      renderPhotoSelection();
    });
    if (selectingPhotos) button.setAttribute('aria-pressed', String(selectedPhotos.has(photo.id)));
    img.className = 'photo-image';
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = photo.url;
    label.className = 'photo-name';
    label.textContent = photo.name;
    button.append(img, label);
    if (photo.motion === true) {
      const badge = document.createElement('span');
      badge.className = 'photo-motion-badge';
      badge.setAttribute('role', 'img');
      badge.setAttribute('aria-label', 'Foto em movimento');
      badge.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="13" cy="12" r="7"/><path d="m12 9 4 3-4 3zM2 9h3m-4 6h4"/></svg>';
      button.append(badge);
    }
    item.append(button);
    fragment.append(item);
  }
  byId('albumGrid').replaceChildren(fragment);
}

function renderTabletBattery(data) {
  if (!document.body.classList.contains('eddy-mobile-photos')) return;
  const percent = data?.percent;
  const battery = byId('tabletBattery');
  battery.hidden = !Number.isInteger(percent);
  if (battery.hidden) return;
  const level = Math.max(0, Math.min(100, percent));
  battery.style.setProperty('--battery-level', level + '%');
  battery.classList.toggle('charging', Boolean(data.charging));
  battery.querySelector('.battery-number').textContent = level;
  battery.setAttribute('aria-label', 'Bateria do tablet: ' + level + '%' + (data.charging ? ', a carregar' : ''));
}

function renderPhotoSelection() {
  byId('finishSelectingPhotos').hidden = !selectingPhotos;
  byId('photoSelection').hidden = !selectingPhotos;
  byId('selectedPhotoCount').textContent = selectedPhotos.size === 1 ? '1 foto selecionada' : selectedPhotos.size + ' fotos selecionadas';
  byId('deleteSelectedPhotos').disabled = mutation || !selectedPhotos.size;
  byId('sendSelectedPhotos').disabled = mutation || !selectedPhotos.size;
}

function beginPhotoSelection(id) {
  selectingPhotos = true;
  selectedPhotos.add(id);
  byId('albumGrid').querySelectorAll('[data-photo-id]').forEach(button => {
    button.setAttribute('aria-pressed', String(selectedPhotos.has(button.dataset.photoId)));
  });
  renderPhotoSelection();
}

function confirmAction(title, details, label, action) {
  if (actionConfirm.open) return;
  byId('actionConfirmTitle').textContent = title;
  byId('actionConfirmDetails').textContent = details;
  byId('acceptActionConfirm').textContent = label;
  byId('actionConfirmError').hidden = true;
  pendingConfirmation = action;
  actionConfirm.showModal();
}

byId('cancelActionConfirm').addEventListener('click', () => actionConfirm.close());
actionConfirm.addEventListener('close', () => { pendingConfirmation = null; });
actionConfirm.addEventListener('cancel', event => { if (byId('acceptActionConfirm').disabled) event.preventDefault(); });
byId('acceptActionConfirm').addEventListener('click', async () => {
  if (!pendingConfirmation) return;
  const acceptButton = byId('acceptActionConfirm');
  const cancelButton = byId('cancelActionConfirm');
  acceptButton.disabled = cancelButton.disabled = true;
  byId('actionConfirmError').hidden = true;
  try {
    await pendingConfirmation();
    actionConfirm.close();
  } catch (error) {
    const feedback = byId('actionConfirmError');
    feedback.textContent = error.message;
    feedback.hidden = false;
  } finally { acceptButton.disabled = cancelButton.disabled = false; }
});

byId('finishSelectingPhotos').addEventListener('click', () => {
  selectingPhotos = false;
  selectedPhotos.clear();
  renderPhotos();
});
async function sendPhotosToEddy(ids, button) {
  if (!ids.length || button.disabled) return;
  button.disabled = true;
  try {
    await request('/api/tablet-photos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Eddy-Tablet-Key': window.EddyMobile?.tabletViewerKey?.() || '' },
      body: JSON.stringify({ ids })
    });
    notice('Fotos enviadas para o ecrã da Eddy.');
    if (dialog.open) closeDetail();
  } catch (error) { notice(error.message, 'error'); }
  finally { button.disabled = false; }
}
byId('sendSelectedPhotos').addEventListener('click', event => sendPhotosToEddy([...selectedPhotos], event.currentTarget));
byId('sendPreviewPhoto').addEventListener('click', event => {
  if (selection?.area === 'photos') sendPhotosToEddy([selection.item.id], event.currentTarget);
});
byId('deleteSelectedPhotos').addEventListener('click', () => {
  if (mutation || !selectedPhotos.size) return;
  confirmAction(selectedPhotos.size === 1 ? 'Apagar esta foto?' : 'Apagar ' + selectedPhotos.size + ' fotos?',
    'As fotos selecionadas serão removidas do álbum da Eddy.', 'Apagar', async () => {
      mutation = true;
      frameMutationRevision++;
      updateControls();
      let removed = 0;
      try {
        for (const id of [...selectedPhotos]) {
          const data = await request('/api/frame/photos/' + id, { method: 'DELETE' });
          selectedPhotos.delete(id);
          removed++;
          accept('photos', data);
        }
        selectingPhotos = false;
        notice(removed === 1 ? 'Foto apagada.' : removed + ' fotos apagadas.');
      } catch (error) {
        throw new Error(removed ? 'Foram apagadas ' + removed + '. ' + error.message : error.message);
      } finally {
        mutation = false;
        render('photos');
        load('photos');
      }
    });
});

function renderFrameControl() {
  const data = views.photos.data;
  if (!data) return;
  byId('frameToggle').setAttribute('aria-checked', String(data.enabled));
  if (!byId('frameDurationDialog').open) byId('frameDuration').value = String(data.durationMinutes || 30);
  const remaining = Math.max(0, Math.ceil((data.expiresAt - (Date.now() + serverOffset)) / 60000));
  byId('frameTimer').textContent = frameSaving ? 'A enviar ao tablet…' : !data.enabled ? 'As fotos estão desligadas.' : data.expiresAt ? remaining > 60 ? 'Desliga em ' + Math.ceil(remaining / 60) + ' h' : 'Desliga em ' + remaining + ' min' : 'Fotos ligadas no tablet';
}

async function setFrame(enabled, durationMinutes) {
  if (frameSaving || mutation || !views.photos.data) return;
  frameMutationRevision++; frameSaving = true; updateControls(); renderFrameControl();
  try {
    const data = await request('/api/frame/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled, durationMinutes }) });
    if (Number.isFinite(data.serverNow)) serverOffset = data.serverNow - Date.now();
    accept('photos', data);
  } catch (error) { notice(error.message, 'error'); }
  finally { frameSaving = false; updateControls(); renderFrameControl(); }
}

function planFramePoll() {
  clearTimeout(framePoll);
  if (document.hidden || active !== 'photos' || !role) return;
  const mobile = document.body.classList.contains('eddy-mobile-photos');
  framePoll = setTimeout(async () => {
    if (!mutation && !frameSaving && !views.photos.busy && (!mobile || !document.querySelector('dialog[open]'))) {
      const revision = frameMutationRevision;
      try {
        const status = await request(mobile ? '/api/frame/revision' : '/api/frame', { timeout: 3500 });
        if (mobile) renderTabletBattery(status.battery);
        if (Number.isFinite(status.serverNow)) serverOffset = status.serverNow - Date.now();
        if (revision === frameMutationRevision && !frameSaving && status.revision !== views.photos.data?.revision) {
          const data = mobile ? await request('/api/frame') : status;
          if (revision === frameMutationRevision && !frameSaving && !mutation) accept('photos', data);
        }
      } catch (_) { /* The next check retries after a network change. */ }
    }
    planFramePoll();
  }, mobile ? 1000 : 5000);
}

function fileKind(file) {
  if (file.type?.startsWith('video/')) return 'video';
  if (file.type?.startsWith('audio/')) return 'audio';
  if (safeImages.has(file.type)) return 'image';
  if (file.type === 'application/pdf') return 'pdf';
  if (/\.(zip|rar|7z|gz)$/i.test(file.name)) return 'archive';
  return 'other';
}

function searchKey(value) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('pt-PT');
}

function folderPath(id) { return '/api/family' + (id ? '?parent=' + encodeURIComponent(id) : ''); }

function breadcrumbs(element, items, select) {
  element.hidden = false;
  element.replaceChildren();
  for (const [index, item] of items.entries()) {
    const button = document.createElement('button'); button.type = 'button'; button.textContent = item.name;
    button.setAttribute('aria-current', index === items.length - 1 ? 'location' : 'false');
    button.addEventListener('click', () => select(item.id)); element.append(button);
    if (index < items.length - 1) element.append(icon('chevron'));
  }
}

function navigateFolder(id) {
  if (mutation || id === familyParent && views.family.data) return;
  closeDetail(); familyGeneration++; familyParent = id; views.family.busy = false; views.family.data = null;
  byId('familySearch').value = ''; byId('familyList').replaceChildren(); setPlaceholder('family', 'A abrir pasta…');
  load('family');
}

function sendFile(path, body, headers, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest(); uploadRequest = xhr;
    xhr.open('POST', path); xhr.timeout = 2 * 60 * 60 * 1000;
    xhr.withCredentials = true;
    for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
    if (typeof window.EddyMobile?.authorization === 'function') xhr.setRequestHeader('Authorization', window.EddyMobile.authorization());
    if (typeof window.EddyMobile?.tunnelHeader === 'function') xhr.setRequestHeader('X-Eddy-Tunnel-Key', window.EddyMobile.tunnelHeader());
    if (window.EddyMobile) xhr.setRequestHeader('X-Eddy-Client', 'android');
    xhr.upload.onprogress = event => onProgress(event.loaded, event.lengthComputable ? event.total : body.size);
    byId('cancelUpload').hidden = false;
    xhr.onload = () => {
      let data; try { data = JSON.parse(xhr.responseText); } catch { /* Incomplete response. */ }
      if (xhr.status < 200 || xhr.status >= 300 || !data) reject(new Error(data?.error || 'O envio não foi confirmado. Atualiza a pasta antes de repetir.'));
      else { setNetwork('online'); resolve(data); }
    };
    xhr.onerror = () => { setNetwork('offline'); reject(new Error('A ligação caiu. Os ficheiros completos já enviados foram mantidos.')); };
    xhr.ontimeout = () => reject(new Error('O envio demorou demasiado. Confirma a ligação e volta a tentar.'));
    xhr.onabort = () => reject(new Error('Envio cancelado.'));
    xhr.send(body);
  });
}

function namePanel(mode) {
  if (mutation) return;
  nameMode = mode;
  byId('previewActions').hidden = true; byId('removeConfirmation').hidden = true; byId('movePanel').hidden = true;
  byId('nameForm').hidden = false; byId('nameError').hidden = true;
  byId('itemName').value = mode === 'new' ? '' : selection.item.name;
  byId('itemName').focus(); byId('itemName').select();
}

function newFolder() {
  if (mutation || !views.family.data) return;
  resetPreviewMedia(); selection = null; byId('previewTitle').textContent = 'Nova pasta'; byId('previewMeta').hidden = true;
  namePanel('new'); dialog.showModal();
}

async function submitName(event) {
  event.preventDefault();
  if (mutation) return;
  const name = byId('itemName').value.trim(); if (!name) return;
  mutation = true; updateControls(); byId('nameError').hidden = true;
  try {
    const data = await request(nameMode === 'new' ? '/api/family/folders' : selection.item.url, {
      method: nameMode === 'new' ? 'POST' : 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, ...(nameMode === 'new' ? { parentId: familyParent } : {}) })
    });
    accept('family', data); closeDetail(); notice(nameMode === 'new' ? 'Pasta criada.' : 'Nome atualizado.');
  } catch (error) { byId('nameError').textContent = error.message; byId('nameError').hidden = false; }
  finally { mutation = false; updateControls(); }
}

async function chooseMoveFolder(id) {
  const generation = ++moveGeneration; moveParent = id;
  byId('confirmMove').disabled = true; byId('moveError').hidden = true;
  byId('moveStatus').textContent = 'A abrir pasta…'; byId('moveFolders').replaceChildren();
  try {
    const data = await request(folderPath(id));
    if (generation !== moveGeneration || !selection) return;
    breadcrumbs(byId('moveBreadcrumbs'), data.breadcrumbs, chooseMoveFolder);
    const folders = data.folders.filter(item => item.id !== selection.item.id);
    for (const folder of folders) {
      const row = document.createElement('li'); const button = document.createElement('button'); button.type = 'button'; button.className = 'file';
      const title = document.createElement('span'); title.textContent = folder.name;
      button.append(icon('folder'), title, icon('chevron')); button.addEventListener('click', () => chooseMoveFolder(folder.id));
      row.append(button); byId('moveFolders').append(row);
    }
    byId('moveStatus').textContent = folders.length ? 'Abre uma pasta ou escolhe este local.' : 'Podes mover para esta pasta.';
    byId('confirmMove').disabled = mutation || (selection.item.parentId || null) === id || selection.item.id === id;
  } catch (error) { if (generation === moveGeneration) { byId('moveError').textContent = error.message; byId('moveError').hidden = false; } }
}

function openMove() {
  if (!selection || mutation) return;
  resetPreviewMedia(); byId('nameForm').hidden = true; byId('removeConfirmation').hidden = true;
  byId('previewActions').hidden = true; byId('movePanel').hidden = false;
  chooseMoveFolder(null);
}

async function confirmMove() {
  if (!selection || mutation) return;
  mutation = true; updateControls(); byId('confirmMove').disabled = true;
  try {
    await request(selection.item.url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parentId: moveParent }) });
    closeDetail(); mutation = false; await load('family'); notice('Item movido.');
  } catch (error) { byId('moveError').textContent = error.message; byId('moveError').hidden = false; }
  finally { mutation = false; updateControls(); byId('confirmMove').disabled = false; }
}

function renderFamily() {
  const data = views.family.data;
  if (!data) return;
  const { files, folders = [] } = data;
  const all = [...folders.map(item => ({ ...item, folder: true })), ...files];
  const query = searchKey(byId('familySearch').value.trim());
  const filtered = query ? all.filter(file => searchKey(file.name).includes(query)) : all;
  count('familyCount', 'item', 'itens', all.length);
  const capacity = [prettySize(data.totalBytes), prettySize(data.maxTotalBytes)];
  byId('familyVolume').textContent = capacity.every(Boolean) ? capacity.join(' de ') + ' usados no tablet' : 'Ficheiros partilhados no tablet';
  const ratio = data.maxTotalBytes > 0 ? Math.min(100, data.totalBytes / data.maxTotalBytes * 100) : 0;
  byId('familyStorage').hidden = false;
  byId('storagePercent').textContent = ratio > 0 && ratio < .1 ? '<0,1% usado' : decimal.format(ratio) + '% usado';
  byId('storageProgress').value = ratio;
  byId('storageDetail').textContent = prettySize(data.totalBytes) + ' de ' + prettySize(data.maxTotalBytes) + ' · ' + prettySize(data.effectiveFreeBytes ?? Math.max(0, data.maxTotalBytes - data.totalBytes)) + ' disponíveis';
  byId('folderBack').hidden = !familyParent;
  byId('folderTitle').firstChild.textContent = (data.currentFolder?.name || 'Ficheiros') + ' ';
  breadcrumbs(byId('familyBreadcrumbs'), data.breadcrumbs || [{ id: null, name: 'Família' }], navigateFolder);
  byId('searchWrap').hidden = all.length < 2 && !query;
  setPlaceholder('family', !all.length ? 'Esta pasta está vazia. Adiciona ficheiros ou cria uma pasta.' : filtered.length ? '' : 'Nenhum item corresponde à pesquisa.');
  const fragment = document.createDocumentFragment();
  for (const file of filtered.slice().sort((a, b) => Number(!!b.folder) - Number(!!a.folder) || a.name.localeCompare(b.name, 'pt-PT', { numeric: true }))) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    const badge = document.createElement('span');
    const labels = document.createElement('span');
    const title = document.createElement('strong');
    const metadata = document.createElement('span');
    const kind = file.folder ? 'folder' : fileKind(file);
    button.type = 'button';
    button.className = 'file';
    button.addEventListener('click', () => file.folder ? navigateFolder(file.id) : openDetail('family', file));
    badge.className = 'file-icon';
    badge.dataset.kind = kind;
    badge.append(icon(kind === 'image' ? 'frame' : ['archive', 'folder', 'audio', 'video'].includes(kind) ? kind : 'file'));
    labels.className = 'file-label';
    title.textContent = file.name;
    metadata.className = 'file-meta';
    metadata.textContent = file.folder ? 'Pasta' : [prettySize(file.size), prettyDate(file.createdAt)].filter(Boolean).join(' · ');
    labels.append(title, metadata);
    button.append(badge, labels, icon('chevron'));
    item.append(button);
    if (file.folder) {
      item.className = 'folder-row';
      const more = document.createElement('button'); more.type = 'button'; more.className = 'icon-button folder-more';
      more.setAttribute('aria-label', 'Opções da pasta ' + file.name); more.append(icon('more'));
      more.addEventListener('click', () => openDetail('family', file)); item.append(more);
    }
    fragment.append(item);
  }
  byId('familyList').replaceChildren(fragment);
}

function render(name) {
  if (name === 'photos') renderPhotos();
  else renderFamily();
  updateControls();
}

async function load(name) {
  const view = views[name];
  if (view.busy || mutation || !role) return;
  view.busy = true;
  if (!view.data) setPlaceholder(name, 'A carregar…');
  updateControls();
  const generation = name === 'family' ? ++familyGeneration : 0;
  try {
    const data = await request(name === 'family' ? folderPath(familyParent) : view.path);
    if (name === 'family' && generation !== familyGeneration) return;
    accept(name, data);
  } catch (error) {
    if (name === 'family' && generation !== familyGeneration) return;
    if (!view.data) setPlaceholder(name, 'Não foi possível carregar. Toca no botão de atualizar.');
    notice(error.message, 'error');
  } finally {
    if (name !== 'family' || generation === familyGeneration) view.busy = false;
    updateControls();
  }
}

function selectView(view, moveScroll = true) {
  if (!views[view]) return;
  active = view;
  document.body.dataset.section = view;
  for (const [name, item] of Object.entries(views)) {
    byId(item.panel).hidden = name !== view;
    const tab = document.querySelector('[data-view="' + name + '"]');
    if (name === view) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  if (moveScroll) window.scrollTo(0, 0);
  if (!views[view].data) load(view);
  planFramePoll();
}

async function connect() {
  if (connectionPending) return;
  connectionPending = true;
  setNetwork('connecting');
  updateControls();
  try {
    const result = await request('/api/session');
    if (!['owner', 'family'].includes(result.role)) throw new Error('O tablet não confirmou o teu acesso.');
    role = result.role;
    document.body.dataset.role = role;
    window.dispatchEvent(new Event('eddy:mobile-connected'));
    setNetwork('online');
    selectView(active, false);
  } catch (error) {
    setNetwork('offline');
    setPlaceholder(active, 'Toca no botão de atualizar para tentar novamente.');
    notice(error.message, 'error');
  } finally {
    connectionPending = false;
    updateControls();
  }
}

const motionLoads = new WeakMap();
function stopPhotoMotion(video) {
  const pending = motionLoads.get(video);
  motionLoads.delete(video);
  if (pending) {
    pending.controller.abort();
    if (pending.url) URL.revokeObjectURL(pending.url);
  }
  video.onplaying = null;
  video.onerror = null;
  video.pause();
  video.removeAttribute('src');
  video.load();
  video.hidden = true;
}

async function startPhotoMotion(video, image, url) {
  stopPhotoMotion(video);
  const pending = { controller: new AbortController() };
  motionLoads.set(video, pending);
  const loading = video === previewMotion ? byId('previewLoading') : null;
  image.hidden = true;
  if (loading) loading.hidden = false;
  const fallback = () => {
    if (motionLoads.get(video) !== pending) return;
    stopPhotoMotion(video);
    if (loading) loading.hidden = true;
    image.hidden = false;
    if (loading) showPreviewMessage('O movimento não pôde ser reproduzido.');
  };
  const timeout = setTimeout(fallback, 20000);
  try {
    const headers = new Headers();
    if (window.EddyMobile) {
      headers.set('Authorization', window.EddyMobile.authorization());
      headers.set('X-Eddy-Tunnel-Key', window.EddyMobile.tunnelHeader());
    }
    const response = await fetch(url, { headers, signal: pending.controller.signal });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('video/mp4')) throw new Error('Vídeo indisponível.');
    const clip = await response.blob();
    if (motionLoads.get(video) !== pending) return;
    pending.url = URL.createObjectURL(clip);
    video.muted = true;
    video.onerror = fallback;
    video.onplaying = () => { if (loading) loading.hidden = true; };
    video.src = pending.url;
    video.hidden = false;
    await video.play();
  } catch (_) { fallback(); }
  finally { clearTimeout(timeout); }
}

function resetPreviewMedia() {
  stopPhotoMotion(previewMotion);
  byId('previewLoading').hidden = true;
  for (const media of [mediaVideo, mediaAudio]) { media.pause(); media.removeAttribute('src'); media.load(); media.hidden = true; }
  if (previewController) previewController.abort();
  previewController = null;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  previewImage.removeAttribute('src');
  previewImage.hidden = true;
  previewText.textContent = '';
  previewText.hidden = true;
  byId('previewMessage').hidden = true;
  byId('previewVisual').hidden = true;
}

function showPreviewMessage(message) {
  byId('previewVisual').hidden = false;
  const element = byId('previewMessage');
  element.hidden = !message;
  element.textContent = message;
}

async function previewAttachment(file) {
  if (file.previewUrl && /^(video|audio)\//.test(file.type)) {
    const media = file.type.startsWith('video/') ? mediaVideo : mediaAudio;
    media.hidden = false; byId('previewVisual').hidden = false;
    media.onerror = () => showPreviewMessage('Este formato não é reproduzido neste telemóvel. Podes guardar o ficheiro para o abrir noutra app.');
    media.src = file.previewUrl;
    return;
  }
  const image = safeImages.has(file.type) && file.size <= previewImageBytes;
  const text = safeText.has(file.type) && file.size <= previewTextBytes;
  if (!image && !text) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  previewController = controller;
  showPreviewMessage('A abrir pré-visualização…');
  try {
    const headers = new Headers();
    if (typeof window.EddyMobile?.authorization === 'function') headers.set('Authorization', window.EddyMobile.authorization());
    if (typeof window.EddyMobile?.tunnelHeader === 'function') headers.set('X-Eddy-Tunnel-Key', window.EddyMobile.tunnelHeader());
    const reply = await fetch(file.url, { headers, signal: controller.signal, cache: 'no-store', credentials: 'same-origin' });
    if (!reply.ok) throw new Error('O tablet não devolveu o ficheiro.');
    const attachment = await reply.blob();
    if (!selection || selection.item !== file || previewController !== controller) return;
    if (image) {
      if (attachment.size > previewImageBytes) throw new Error('Imagem demasiado grande.');
      previewUrl = URL.createObjectURL(new Blob([attachment], { type: file.type }));
      previewImage.onload = () => showPreviewMessage('');
      previewImage.onerror = () => {
        previewImage.hidden = true;
        showPreviewMessage('Guarda o ficheiro para o abrir no telemóvel.');
      };
      previewImage.alt = file.name;
      previewImage.hidden = false;
      previewImage.src = previewUrl;
    } else {
      if (attachment.size > previewTextBytes) throw new Error('Texto demasiado grande.');
      const value = await attachment.text();
      if (previewController !== controller) return;
      previewText.textContent = value;
      previewText.hidden = false;
      showPreviewMessage('');
    }
  } catch {
    if (previewController === controller) showPreviewMessage('Guarda o ficheiro para o abrir no telemóvel.');
  } finally {
    clearTimeout(timer);
  }
}

function confirmation(show) {
  byId('nameForm').hidden = true; byId('movePanel').hidden = true;
  byId('removeConfirmation').hidden = !show;
  byId('previewActions').hidden = show;
  if (show) {
    byId('removeDetail').textContent = selection.item.name + (selection.item.folder ? ' — a pasta e todos os ficheiros e subpastas serão apagados.' : '');
    byId('cancelRemove').focus();
  } else if (dialog.open && !byId('removeItem').hidden) {
    byId('removeItem').focus();
  }
}

function openDetail(area, item) {
  resetPreviewMedia();
  selection = { area, item };
  nameMode = ''; moveGeneration++;
  byId('previewTitle').textContent = item.name;
  const meta = byId('previewMeta');
  meta.textContent = area === 'family' ? [prettySize(item.size), prettyDate(item.createdAt)].filter(Boolean).join(' · ') : '';
  meta.hidden = !meta.textContent;
  byId('sendPreviewPhoto').hidden = area !== 'photos';
  byId('removeItem').hidden = !role || (area === 'family' && !views.family.data.canDelete);
  byId('renameItem').hidden = byId('moveItem').hidden = area !== 'family';
  previewDownload.hidden = area !== 'family' || !!item.folder;
  if (area === 'family') {
    previewDownload.href = item.url;
    previewDownload.download = item.name;
  } else {
    previewDownload.removeAttribute('href');
    const loading = byId('previewLoading');
    loading.hidden = false;
    previewImage.onload = () => {
      if (item.motion !== true) { loading.hidden = true; previewImage.hidden = false; }
    };
    previewImage.onerror = () => {
      if (item.motion === true) return;
      loading.hidden = true;
      previewImage.hidden = true;
      showPreviewMessage('Não foi possível abrir esta foto.');
    };
    previewImage.alt = item.name;
    previewImage.hidden = true;
    byId('previewVisual').hidden = false;
    previewImage.src = item.url;
    if (item.motion === true) startPhotoMotion(previewMotion, previewImage, item.url + '/motion');
  }
  confirmation(false);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  if (area === 'family' && !item.folder) previewAttachment(item);
}

function clearDetail() {
  moveGeneration++;
  selection = null;
  previewImage.onload = null;
  previewImage.onerror = null;
  resetPreviewMedia();
}

function closeDetail() {
  if (!dialog.open) return false;
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
  clearDetail();
  return true;
}

function encodeJpeg(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob && blob.type === 'image/jpeg') resolve(blob);
      else reject(new Error('Não foi possível preparar a foto em JPG.'));
    }, 'image/jpeg', quality);
  });
}

async function preparePhoto(file) {
  if (file.size > maxSourceBytes) throw new Error('Escolhe uma cópia com menos de 32 MB.');
  const url = URL.createObjectURL(file);
  const image = new Image();
  const canvas = document.createElement('canvas');
  try {
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('O navegador não abriu este formato. Experimenta JPG ou PNG.'));
      image.src = url;
    });
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('A fotografia está danificada.');
    const scale = Math.min(1, 2048 / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('O navegador não conseguiu preparar esta fotografia.');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const jpeg = await encodeJpeg(canvas, .86);
    return jpeg.size <= 2 * 1024 * 1024 ? jpeg : await encodeJpeg(canvas, .72);
  } finally {
    URL.revokeObjectURL(url);
    image.removeAttribute('src');
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function addItems(area, files) {
  const view = views[area];
  if (mutation || !view.data || !files.length) return;
  mutation = true;
  // The native app keeps its private tunnel connected until the complete upload batch settles.
  try { window.EddyMobile?.uploadState?.(true); } catch { /* Browser clients have no native lifecycle. */ }
  uploadCancelled = false;
  const uploadParent = familyParent;
  updateControls();
  notice('');
  const failures = [];
  let sent = 0;
  try {
    for (const [index, file] of files.entries()) {
      if (uploadCancelled) break;
      try {
        if (area === 'family' && file.size > view.data.maxFileBytes) {
          throw new Error('O limite por ficheiro é ' + prettySize(view.data.maxFileBytes) + '.');
        }
        if (area === 'photos') progress('A preparar foto ' + (index + 1) + ' de ' + files.length, index, files.length);
        const body = area === 'photos' ? await preparePhoto(file) : file;
        if (uploadCancelled) break;
        progress('A enviar ' + (index + 1) + ' de ' + files.length + ' · ' + file.name, index, files.length);
        const data = await sendFile(view.itemPath, body, { 'Content-Type': body.type || 'application/octet-stream', [view.nameHeader]: encodeURIComponent(file.name), ...(area === 'family' && uploadParent ? { 'X-Folder-Id': uploadParent } : {}) }, (loaded, total) => progress('A enviar ' + file.name + ' · ' + prettySize(loaded) + ' de ' + prettySize(total), loaded, total));
        accept(area, data);
        sent++;
      } catch (error) {
        failures.push(file.name + ' — ' + error.message);
      }
    }
    if (failures.length) {
      try { accept(area, await request(area === 'family' ? folderPath(uploadParent) : view.path)); } catch { /* Keep the confirmed entries. */ }
      notice(sent ? sent + ' enviados. Revê os restantes.' : 'O envio precisa de atenção.', 'error', failures);
    } else {
      const label = area === 'photos' ? (sent === 1 ? 'Foto enviada.' : sent + ' fotos enviadas.') : (sent === 1 ? 'Ficheiro enviado.' : sent + ' ficheiros enviados.');
      notice(uploadCancelled ? 'Envio cancelado. Os ficheiros já enviados foram mantidos.' : label);
    }
    render(area);
  } finally {
    progress('');
    uploadRequest = null; byId('cancelUpload').hidden = true;
    mutation = false;
    try { window.EddyMobile?.uploadState?.(false); } catch { /* The native page may already be closing. */ }
    updateControls();
  }
}

async function deleteItem() {
  if (!selection || !role || mutation) return;
  const { area, item } = selection;
  if (area === 'family' && !views.family.data.canDelete) return;
  closeDetail();
  mutation = true;
  updateControls();
  notice('');
  try {
    accept(area, await request(item.url + (item.folder ? '?recursive=true' : ''), { method: 'DELETE' }));
    notice(item.folder ? 'Pasta apagada.' : area === 'photos' ? 'Foto apagada.' : 'Ficheiro apagado.');
  } catch (error) {
    notice(error.message, 'error');
  } finally {
    mutation = false;
    updateControls();
  }
}

for (const [name, view] of Object.entries(views)) {
  byId(view.add).addEventListener('click', () => {
    if (name !== 'photos' || !document.body.classList.contains('eddy-mobile-photos')) byId(view.picker).click();
  });
  byId(view.picker).addEventListener('change', event => {
    const files = Array.from(event.target.files);
    event.target.value = '';
    addItems(name, files);
  });
  document.querySelector('[data-view="' + name + '"]').addEventListener('click', () => selectView(name));
  document.querySelector('[data-reload="' + name + '"]').addEventListener('click', () => {
    notice('');
    if (!role) connect();
    else load(name);
  });
}

byId('familySearch').addEventListener('input', renderFamily);
byId('newFolder').addEventListener('click', newFolder);
byId('folderBack').addEventListener('click', () => navigateFolder(views.family.data?.currentFolder?.parentId || null));
byId('nameForm').addEventListener('submit', submitName);
byId('renameItem').addEventListener('click', () => namePanel('rename'));
byId('cancelName').addEventListener('click', () => selection ? confirmation(false) : closeDetail());
byId('moveItem').addEventListener('click', openMove);
byId('cancelMove').addEventListener('click', () => { moveGeneration++; confirmation(false); });
byId('confirmMove').addEventListener('click', confirmMove);
byId('cancelUpload').addEventListener('click', () => { uploadCancelled = true; uploadRequest?.abort(); if (folderUploadActive) window.EddyMobile?.cancelFolderUpload?.(); });
byId('closePreview').addEventListener('click', closeDetail);
dialog.addEventListener('close', () => { if (!dialog.open) clearDetail(); });
dialog.addEventListener('click', event => {
  if (event.target !== dialog) return;
  const box = dialog.getBoundingClientRect();
  if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) closeDetail();
});
byId('removeItem').addEventListener('click', () => { if (selection && !mutation) confirmation(true); });
byId('cancelRemove').addEventListener('click', () => confirmation(false));
byId('confirmRemove').addEventListener('click', deleteItem);
previewDownload.addEventListener('click', event => {
  if (!selection || selection.area !== 'family' || typeof window.EddyMobile?.download !== 'function') return;
  event.preventDefault();
  window.EddyMobile.download(selection.item.url, selection.item.name);
});
window.EddyCloseOverlay = () => {
  if (byId('tabletPairDialog').open) { byId('tabletPairDialog').close(); return true; }
  const durationDialog = byId('frameDurationDialog');
  if (durationDialog.open) { durationDialog.close(); return true; }
  if (fullscreenPhoto.open) { fullscreenPhoto.close(); return true; }
  if (byId('tabletAnnounce')?.open) { if (!byId('sendTabletAnnounce').disabled) byId('tabletAnnounce').close(); return true; }
  if (actionConfirm.open) { if (!byId('acceptActionConfirm').disabled) actionConfirm.close(); return true; }
  if (byId('tabletRadioPopup')?.open) { byId('tabletRadioPopup').close(); return true; }
  if (byId('roomRemote').open) { byId('roomRemote').close(); return true; }
  if (byId('roomRemotePicker').open) { byId('roomRemotePicker').close(); return true; }
  if (byId('tabletSettings')?.open) { byId('tabletSettings').close(); return true; }
  if (dialog.open && (!byId('nameForm').hidden || !byId('movePanel').hidden || !byId('removeConfirmation').hidden) && selection) { confirmation(false); return true; }
  if (closeDetail()) return true;
  if (active === 'photos' && selectingPhotos) {
    if (!mutation) { selectingPhotos = false; selectedPhotos.clear(); renderPhotos(); }
    return true;
  }
  if (active === 'family' && familyParent && !mutation) { navigateFolder(views.family.data?.currentFolder?.parentId || null); return true; }
  return false;
};
if (window.EddyMobile?.molduraOnly?.() === true) {
  const settings = byId('connectionSettings');
  document.body.classList.add('eddy-mobile-photos');
  function keepSelectionInEditor(event) {
    if (!event.target.closest?.('input, textarea, [contenteditable="true"]')) event.preventDefault();
  }
  document.addEventListener('selectstart', keepSelectionInEditor, true);
  document.addEventListener('contextmenu', keepSelectionInEditor, true);
  byId('familyView').inert = true;
  byId('tabs').inert = true;
  byId('photoTitle').textContent = 'Moldura';
  const tabletDialog = byId('tabletSettings');
  const panelControls = document.querySelector('.frame-control');
  byId('tabletFrameControls').append(panelControls);
  byId('frameControlTitle').textContent = 'Moldura';
  byId('frameTimer').hidden = true;
  panelControls.querySelector('.frame-control-note').hidden = true;
  const sleep = byId('tabletSleep');
  const mic = byId('tabletMic');
  const eddy = byId('tabletEddy');
  const camera = byId('tabletCamera');
  const darkMode = byId('tabletDarkMode');
  const demo = byId('tabletDemo');
  const feedback = byId('tabletSettingsStatus');
  const viewerKey = window.EddyMobile.tabletViewerKey?.() || '';
  const pairButton = byId('pairWithTablet');
  const pairDialog = byId('tabletPairDialog');
  const pairForm = pairDialog.querySelector('form');
  pairButton.hidden = Boolean(viewerKey) || typeof window.EddyMobile.saveTabletPairing !== 'function';
  pairButton.addEventListener('click', () => { pairForm.reset(); byId('tabletPairError').textContent = ''; pairDialog.showModal(); });
  byId('cancelTabletPair').addEventListener('click', () => pairDialog.close());
  pairForm.addEventListener('submit', async event => {
    event.preventDefault();
    const submit = pairForm.querySelector('[type=submit]');
    const error = byId('tabletPairError');
    submit.disabled = true;
    error.textContent = '';
    try {
      const { key } = await request('/api/tablet-pair', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: byId('tabletPairCode').value })
      });
      if (!window.EddyMobile.saveTabletPairing(key)) throw new Error('Não foi possível guardar a autorização.');
      location.reload();
    } catch (failure) { error.textContent = failure.message; }
    finally { submit.disabled = false; }
  });
  const portrait = byId('mobileEddyPortrait');
  if (window.EddyPortrait) {
    portrait.innerHTML = window.EddyPortrait.markup();
    portrait.hidden = false;
  }
  const quickActions = byId('mobileQuickActions');
  function showQuickActions() { quickActions.hidden = !viewerKey && role !== 'owner'; }
  window.addEventListener('eddy:mobile-connected', showQuickActions);
  showQuickActions();
  const roomRemote = byId('roomRemote');
  const remoteStatus = byId('roomRemoteStatus');
  const remoteKeys = byId('roomRemoteKeys');
  const remotePicker = byId('roomRemotePicker');
  let remoteBusy = false;
  let channel = 1;
  async function sendRemote(device, action, value) {
    return request('/api/room-remote', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Eddy-Tablet-Key': viewerKey },
      body: JSON.stringify({ device, action, value })
    });
  }
  async function pressRemote(device, action, value) {
    if (remoteBusy) return;
    remoteBusy = true;
    try {
      const result = await sendRemote(device, action, value);
      if (action === 'channel') channel = value;
      if (action === 'next' || action === 'previous') channel = Math.max(1, Math.min(999, channel + (action === 'next' ? 1 : -1)));
      remoteStatus.textContent = action === 'power' ? result.message || '' : '';
    } catch (error) { remoteStatus.textContent = error.message; }
    finally { remoteBusy = false; }
  }
  function remoteIcon(icon) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('remote-icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    use.setAttribute('href', '#' + icon);
    svg.append(use);
    return svg;
  }
  function remoteKey(device, action, label, icon) {
    const key = document.createElement('button');
    key.type = 'button';
    key.append(remoteIcon(icon));
    key.setAttribute('aria-label', label);
    key.addEventListener('click', () => pressRemote(device, action));
    return key;
  }
  function rocker(device, mode) {
    const box = document.createElement('div');
    box.className = 'remote-rocker';
    const volume = mode === 'volume';
    const pioneer = device === 'pioneer';
    const label = volume ? 'Volume' : 'Canal';
    box.setAttribute('aria-label', label);
    const readout = document.createElement('output');
    readout.className = 'remote-readout';
    readout.hidden = true;
    readout.setAttribute('aria-label', label + ' selecionado');
    const up = volume ? 'louder' : 'next';
    const down = volume ? 'quieter' : 'previous';
    const higher = remoteKey(device, up, label + ' mais', volume ? 'icon-add' : 'remote-up');
    const lower = remoteKey(device, down, label + ' menos', volume ? 'remote-minus' : 'remote-down');
    let gesture;
    function update(current) {
      if (!Number.isFinite(current.base)) return;
      const minimum = volume ? (pioneer ? -80 : 0) : 1;
      const maximum = volume ? (pioneer ? 0 : 100) : 999;
      const steps = Math.round((current.origin - current.y) / 5);
      current.value = Math.max(minimum, Math.min(maximum, current.base + steps * (volume && pioneer ? .5 : 1)));
      readout.value = volume && pioneer ? current.value.toLocaleString('pt-PT') + ' dB' : String(current.value);
    }
    box.addEventListener('contextmenu', event => event.preventDefault());
    box.addEventListener('click', event => { if (event.detail !== 0) event.stopPropagation(); }, true);
    box.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !event.isPrimary) return;
      const bounds = box.getBoundingClientRect();
      const current = { origin: event.clientY, y: event.clientY,
        tap: event.clientY < bounds.top + bounds.height / 2 ? up : down };
      gesture = current;
      box.setPointerCapture(event.pointerId);
      current.timer = setTimeout(async () => {
        if (gesture !== current || remoteBusy) return;
        current.held = true;
        readout.hidden = false;
        readout.value = '…';
        try {
          current.base = volume ? (await sendRemote(device, 'volume')).value : channel;
          if (gesture === current) update(current);
        } catch (error) {
          if (gesture === current) { readout.value = '—'; remoteStatus.textContent = error.message; }
        }
      }, 330);
    });
    box.addEventListener('pointermove', event => {
      if (!gesture) return;
      gesture.y = event.clientY;
      if (gesture.held) update(gesture);
    });
    function end(commit) {
      if (!gesture) return;
      const current = gesture;
      gesture = null;
      clearTimeout(current.timer);
      readout.hidden = true;
      if (!commit) return;
      if (!current.held) {
        if (Math.abs(current.origin - current.y) < 14) pressRemote(device, current.tap);
      } else if (Number.isFinite(current.value) && (!volume || current.value !== current.base)) {
        pressRemote(device, mode, current.value);
      }
    }
    box.addEventListener('pointerup', () => end(true));
    box.addEventListener('pointercancel', () => end(false));
    box.addEventListener('lostpointercapture', () => end(false));
    const caption = document.createElement('span');
    caption.append(remoteIcon(volume ? 'remote-speaker' : 'remote-screen'));
    box.append(higher, caption, lower, readout);
    return box;
  }
  function showRemote(device) {
    const television = device === 'tv';
    byId('roomRemoteTitle').textContent = television ? 'TV da sala' : 'Pioneer';
    const radio = byId('tabletRadio');
    radio.hidden = television;
    remoteStatus.textContent = '';
    channel = 1;
    const top = document.createElement('div');
    top.className = 'remote-top-keys remote-power-row';
    top.append(remoteKey(device, 'power', 'Ligar ou desligar', 'remote-power-on'));
    const controls = document.createElement('div');
    controls.className = television ? 'remote-controls' : 'remote-controls pioneer-controls';
    const middle = document.createElement('div');
    middle.className = 'remote-middle-keys';
    middle.append(remoteKey(device, 'mute', 'Silenciar', 'remote-mute'));
    if (television) middle.append(remoteKey(device, 'source', 'Fonte', 'remote-source'));
    else middle.append(remoteKey(device, 'tv', 'Som da TV', 'remote-screen'));
    controls.append(rocker(device, 'volume'), middle);
    if (television) controls.append(rocker(device, 'channel'));
    else controls.classList.add('remote-audio');
    remoteKeys.after(radio);
    remoteKeys.replaceChildren(top, controls);
    if (!television) {
      middle.append(radio);
      return;
    }
    const navigation = document.createElement('div');
    navigation.className = 'remote-navigation';
    navigation.setAttribute('aria-label', 'Navegação da televisão');
    for (const [action, label, face] of [
      ['up', 'Cima', 'remote-up'], ['left', 'Esquerda', 'remote-left'], ['enter', 'OK', 'remote-ok'],
      ['right', 'Direita', 'icon-chevron'], ['down', 'Baixo', 'remote-down']
    ]) {
      const key = remoteKey(device, action, label, face);
      key.className = 'remote-' + action;
      navigation.append(key);
    }
    const bottom = document.createElement('div');
    bottom.className = 'remote-top-keys';
    bottom.append(remoteKey(device, 'back', 'Voltar', 'remote-return'), remoteKey(device, 'home', 'Início', 'remote-home'));
    remoteKeys.append(navigation, bottom);
  }
  byId('openRoomRemote').addEventListener('click', () => remotePicker.showModal());
  remotePicker.querySelectorAll('[data-remote-device]').forEach(button => button.addEventListener('click', () => {
    remotePicker.close();
    showRemote(button.dataset.remoteDevice);
    roomRemote.showModal();
  }));
  const announceDialog = byId('tabletAnnounce');
  const phrase = byId('tabletAnnounceText');
  const announceError = byId('tabletAnnounceError');
  const say = byId('sendTabletAnnounce');
  function openAnnouncement() {
    announceError.hidden = true;
    announceDialog.showModal();
  }
  byId('openMobileAnnounce').addEventListener('click', openAnnouncement);
  byId('cancelTabletAnnounce').addEventListener('click', () => announceDialog.close());
  announceDialog.addEventListener('cancel', event => { if (say.disabled) event.preventDefault(); });
  byId('tabletAnnounceForm').addEventListener('submit', async event => {
    event.preventDefault();
    const text = phrase.value.trim();
    if (!text || say.disabled) return;
    say.disabled = byId('cancelTabletAnnounce').disabled = true;
    announceError.hidden = true;
    try {
      await request('/api/tablet-announce', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Eddy-Tablet-Key': viewerKey }, body: JSON.stringify({ text }) });
      phrase.value = '';
      announceDialog.close();
      feedback.textContent = 'Frase enviada à Eddy.';
    } catch (error) {
      announceError.textContent = error.message;
      announceError.hidden = false;
    } finally { say.disabled = byId('cancelTabletAnnounce').disabled = false; }
  });
  function showTabletValues(data) {
    renderTabletBattery(data?.battery);
    const values = data?.tabletSettings || {};
    darkMode.setAttribute('aria-checked', String(values.darkMode !== false));
    sleep.value = values.sleepMinutes ? String(values.sleepMinutes) : '';
    eddy.setAttribute('aria-checked', String(values.eddy !== false));
    mic.setAttribute('aria-checked', String(values.microphone === true));
    camera.setAttribute('aria-checked', String(values.camera === true));
  }
  async function saveTabletValues(changes) {
    sleep.disabled = mic.disabled = camera.disabled = eddy.disabled = darkMode.disabled = true;
    feedback.textContent = 'A guardar…';
    try {
      const data = await request('/api/frame/tablet-settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changes) });
      accept('photos', data);
      showTabletValues(data);
      feedback.textContent = 'Definições guardadas.';
    } catch (error) {
      showTabletValues(views.photos.data);
      feedback.textContent = error.message;
    } finally { sleep.disabled = mic.disabled = camera.disabled = eddy.disabled = darkMode.disabled = false; }
  }
  darkMode.addEventListener('click', () => saveTabletValues({ darkMode: darkMode.getAttribute('aria-checked') !== 'true' }));
  sleep.addEventListener('change', () => sleep.value && saveTabletValues({ sleepMinutes: Number(sleep.value) }));
  mic.addEventListener('click', () => saveTabletValues({ microphone: mic.getAttribute('aria-checked') !== 'true' }));
  eddy.addEventListener('click', () => saveTabletValues({ eddy: eddy.getAttribute('aria-checked') !== 'true' }));
  camera.addEventListener('click', () => saveTabletValues({ camera: camera.getAttribute('aria-checked') !== 'true' }));
  const radioPopup = byId('tabletRadioPopup');
  const radioStatus = byId('tabletRadioStatus');
  byId('tabletRadio').addEventListener('click', () => {
    radioStatus.hidden = true;
    radioPopup.showModal();
  });
  async function sendTabletMedia(action) {
    await request('/api/tablet-media', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Eddy-Tablet-Key': viewerKey }, body: JSON.stringify({ action }) });
    feedback.textContent = 'Pedido enviado ao tablet.';
  }
  document.querySelectorAll('[data-tablet-media]').forEach(button => button.addEventListener('click', async () => {
    if (button.dataset.tabletMedia === 'tv') {
      confirmAction('Abrir a TV?', 'A transmissão abre na Eddy do tablet.', 'Ver TV', () => sendTabletMedia('tv'));
      return;
    }
    button.disabled = true;
    try {
      await sendTabletMedia(button.dataset.tabletMedia);
      if (radioPopup.open) radioPopup.close();
    } catch (error) {
      if (radioPopup.open) {
        radioStatus.textContent = error.message;
        radioStatus.hidden = false;
      } else feedback.textContent = error.message;
    }
    finally { button.disabled = false; }
  }));
  setInterval(async () => {
    if (!tabletDialog.open || camera.disabled || document.hidden) return;
    try {
      const data = await request('/api/frame', { timeout: 2000 });
      if (tabletDialog.open && !camera.disabled) showTabletValues(data);
    } catch (_) {}
  }, 3000);
  demo.addEventListener('click', () => {
    confirmAction('Iniciar demonstração?', 'A Eddy vai usar as luzes e o som da sala.', 'Iniciar', async () => {
      await request('/api/tablet-demo', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Eddy-Tablet-Key': viewerKey }, body: '{}' });
      feedback.textContent = 'Demonstração iniciada na sala.';
    });
  });
  byId('closeTabletSettings').addEventListener('click', () => tabletDialog.close());
  settings.setAttribute('aria-label', 'Definições do Eddy');
  settings.setAttribute('title', 'Definições do Eddy');
  settings.hidden = false;
  settings.addEventListener('click', async () => {
    feedback.textContent = '';
    byId('tabletMedia').hidden = !viewerKey && role !== 'owner';
    showTabletValues(views.photos.data);
    tabletDialog.showModal();
    sleep.disabled = mic.disabled = camera.disabled = eddy.disabled = darkMode.disabled = true;
    try {
      const data = await request('/api/frame');
      accept('photos', data);
      showTabletValues(data);
    } catch (error) { feedback.textContent = error.message; }
    finally { sleep.disabled = mic.disabled = camera.disabled = eddy.disabled = darkMode.disabled = false; }
  });
}
window.addEventListener('online', () => { if (!role) connect(); else load(active); });
window.addEventListener('offline', () => setNetwork('offline'));
window.addEventListener('pagehide', () => { uploadCancelled = true; uploadRequest?.abort(); resetPreviewMedia(); });
const frameDurationDialog = byId('frameDurationDialog');
byId('frameToggle').addEventListener('click', () => {
  const data = views.photos.data;
  if (!data) return;
  if (data.enabled) setFrame(false, data.durationMinutes || 30);
  else frameDurationDialog.showModal();
});
byId('cancelFrameDuration').addEventListener('click', () => frameDurationDialog.close());
frameDurationDialog.querySelector('form').addEventListener('submit', event => {
  event.preventDefault();
  const minutes = Number(byId('frameDuration').value);
  frameDurationDialog.close();
  if (views.photos.data?.enabled === false) setFrame(true, minutes);
});
byId('uploadFolder').hidden = typeof window.EddyMobile?.uploadFolder !== 'function';
byId('uploadFolder').addEventListener('click', () => {
  if (mutation || !views.family.data) return;
  folderUploadActive = true; mutation = true; updateControls();
  progress('Escolhe a pasta a enviar…', 0, 1);
  try { window.EddyMobile.uploadFolder(familyParent || ''); }
  catch (_) { folderUploadActive = false; mutation = false; progress(''); updateControls(); notice('Não foi possível abrir o seletor de pastas.', 'error'); }
});
window.addEventListener('eddy:folder-transfer', event => {
  if (!folderUploadActive) return;
  const data = event.detail || {};
  if (data.done) {
    folderUploadActive = false; mutation = false; progress(''); byId('cancelUpload').hidden = true; updateControls();
    if (data.ok) notice('Pasta enviada · ' + data.files + ' ficheiros.');
    else if (data.message) notice(data.message, data.cancelled ? 'info' : 'error');
    load('family');
  } else {
    const scanning = data.phase === 'scanning';
    progress(scanning ? 'A preparar a pasta · ' + data.items + ' itens…' : 'A enviar ' + (data.name || 'pasta') + ' · ' + (data.completed || 0) + ' ficheiros concluídos', data.bytes || data.completed || 0, data.totalBytes || data.total || 1);
    byId('cancelUpload').hidden = false;
  }
});
window.addEddyPopupClose = popup => {
  if (popup.querySelector('button[aria-label="Fechar"]')) return;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'eddy-popup-close';
  close.setAttribute('aria-label', 'Fechar');
  close.innerHTML = '<svg aria-hidden="true"><use href="#icon-close"/></svg>';
  close.addEventListener('click', event => {
    event.stopPropagation();
    if (typeof popup.requestClose === 'function') popup.requestClose();
    else if (popup.dispatchEvent(new Event('cancel', { cancelable: true }))) popup.close();
  });
  popup.classList.add('eddy-popup-with-close');
  popup.prepend(close);
};
document.querySelectorAll('dialog').forEach(window.addEddyPopupClose);
document.addEventListener('visibilitychange', planFramePoll);
window.EddyMobile?.pageReady?.();
connect();

const fullscreenPhoto = byId('fullscreenPhoto');
const fullPhotoImage = fullscreenPhoto.querySelector('img');
const fullPhotoMotion = byId('fullPhotoMotion');
const photoPointers = new Map();
let photoScale = 1;
let photoX = 0;
let photoY = 0;
let photoGesture = false;
let photoStart;

function placeFullscreenPhoto(scale, x, y) {
  photoScale = Math.min(5, Math.max(1, scale));
  const rect = fullscreenPhoto.getBoundingClientRect();
  const maxX = rect.width * (photoScale - 1) / 2;
  const maxY = rect.height * (photoScale - 1) / 2;
  photoX = Math.max(-maxX, Math.min(maxX, x));
  photoY = Math.max(-maxY, Math.min(maxY, y));
  fullPhotoImage.style.transform = fullPhotoMotion.style.transform = 'translate(' + photoX + 'px, ' + photoY + 'px) scale(' + photoScale + ')';
}

function openFullscreenPhoto() {
  if (!selection || selection.area !== 'photos') return;
  fullPhotoImage.src = previewImage.src;
  fullPhotoImage.alt = previewImage.alt;
  fullPhotoImage.hidden = false;
  fullscreenPhoto.showModal();
  if (!previewMotion.hidden) {
    previewMotion.pause();
    startPhotoMotion(fullPhotoMotion, fullPhotoImage, selection.item.url + '/motion');
  }
  window.EddyMobile?.tabletViewerFullscreen?.(true);
}
previewImage.addEventListener('click', openFullscreenPhoto);
previewMotion.addEventListener('click', openFullscreenPhoto);
fullscreenPhoto.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  const point = [event.clientX, event.clientY];
  if (!photoPointers.size) {
    photoGesture = false;
    photoStart = point;
  } else photoGesture = true;
  photoPointers.set(event.pointerId, point);
  fullscreenPhoto.setPointerCapture(event.pointerId);
});
fullscreenPhoto.addEventListener('pointermove', event => {
  const previous = photoPointers.get(event.pointerId);
  if (!previous) return;
  const point = [event.clientX, event.clientY];
  photoPointers.set(event.pointerId, point);
  if (photoPointers.size === 1) {
    if (Math.hypot(point[0] - photoStart[0], point[1] - photoStart[1]) > 8) photoGesture = true;
    if (photoGesture) placeFullscreenPhoto(photoScale, photoX + point[0] - previous[0], photoY + point[1] - previous[1]);
  } else if (photoPointers.size === 2) {
    const other = [...photoPointers.entries()].find(([id]) => id !== event.pointerId)[1];
    const distance = Math.hypot(previous[0] - other[0], previous[1] - other[1]);
    if (distance < 1) return;
    const rect = fullscreenPhoto.getBoundingClientRect();
    const scale = Math.min(5, Math.max(1, photoScale * Math.hypot(point[0] - other[0], point[1] - other[1]) / distance));
    const ratio = scale / photoScale;
    const centerX = (previous[0] + other[0]) / 2 - rect.left - rect.width / 2;
    const centerY = (previous[1] + other[1]) / 2 - rect.top - rect.height / 2;
    placeFullscreenPhoto(scale, centerX + (photoX - centerX) * ratio + (point[0] - previous[0]) / 2,
      centerY + (photoY - centerY) * ratio + (point[1] - previous[1]) / 2);
  }
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  fullscreenPhoto.addEventListener(type, event => photoPointers.delete(event.pointerId));
}
fullscreenPhoto.addEventListener('click', () => { if (!photoGesture) fullscreenPhoto.close(); });
fullscreenPhoto.addEventListener('close', () => {
  photoPointers.clear();
  photoGesture = false;
  placeFullscreenPhoto(1, 0, 0);
  fullPhotoImage.removeAttribute('src');
  stopPhotoMotion(fullPhotoMotion);
  if (dialog.open && !previewMotion.hidden) previewMotion.play().catch(() => {});
  window.EddyMobile?.tabletViewerFullscreen?.(false);
});
