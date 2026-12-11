'use strict';

const http = require('node:http');
const { networkInterfaces } = require('node:os');
const { randomBytes } = require('node:crypto');

const PORT = 18768;
const LEASE = 180000;
const privateIPv4 = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/;

function devicePresence() {
  const devices = new Map();
  const probes = new Map();
  let listener;
  let lanAddress;
  let bound = false;

  function prune() {
    const now = Date.now();
    for (const [id, device] of devices) if (device.seen < now - LEASE) devices.delete(id);
    for (const [token, probe] of probes) if (probe.expires < now) probes.delete(token);
  }

  function start() {
    const address = (networkInterfaces().wlan0 || []).find(item => item.family === 'IPv4' && privateIPv4.test(item.address))?.address;
    if (address === lanAddress && listener) return;
    listener?.close();
    listener = null;
    bound = false;
    lanAddress = address;
    if (!address) return;
    const instance = http.createServer((request, response) => {
      const match = request.method === 'GET' && /^\/presence\/([a-f0-9]{32})$/.exec(request.url);
      const probe = match && probes.get(match[1]);
      if (!probe || probe.expires < Date.now()) { response.writeHead(404).end(); return; }
      probes.delete(match[1]);
      const device = devices.get(probe.id);
      if (device) device.localUntil = Date.now() + 75000;
      response.writeHead(204, { Connection: 'close' }).end();
    });
    instance.headersTimeout = 4000;
    instance.on('error', () => { if (listener === instance) { listener = null; bound = false; } });
    instance.listen(PORT, address, () => { if (listener === instance) bound = true; });
    listener = instance;
  }

  return {
    heartbeat(id, name, wifi) {
      prune();
      const last = devices.get(id);
      if (!last && devices.size >= 100) return {};
      const device = { name, seen: Date.now(), localUntil: wifi ? last?.localUntil : 0 };
      devices.set(id, device);
      if (!wifi) return {};
      start();
      if (!bound || probes.size >= 150) return {};
      const token = randomBytes(16).toString('hex');
      probes.set(token, { id, expires: Date.now() + 15000 });
      return { lanAddress, port: PORT, token };
    },
    list() {
      prune();
      const now = Date.now();
      return Array.from(devices.values(), device => ({ name: device.name, local: device.localUntil > now }))
        .sort((a, b) => a.name.localeCompare(b.name, 'pt'));
    },
    close() { listener?.close(); }
  };
}

module.exports = { devicePresence };
