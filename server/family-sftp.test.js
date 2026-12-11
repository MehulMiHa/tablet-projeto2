'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { generateKeyPairSync } = require('node:crypto');
const { Client } = require('ssh2');
const { FamilyFiles } = require('./family-files');
const { startFamilySftp } = require('./family-sftp');

test('an SFTP client can manage files through the Eddy catalogue', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'eddy-sftp-'));
  const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
  const store = new FamilyFiles(directory, { maxFileBytes: 1024 ** 2 });
  const server = startFamilySftp(store, { host: '127.0.0.1', port: 0, hostKey, password: 'test-password' });
  const client = new Client();
  try {
    await once(server, 'listening');
    client.connect({ host: '127.0.0.1', port: server.address().port, username: 'familia', password: 'test-password' });
    await once(client, 'ready');
    const sftp = await new Promise((resolve, reject) => client.sftp((error, value) => error ? reject(error) : resolve(value)));
    const call = (method, ...args) => new Promise((resolve, reject) => sftp[method](...args, (error, value) => error ? reject(error) : resolve(value)));
    await call('mkdir', '/Teste');
    await call('writeFile', '/Teste/original.txt', Buffer.from('Olá Eddy'));
    assert.equal(String(await call('readFile', '/Teste/original.txt')), 'Olá Eddy');
    await call('rename', '/Teste/original.txt', '/Teste/renomeado.txt');
    const folder = (await store.list(true)).folders[0];
    assert.equal((await store.list(true, folder.id)).files[0].name, 'renomeado.txt');
    await call('unlink', '/Teste/renomeado.txt');
    await call('rmdir', '/Teste');
    assert.deepEqual((await store.list(true)).folders, []);
  } finally {
    client.end();
    server.closeClients();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
});
