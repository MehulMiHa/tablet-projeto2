'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, timingSafeEqual } = require('node:crypto');
const { isIPv4 } = require('node:net');
const { maxFrameUpload } = require('./frame-store');
const { familyRoute, serveFamily } = require('./family-files');
const { ApiError } = require('./jobs');
const { pairedTablet } = require('./tablet-pairing');

const PORT = 8787;
const LOOPBACK = '127.0.0.1';
const CONFIG_FILE = 'frame-admin.json';
const AUTH_FAILURE_LIMIT = 20;
const AUTH_WINDOW_MS = 30000;
const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/shortcut-walkie.webp', ['shortcut-walkie.webp', 'image/webp']],
  ['/shortcut-remote.webp', ['shortcut-remote.webp', 'image/webp']],
  ['/frame-admin.css', ['frame-admin.css', 'text/css; charset=utf-8']],
  ['/eddy-call.js', ['../../assets/eddy-call.js', 'application/javascript; charset=utf-8']],
  ['/eddy-call.css', ['../../assets/eddy-call.css', 'text/css; charset=utf-8']],
  ['/frame-admin.js', ['frame-admin.js', 'application/javascript; charset=utf-8']],
  ['/eddy-icon.svg', ['eddy-icon.svg', 'image/svg+xml']],
  ['/eddy-portrait.js', ['../../assets/eddy-portrait.js', 'application/javascript; charset=utf-8']],
]);
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};

function tailscaleAddress(address) {
  if (typeof address !== 'string' || !isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 100 && second >= 64 && second <= 127;
}

function readConfig(dataDirectory) {
  const file = path.join(dataDirectory, CONFIG_FILE);
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!validHash(config?.passwordHash) || (config.familyPasswordHash != null && !validHash(config.familyPasswordHash)) ||
      (config.address != null && !tailscaleAddress(config.address))) {
    throw new Error('Configuração de acesso às fotos inválida.');
  }
  const keyFile = path.join(dataDirectory, 'tablet-view-key-hash');
  if (fs.existsSync(keyFile)) {
    const hash = fs.readFileSync(keyFile, 'utf8').trim();
    if (validHash(hash)) config.tabletViewKeyHash = hash;
  }
  return config;
}

function frameAdminAddress(dataDirectory) {
  try {
    const address = readConfig(dataDirectory)?.address;
    return address ? `http://${address}:${PORT}/` : null;
  } catch { return null; }
}

function validHash(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }

function accountRole(header, passwordHash, familyPasswordHash) {
  if (typeof header !== 'string' || header.length > 200 || !/^Basic [a-z0-9+/]+={0,2}$/i.test(header)) return null;
  const login = Buffer.from(header.slice(6), 'base64');
  const digest = createHash('sha256').update(login).digest();
  const owner = timingSafeEqual(digest, passwordHash);
  const family = familyPasswordHash && timingSafeEqual(digest, familyPasswordHash);
  if (owner) return 'owner';
  return family ? 'family' : null;
}

function send(response, status, message) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify({ error: message }));
}

function photoRoute(url, method) {
  if (url === '/api/frame' || url === '/api/frame/revision') return method === 'GET';
  if (url === '/api/frame/settings' || url === '/api/frame/tablet-settings') return method === 'PUT';
  if (url === '/api/frame/photos') return method === 'POST';
  if (/^\/api\/frame\/photos\/[0-9a-f]{32}\/motion$/.test(url)) return method === 'GET';
  return /^\/api\/frame\/photos\/[0-9a-f]{32}$/.test(url) && (method === 'GET' || method === 'DELETE');
}

function proxy(request, response, panelPort, internalPath = request.url) {
  const headers = {};
  const jsonLimit = internalPath === '/api/assistant/call-phone' ? 65536 : internalPath === '/api/assistant/tablet-photos' ? 12000 : 2048;
  const settings = internalPath !== request.url || request.method === 'PUT' && photoRoute(request.url, 'PUT');
  if (settings) {
    if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) { send(response, 415, 'Definição inválida.'); return; }
    if (Number(request.headers['content-length']) > jsonLimit) { send(response, 413, 'Definição demasiado grande.'); return; }
    headers['Content-Type'] = 'application/json';
  } else if (request.method === 'POST') {
    const size = Number(request.headers['content-length']);
    if (Number.isFinite(size) && size > maxFrameUpload(request.headers)) { send(response, 413, 'A foto é demasiado grande.'); return; }
    if (request.headers['content-type'] !== 'image/jpeg') { send(response, 415, 'Escolhe uma foto em formato JPEG.'); return; }
    headers['Content-Type'] = 'image/jpeg';
    if (request.headers['content-length']) headers['Content-Length'] = request.headers['content-length'];
    if (request.headers['x-eddy-still-length']) headers['X-Eddy-Still-Length'] = request.headers['x-eddy-still-length'];
    if (request.headers['x-photo-name']) headers['X-Photo-Name'] = request.headers['x-photo-name'];
  }
  if (request.method === 'GET' && request.headers.range && internalPath.endsWith('/motion')) headers.Range = request.headers.range;
  const upstream = http.request({ hostname: LOOPBACK, port: panelPort, path: internalPath, method: request.method, headers }, incoming => {
    const outgoing = { 'Content-Type': incoming.headers['content-type'] || 'application/octet-stream', 'Cache-Control': 'no-store' };
    for (const name of ['content-length', 'content-range', 'accept-ranges']) {
      if (incoming.headers[name] !== undefined) outgoing[name] = incoming.headers[name];
    }
    response.writeHead(incoming.statusCode, outgoing);
    incoming.on('error', () => response.destroy());
    incoming.pipe(response);
  });
  upstream.setTimeout(30000, () => upstream.destroy());
  upstream.on('error', () => {
    if (!response.headersSent) send(response, 502, 'O Eddy está a iniciar. Tenta novamente daqui a pouco.');
    else response.destroy();
  });
  response.on('close', () => upstream.destroy());
  request.on('error', () => upstream.destroy());
  if (settings) {
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > jsonLimit) { if (!response.headersSent) send(response, 413, 'Definição demasiado grande.'); upstream.destroy(); return; }
      upstream.write(chunk);
    });
    request.on('end', () => { if (size <= jsonLimit) upstream.end(); });
  } else if (request.method === 'POST') request.pipe(upstream);
  else upstream.end();
}

function createFrameAdminServer({ config, panelPort, familyFiles, familySftp, callRelay, now = Date.now, authState = { failures: 0, windowEnd: 0 } }) {
  const passwordHash = Buffer.from(config.passwordHash, 'hex');
  const familyPasswordHash = config.familyPasswordHash ? Buffer.from(config.familyPasswordHash, 'hex') : null;
  // Both listeners share one short authentication window. Never trust forwarded-IP headers.
  const server = http.createServer(async (request, response) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
    const host = request.headers.host;
    const port = server.address().port;
    const allowedHosts = [`${LOOPBACK}:${port}`, `localhost:${port}`];
    if (config.address) allowedHosts.push(`${config.address}:${port}`);
    if (!allowedHosts.includes(host)) { send(response, 403, 'Abre o endereço da moldura.'); return; }
    const origin = request.headers.origin;
    if ((origin && origin !== `http://${host}`) ||
        (request.url.startsWith('/api/') && request.headers['sec-fetch-site'] === 'cross-site')) {
      send(response, 403, 'Origem não autorizada.');
      return;
    }
    const asset = request.method === 'GET' && ASSETS.get(request.url);
    const isPhotoRoute = photoRoute(request.url, request.method);
    const isFamilyRoute = familyFiles && familyRoute(request.url, request.method);
    const isSessionRoute = request.method === 'GET' && request.url === '/api/session';
    const tabletAction = request.method === 'POST' && (
      request.url === '/api/eddy-call' ? '/api/assistant/call-phone' :
      request.url === '/api/room-remote' ? '/api/assistant/room-remote' :
      request.url === '/api/tablet-demo' ? '/api/assistant/start-room-demo' :
      request.url === '/api/tablet-photos' ? '/api/assistant/tablet-photos' :
      request.url === '/api/tablet-media' ? '/api/assistant/tablet-media' :
      request.url === '/api/tablet-announce' ? '/api/assistant/tablet-announce' : null
    );
    const presence = request.method === 'POST' && request.url === '/api/phone-presence';
    const pairing = request.method === 'POST' && request.url === '/api/tablet-pair';
    if (!asset && !presence && !pairing && !isPhotoRoute && !isFamilyRoute && !isSessionRoute && !tabletAction) { send(response, 404, 'Página indisponível.'); return; }
    const authorization = request.headers.authorization;
    const timestamp = now();
    if (timestamp >= authState.windowEnd) {
      authState.failures = 0;
      authState.windowEnd = timestamp + AUTH_WINDOW_MS;
    }
    if (authorization && authState.failures >= AUTH_FAILURE_LIMIT) {
      const retryAfter = Math.max(1, Math.ceil((authState.windowEnd - timestamp) / 1000));
      response.setHeader('Retry-After', retryAfter);
      response.setHeader('Connection', 'close');
      send(response, 429, `Demasiadas tentativas de acesso. Espera ${retryAfter} segundos e volta a tentar.`);
      return;
    }
    const role = accountRole(authorization, passwordHash, familyPasswordHash);
    if (!role) {
      // A browser's initial Basic authentication challenge does not try a password.
      if (authorization) authState.failures++;
      response.setHeader('WWW-Authenticate', 'Basic realm="Eddy", charset="UTF-8"');
      send(response, 401, 'Introduz o utilizador e a palavra-passe do Eddy.');
      return;
    }
    // Browser writes include a matching Origin. Native requests authenticate and use a custom header.
    const native = !origin && request.headers['x-eddy-client'] === 'android' && !request.headers['sec-fetch-site'];
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method) && origin !== `http://${host}` && !native) {
      send(response, 403, 'Origem não autorizada.');
      return;
    }
    if (presence) {
      proxy(request, response, panelPort, '/api/assistant/phone-presence');
      return;
    }
    if (pairing) {
      proxy(request, response, panelPort, '/api/assistant/pair-redeem');
      return;
    }
    if (tabletAction) {
      const key = request.headers['x-eddy-tablet-key'];
      const paired = pairedTablet(key, config.tabletViewKeyHash);
      if (role !== 'owner' && !paired) { send(response, 403, 'Este telemóvel não está autorizado a controlar o tablet.'); return; }
      proxy(request, response, panelPort, tabletAction);
      return;
    }
    if (isPhotoRoute) {
      proxy(request, response, panelPort);
      return;
    }
    if (isSessionRoute) {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ role }));
      return;
    }
    if (isFamilyRoute) {
      try { await serveFamily(request, response, familyFiles, true); }
      catch (error) {
        if (response.destroyed || request.aborted) return;
        if (response.headersSent) { response.destroy(); return; }
        if (!request.complete) response.setHeader('Connection', 'close');
        if (error instanceof ApiError) send(response, error.status, error.message);
        else {
          console.error('Erro na pasta da família:', error.code || error.name);
          send(response, 500, 'O Eddy não conseguiu aceder à pasta da família.');
        }
      }
      return;
    }
    try {
      const content = await fs.promises.readFile(path.join(__dirname, 'frame-admin', asset[0]));
      response.writeHead(200, { 'Content-Type': asset[1] });
      response.end(content);
    } catch { send(response, 503, 'A página de gestão está indisponível.'); }
  });
  server.headersTimeout = 8000;
  if (familySftp || callRelay) {
    server.on('upgrade', (request, socket, head) => {
      socket.on('error', () => {});
      const localPort = server.address().port;
      const timestamp = now();
      if (timestamp >= authState.windowEnd) { authState.failures = 0; authState.windowEnd = timestamp + AUTH_WINDOW_MS; }
      const role = authState.failures < AUTH_FAILURE_LIMIT && accountRole(request.headers.authorization, passwordHash, familyPasswordHash);
      const usesCallRelay = request.url === '/api/eddy-call/relay' && request.headers.upgrade === 'eddy-turn';
      const usesSftp = request.url === '/api/family/sftp-bridge' && request.headers.upgrade === 'eddy-sftp';
      const target = usesCallRelay ? callRelay : usesSftp ? familySftp : null;
      const key = request.headers['x-eddy-tablet-key'];
      const paired = pairedTablet(key, config.tabletViewKeyHash);
      const authorized = role && (!usesCallRelay || role === 'owner' || paired);
      if (!target || request.method !== 'GET' || request.headers.origin ||
          request.headers['sec-fetch-site'] || head.length || !authorized ||
          request.headers.host !== `${config.address}:${localPort}` || socket.localAddress !== config.address) {
        if (!role && request.headers.authorization) authState.failures++;
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      const upstream = require('node:net').connect({ host: target.host, port: target.port });
      upstream.setTimeout(120000, () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
      upstream.on('close', () => socket.destroy());
      socket.on('close', () => upstream.destroy());
      upstream.once('connect', () => {
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${usesCallRelay ? 'eddy-turn' : 'eddy-sftp'}\r\n\r\n`);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
    });
  }
  server.requestTimeout = 2 * 60 * 60 * 1000;
  server.timeout = 30000;
  server.keepAliveTimeout = 3000;
  server.maxConnections = 30;
  return server;
}

function startFrameAdminListeners({ config, panelPort, familyFiles, familySftp, callRelay }, {
  createServer = createFrameAdminServer,
  schedule = setTimeout,
  cancel = clearTimeout,
  reportError = error => console.error('O acesso aos ficheiros não iniciou:', error.code || error.message)
} = {}) {
  if (config.address != null && !tailscaleAddress(config.address)) throw new Error('Endereço Tailscale inválido.');
  const authState = { failures: 0, windowEnd: 0 };
  const hosts = config.address ? [LOOPBACK, config.address] : [LOOPBACK];
  const listeners = [];
  let stopped = false;
  for (const host of hosts) {
    const server = createServer({ config, panelPort, familyFiles, familySftp, callRelay, authState });
    const listener = { server, retry: null };
    listeners.push(listener);
    const listen = () => {
      listener.retry = null;
      if (!stopped) server.listen(PORT, host);
    };
    server.on('error', error => {
      if (stopped) return;
      // Android installs the Tailscale address on its kernel TUN interface. The VPN
      // can appear after Termux:Boot; keep local access alive while waiting for it.
      if (host !== LOOPBACK && ['EADDRNOTAVAIL', 'ENODEV'].includes(error.code)) {
        if (!listener.retry) {
          listener.retry = schedule(listen, 2000);
          listener.retry?.unref?.();
        }
      } else reportError(error);
    });
    listen();
  }
  return {
    close(callback) {
      stopped = true;
      let remaining = listeners.length;
      for (const listener of listeners) {
        if (listener.retry) cancel(listener.retry);
        listener.retry = null;
        listener.server.close(() => { if (--remaining === 0) callback?.(); });
      }
    },
    closeAllConnections() {
      for (const { server } of listeners) server.closeAllConnections();
    }
  };
}

function startConfiguredFrameAdmin({ dataDirectory, panelPort, familyFiles, familySftp, callRelay }) {
  try {
    const config = readConfig(dataDirectory);
    if (!config) return null;
    return startFrameAdminListeners({ config, panelPort, familyFiles, familySftp, callRelay });
  } catch (error) {
    console.error('A página da moldura não iniciou:', error.code || error.message);
    return null;
  }
}

module.exports = { createFrameAdminServer, startFrameAdminListeners, startConfiguredFrameAdmin, frameAdminAddress, readConfig, tailscaleAddress, CONFIG_FILE, PORT };
