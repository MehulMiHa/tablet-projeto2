'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { RockyCamera } = require('./rocky-camera');
const { createApp } = require('./server');

test('PIN validation, private storage and no disclosure through status', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'eddy-camera-test-'));
  t.after(() => fs.rm(home, {recursive:true,force:true}));
  const camera = new RockyCamera({home});
  await assert.rejects(camera.setPin('1; not a pin'), e => e.status === 400);
  const pin = '481629';
  await camera.setPin(pin);
  const status = await camera.status();
  assert.deepEqual(status, {configured:true, available:false});
  assert.equal(JSON.stringify(status).includes(pin), false);
  if (process.platform !== 'win32') assert.equal((await fs.stat(camera.pinFile)).mode & 0o777, 0o600);
  await camera.stop();
  assert.equal(await fs.readFile(camera.pinFile, 'utf8'), pin);
});

test('camera routes reject cross-site access and keep PIN out of responses', async t => {
  const calls = [];
  const camera = {
    status: async () => ({configured:false,available:true}),
    setPin: async pin => calls.push(['pin',pin]),
    start: async () => calls.push(['start']),
    stop: async () => calls.push(['stop']),
    video: async response => response.end('frame')
  };
  const robot = {call:async()=>({}),close:async()=>{}};
  const home = {watchHue:()=>{},close:()=>{}};
  const app = createApp({}, {robot,home,rockyCamera:camera,persist:false});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  t.after(()=>app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const denied = await fetch(base+'/api/rocky-camera/pin',{method:'PUT',headers:{origin:'https://evil.invalid','content-type':'application/json'},body:JSON.stringify({pin:'123456'})});
  assert.equal(denied.status,403); assert.equal(calls.length,0);
  const metadataDenied = await fetch(base+'/api/rocky-camera/video',{headers:{'sec-fetch-site':'cross-site'}});
  assert.equal(metadataDenied.status,403); assert.equal(calls.length,0);
  const saved = await fetch(base+'/api/rocky-camera/pin',{method:'PUT',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify({pin:'123456'})});
  assert.equal(saved.status,200); assert.equal((await saved.text()).includes('123456'),false);
  assert.deepEqual(calls,[['pin','123456']]);
});
