'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { ApiError } = require('./jobs');

const PHOTO_ID = /^[0-9a-f]{32}$/;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_MOTION_BYTES = 24 * 1024 * 1024;
const maxFrameUpload = headers => headers['x-eddy-still-length'] ? MAX_UPLOAD_BYTES + MAX_MOTION_BYTES : MAX_UPLOAD_BYTES;
const MAX_PHOTOS = 300;
const MAX_ALBUM_BYTES = 512 * 1024 * 1024;
const EMPTY_STATE = { enabled: false, photos: [], revision: 'initial' };
const DURATIONS = [30, 60, 180, 480];

function jpegSize(image) {
  const invalid = () => new ApiError('A fotografia JPEG está incompleta ou não é válida.', 422);
  if (image.length < 4 || image.readUInt16BE(0) !== 0xffd8) throw invalid();
  let offset = 2;
  let size = null;
  let quantization = false;
  let huffman = false;
  let scanned = false;
  while (offset < image.length) {
    if (image[offset++] !== 0xff) throw invalid();
    while (image[offset] === 0xff) offset++;
    const marker = image[offset++];
    if (marker === 0xd9) {
      if (size && scanned) return { ...size, end: offset };
      throw invalid();
    }
    if (offset + 2 > image.length) throw invalid();
    const length = image.readUInt16BE(offset);
    const end = offset + length;
    if (length < 2 || end > image.length) throw invalid();

    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (size || length < 8 || image[offset + 2] !== 8) throw invalid();
      const height = image.readUInt16BE(offset + 3);
      const width = image.readUInt16BE(offset + 5);
      const components = image[offset + 7];
      if (!width || !height || ![1, 3, 4].includes(components) || length !== 8 + 3 * components) throw invalid();
      if (width > 4096 || height > 4096 || width * height > 16_000_000) {
        throw new ApiError('A fotografia excede a resolução máxima. Reduz o tamanho e volta a enviar.', 422);
      }
      size = { width, height };
    } else if (marker === 0xdb) {
      if (length < 67) throw invalid();
      quantization = true;
    } else if (marker === 0xc4) {
      if (length < 20) throw invalid();
      huffman = true;
    } else if (marker === 0xda) {
      if (!size || !quantization || !huffman || length < 8) throw invalid();
      const scanComponents = image[offset + 2];
      if (scanComponents < 1 || scanComponents > 4 || length !== 6 + 2 * scanComponents) throw invalid();
      // Entropy-coded bytes use FF00 for an escaped FF and may contain restart markers.
      offset = end;
      let hasData = false;
      for (;;) {
        const next = image.indexOf(0xff, offset);
        if (next === -1) throw invalid();
        hasData = hasData || next > offset || image[next + 1] === 0;
        const following = image[next + 1];
        if (following === 0 || (following >= 0xd0 && following <= 0xd7)) {
          offset = next + 2;
        } else {
          if (!hasData) throw invalid();
          offset = next;
          break;
        }
      }
      scanned = true;
      continue;
    } else if (marker !== 0xdd && marker !== 0xfe && !(marker >= 0xe0 && marker <= 0xef)) {
      throw invalid();
    }
    offset = end;
  }
  throw invalid();
}

function photoName(encoded) {
  let name = '';
  if (typeof encoded === 'string') {
    try { name = decodeURIComponent(encoded).normalize('NFC'); } catch { /* Missing or invalid upload label. */ }
  }
  const safe = name.replace(/[\\/]/g, '_').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return Array.from(safe).slice(0, 120).join('') || 'Fotografia';
}

async function uploadImage(request) {
  const mime = (request.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (mime !== 'image/jpeg') throw new ApiError('Envia a fotografia em formato JPEG.', 415);
  const limit = maxFrameUpload(request.headers);
  const tooLarge = () => new ApiError('O ficheiro excede o limite de envio da Moldura.', 413);
  if (Number(request.headers['content-length']) > limit) throw tooLarge();
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

async function writeAtomic(filename, data) {
  const pending = `${filename}.${randomUUID()}.tmp`;
  try {
    const file = await fs.open(pending, 'wx', 0o600);
    try {
      await file.writeFile(data);
      await file.sync();
    } finally { await file.close(); }
    await fs.rename(pending, filename);
  } catch (error) {
    await fs.unlink(pending).catch(() => {});
    throw error;
  }
}

class FrameStore {
  constructor(directory, { now = Date.now, schedule = setTimeout, cancel = clearTimeout, onExpire = () => {} } = {}) {
    this.directory = directory;
    this.manifest = path.join(directory, 'album.json');
    this.state = null;
    this.pending = Promise.resolve();
    this.now = now;
    this.schedule = schedule;
    this.cancel = cancel;
    this.onExpire = onExpire;
    this.expiration = null;
    this.closed = false;
  }

  imagePath(id) { return path.join(this.directory, `${id}.jpg`); }

  async load() {
    if (this.state) return;
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    let contents;
    try { contents = await fs.readFile(this.manifest, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const state = contents === undefined ? EMPTY_STATE : JSON.parse(contents);
    if (!state || typeof state.enabled !== 'boolean' || typeof state.revision !== 'string' ||
        !Array.isArray(state.photos) || state.photos.some(photo => !photo || !PHOTO_ID.test(photo.id) ||
          typeof photo.name !== 'string' || !Number.isInteger(photo.bytes) || photo.bytes < 1)) {
      throw new Error('O catálogo da moldura não está legível.');
    }
    const photos = new Set(state.photos.map(photo => `${photo.id}.jpg`));
    // A restart between image and catalog updates can leave an unused image or temporary file.
    for (const filename of await fs.readdir(this.directory)) {
      const orphan = /^[0-9a-f]{32}\.jpg$/.test(filename) && !photos.has(filename);
      const temporary = /^(?:album\.json|[0-9a-f]{32}\.jpg)\.[0-9a-f-]{36}\.tmp$/.test(filename);
      if (orphan || temporary) await fs.unlink(path.join(this.directory, filename)).catch(() => {});
    }
    this.state = { ...state, durationMinutes: DURATIONS.includes(state.durationMinutes) ? state.durationMinutes : 30,
      expiresAt: Number.isSafeInteger(state.expiresAt) && state.expiresAt > 0 ? state.expiresAt : null,
      presentationRevision: typeof state.presentationRevision === 'string' ? state.presentationRevision : 'initial' };
    if (this.state.enabled && !this.state.expiresAt) {
      this.state = { ...this.state, expiresAt: this.now() + this.state.durationMinutes * 60000, revision: randomUUID() };
      await writeAtomic(this.manifest, JSON.stringify(this.state));
    }
    this.planExpiration();
  }

  perform(operation) {
    const next = this.pending.then(async () => {
      await this.load();
      if (this.state.enabled && this.state.expiresAt && this.state.expiresAt <= this.now()) {
        const expired = await this.save({ enabled: false, expiresAt: null, presentationRevision: randomUUID() });
        this.onExpire(expired);
      }
      return operation();
    });
    this.pending = next.catch(() => {});
    return next;
  }

  snapshot() {
    const { enabled, revision, photos, durationMinutes, expiresAt, presentationRevision, tabletSettings } = this.state;
    return {
      enabled, revision, durationMinutes, expiresAt, presentationRevision, serverNow: this.now(),
      ...(tabletSettings ? { tabletSettings } : {}),
      photos: photos.map(({ id, name, width, height, stillBytes }) => ({ id, name, width, height, url: `/api/frame/photos/${id}`, ...(stillBytes ? { motion: true } : {}) }))
    };
  }

  async save(changes) {
    const state = { ...this.state, ...changes, revision: randomUUID() };
    await writeAtomic(this.manifest, JSON.stringify(state));
    this.state = state;
    this.planExpiration();
    return this.snapshot();
  }

  planExpiration() {
    if (this.expiration) this.cancel(this.expiration);
    this.expiration = null;
    if (this.closed || !this.state?.enabled || !this.state.expiresAt) return;
    this.expiration = this.schedule(() => {
      this.expiration = null;
      this.perform(() => this.snapshot()).catch(() => {
        if (!this.closed) this.expiration = this.schedule(() => this.planExpiration(), 5000);
      });
    }, Math.max(0, this.state.expiresAt - this.now()));
    this.expiration?.unref?.();
  }

  list() { return this.perform(() => this.snapshot()); }

  setTabletSettings(data) {
    const keys = Object.keys(data);
    if (!keys.length || keys.some(key => !['sleepMinutes', 'microphone', 'camera', 'eddy', 'darkMode'].includes(key)) ||
        ('sleepMinutes' in data && ![5, 10, 20, 30, 60, 120].includes(data.sleepMinutes)) ||
        ('microphone' in data && typeof data.microphone !== 'boolean') ||
        ('camera' in data && typeof data.camera !== 'boolean') ||
        ('eddy' in data && typeof data.eddy !== 'boolean') ||
        ('darkMode' in data && typeof data.darkMode !== 'boolean')) throw new ApiError('Definições inválidas.');
    return this.perform(() => this.save({ tabletSettings: { ...this.state.tabletSettings, ...data } }));
  }

  setEnabled(enabled, durationMinutes) {
    if (typeof enabled !== 'boolean' || durationMinutes !== undefined && !DURATIONS.includes(durationMinutes)) throw new ApiError('Escolhe 30 minutos, 1, 3 ou 8 horas para a moldura.');
    return this.perform(() => {
      const duration = durationMinutes ?? this.state.durationMinutes;
      return this.save({ enabled, durationMinutes: duration, expiresAt: enabled ? this.now() + duration * 60000 : null, presentationRevision: randomUUID() });
    });
  }

  close() { this.closed = true; if (this.expiration) this.cancel(this.expiration); this.expiration = null; }

  add(image, encodedName, stillLength) {
    let stillBytes = stillLength === undefined ? 0 : Number(stillLength);
    if (stillLength !== undefined && (!Number.isSafeInteger(stillBytes) || stillBytes < 4 ||
        stillBytes > MAX_UPLOAD_BYTES || image.length - stillBytes < 16 || image.length - stillBytes > MAX_MOTION_BYTES ||
        image.toString('ascii', stillBytes + 4, stillBytes + 8) !== 'ftyp')) {
      throw new ApiError('A fotografia em movimento está incompleta.', 422);
    }
    const { end, ...size } = jpegSize(stillBytes ? image.subarray(0, stillBytes) : image);
    // Android JPEG encoders can append HDR gain maps after the primary image.
    if (stillBytes && end < stillBytes) {
      image = Buffer.concat([image.subarray(0, end), image.subarray(stillBytes)]);
      stillBytes = end;
    } else if (!stillBytes && end < image.length) {
      image = image.subarray(0, end);
    }
    return this.perform(async () => {
      const { photos } = this.state;
      for (const photo of photos) {
        if (photo.bytes !== image.length) continue;
        const existing = await fs.readFile(this.imagePath(photo.id));
        if (existing.equals(image)) return { ...this.snapshot(), duplicate: true };
      }
      if (stillBytes) {
        const name = photoName(encodedName);
        for (const photo of photos) {
          if (photo.stillBytes || photo.name !== name || photo.bytes !== stillBytes) continue;
          const file = this.imagePath(photo.id);
          const existing = (await fs.readFile(file)).subarray(0, photo.bytes);
          if (!existing.equals(image.subarray(0, stillBytes))) continue;
          const total = photos.reduce((sum, item) => sum + item.bytes, image.length - stillBytes);
          if (total > MAX_ALBUM_BYTES) throw new ApiError('O álbum está cheio.', 409);
          await writeAtomic(file, image);
          try {
            return await this.save({ photos: photos.map(item => item === photo
              ? { ...photo, bytes: image.length, stillBytes } : item) });
          } catch (error) {
            await writeAtomic(file, existing).catch(() => {});
            throw error;
          }
        }
      }
      const bytes = photos.reduce((total, photo) => total + photo.bytes, image.length);
      if (photos.length >= MAX_PHOTOS || bytes > MAX_ALBUM_BYTES) {
        throw new ApiError('O álbum está cheio. Apaga algumas fotografias antes de adicionar outras.', 409);
      }
      const id = randomBytes(16).toString('hex');
      const file = this.imagePath(id);
      await writeAtomic(file, image);
      try {
        return await this.save({ photos: [...photos, { id, name: photoName(encodedName), bytes: image.length, ...(stillBytes ? { stillBytes } : {}), ...size }] });
      } catch (error) {
        await fs.unlink(file).catch(() => {});
        throw error;
      }
    });
  }

  remove(id) {
    return this.perform(async () => {
      const photos = this.state.photos.filter(photo => photo.id !== id);
      if (photos.length === this.state.photos.length) throw new ApiError('Fotografia não encontrada.', 404);
      const result = await this.save({ photos });
      // The catalog is authoritative; a deleted photo can no longer be served even if unlink fails.
      await fs.unlink(this.imagePath(id)).catch(() => {});
      return result;
    });
  }

  open(id, part) {
    return this.perform(async () => {
      const photo = this.state.photos.find(item => item.id === id);
      if (!photo) throw new ApiError('Fotografia não encontrada.', 404);
      if (part === 'motion' && !photo.stillBytes) throw new ApiError('A foto não tem vídeo.', 404);
      try {
        const file = await fs.open(this.imagePath(id), 'r');
        return part ? { file, start: part === 'motion' ? photo.stillBytes : 0,
          end: part === 'still' && photo.stillBytes ? photo.stillBytes - 1 : photo.bytes - 1 } : file;
      }
      catch (error) { if (error.code === 'ENOENT') throw new ApiError('Fotografia não encontrada.', 404); throw error; }
    });
  }
}

module.exports = { FrameStore, PHOTO_ID, MAX_UPLOAD_BYTES, maxFrameUpload, uploadImage, writeAtomic };
