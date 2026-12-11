'use strict';

const { Server, utils } = require('ssh2');
const { createHash, timingSafeEqual } = require('node:crypto');
const { PassThrough } = require('node:stream');
const path = require('node:path').posix;

const { STATUS_CODE: status, OPEN_MODE: mode } = utils.sftp;
const hash = value => createHash('sha256').update(value).digest();
const types = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', heic: 'image/heic', mp4: 'video/mp4', mov: 'video/quicktime', pdf: 'application/pdf',
  txt: 'text/plain', mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg',
  opus: 'audio/ogg', aac: 'audio/aac', m4a: 'audio/mp4' };
function attrs(item) {
  const timestamp = Math.floor((Date.parse(item.updatedAt || item.createdAt) || Date.now()) / 1000);
  return { mode: item.folder ? 0o40700 : 0o100600, size: item.size || 0,
    uid: 1000, gid: 1000, atime: timestamp, mtime: timestamp };
}

function serve(sftp, store) {
  const handles = new Map();
  let sequence = 0;
  let queue = Promise.resolve();
  sftp.on('error', () => {});
  sftp.on('close', () => {
    for (const entry of handles.values()) {
      entry.stream?.destroy(new Error('Ligação interrompida'));
      entry.file?.close().catch(() => {});
    }
    handles.clear();
  });
  function register(event, operation) {
    sftp.on(event, (id, ...args) => {
      queue = queue.then(() => operation(id, ...args)).catch(error => {
        sftp.status(id, error.status === 404 ? status.NO_SUCH_FILE : status.FAILURE);
      });
    });
  }
  async function locate(value, parentOnly = false) {
    const parts = path.resolve('/', value).split('/').filter(Boolean);
    const name = parentOnly ? parts.pop() : null;
    let item = { id: null, folder: true };
    for (const segment of parts) {
      if (!item.folder) throw Object.assign(new Error(), { status: 404 });
      const listing = await store.list(true, item.id);
      item = listing.folders.find(folder => folder.name === segment);
      if (item) item = { ...item, folder: true };
      else item = listing.files.find(file => file.name === segment);
      if (!item) throw Object.assign(new Error(), { status: 404 });
    }
    if (parentOnly && (!item.folder || !name)) throw new Error('Destino inválido');
    return parentOnly ? { parent: item.id, name } : item;
  }
  function handle(id, entry) {
    if (handles.size >= 32) throw new Error('Demasiados ficheiros abertos');
    const key = Buffer.alloc(4);
    key.writeUInt32BE(++sequence);
    handles.set(key.toString('hex'), entry);
    sftp.handle(id, key);
  }
  function get(key) {
    const entry = handles.get(key.toString('hex'));
    if (!entry) throw new Error('Ficheiro fechado');
    return entry;
  }
  const ok = id => sftp.status(id, status.OK);
  register('REALPATH', (id, value) => sftp.name(id, [{ filename: path.resolve('/', value), longname: path.resolve('/', value), attrs: attrs({ folder: true }) }]));
  for (const event of ['STAT', 'LSTAT']) register(event, async (id, value) => sftp.attrs(id, attrs(await locate(value))));
  register('FSTAT', (id, key) => sftp.attrs(id, attrs(get(key).item || {})));
  register('OPENDIR', async (id, value) => {
    const item = await locate(value);
    if (!item.folder) throw new Error('Não é uma pasta');
    const listing = await store.list(true, item.id);
    handle(id, { entries: [...listing.folders.map(f => ({ ...f, folder: true })), ...listing.files] });
  });
  register('READDIR', (id, key) => {
    const { entries } = get(key);
    if (!entries.length) return sftp.status(id, status.EOF);
    sftp.name(id, entries.splice(0, 50).map(item => ({ filename: item.name, longname: item.name, attrs: attrs(item) })));
  });
  register('OPEN', async (id, value, flags) => {
    if (handles.size >= 32) throw new Error('Demasiados ficheiros abertos');
    if (flags & mode.WRITE) {
      if (!(flags & mode.CREAT) || flags & (mode.APPEND | mode.READ)) throw new Error('Modo de escrita indisponível');
      const { parent, name } = await locate(value, true);
      const stream = new PassThrough();
      stream.on('error', () => {});
      stream.headers = { 'x-file-name': encodeURIComponent(name),
        'content-type': types[path.extname(name).slice(1).toLowerCase()] || 'application/octet-stream' };
      if (parent) stream.headers['x-folder-id'] = parent;
      const entry = { stream, offset: 0 };
      entry.result = store.upload(stream, true).then(() => true, () => {
        stream.destroy(new Error('Envio recusado'));
        return false;
      });
      handle(id, entry);
    } else {
      const item = await locate(value);
      const { file } = await store.open(item.id);
      handle(id, { file, item });
    }
  });
  register('READ', async (id, key, offset, length) => {
    const data = Buffer.alloc(Math.min(length, 65536));
    const { bytesRead } = await get(key).file.read(data, 0, data.length, offset);
    if (!bytesRead) return sftp.status(id, status.EOF);
    sftp.data(id, data.subarray(0, bytesRead));
  });
  register('WRITE', async (id, key, offset, data) => {
    const entry = get(key);
    if (!entry.stream || entry.stream.destroyed || offset !== entry.offset) throw new Error('Escrita inválida');
    await new Promise((resolve, reject) => entry.stream.write(data, error => error ? reject(error) : resolve()));
    entry.offset += data.length;
    ok(id);
  });
  register('CLOSE', async (id, key) => {
    const entry = get(key);
    handles.delete(key.toString('hex'));
    if (entry.file) await entry.file.close();
    if (entry.stream) {
      entry.stream.end();
      if (!await entry.result) throw new Error('Envio recusado');
    }
    ok(id);
  });
  register('MKDIR', async (id, value) => {
    const { parent, name } = await locate(value, true);
    await store.createFolder({ parentId: parent, name });
    ok(id);
  });
  register('RENAME', async (id, from, to) => {
    const item = await locate(from);
    if (!item.id) throw new Error('Raiz protegida');
    const { parent, name } = await locate(to, true);
    await store.change(item.id, !!item.folder, { parentId: parent, name });
    ok(id);
  });
  for (const event of ['REMOVE', 'RMDIR']) register(event, async (id, value) => {
    const item = await locate(value);
    if (!item.id || !!item.folder !== (event === 'RMDIR')) throw new Error('Tipo inválido');
    if (item.folder) await store.removeFolder(item.id, false);
    else await store.remove(item.id);
    ok(id);
  });
  for (const event of ['SETSTAT', 'FSETSTAT', 'READLINK', 'SYMLINK', 'EXTENDED']) {
    register(event, id => sftp.status(id, status.OP_UNSUPPORTED));
  }
}

function startFamilySftp(store, { host, port, hostKey, password }) {
  const clients = new Set();
  const expected = hash(password);
  const server = new Server({ hostKeys: [hostKey] }, client => {
    if (clients.size >= 8) { client.on('error', () => {}); client.end(); return; }
    clients.add(client);
    let attempts = 0;
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    client.on('authentication', ctx => {
      if (ctx.method === 'password' && ctx.username === 'familia' &&
          timingSafeEqual(hash(ctx.password), expected)) return ctx.accept();
      ctx.reject(['password']);
      if (ctx.method !== 'none' && ++attempts >= 3) client.end();
    });
    client.on('ready', () => client.on('session', accept => {
      accept().on('sftp', acceptSftp => serve(acceptSftp(), store));
    }));
  });
  server.closeClients = () => { for (const client of clients) client.end(); };
  server.on('error', error => console.error('SFTP Família:', error.code || error.name));
  server.listen(port, host);
  return server;
}

module.exports = { startFamilySftp };
