'use strict';
const fs = require('node:fs').promises;
const os = require('node:os');
const path = require('node:path');
const dns = require('node:dns/promises');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');

// Credentials never leave Termux's private home; no go2rtc TCP API is enabled.
class RockyCamera {
  constructor(options = {}) {
    this.home = options.home || os.homedir(); this.deviceId = options.deviceId;
    this.binary = options.binary || path.join(this.home, 'eddy-go2rtc-parent-monitor');
    this.directory = options.directory || path.join(this.home, '.eddy-camera');
    this.pinFile = path.join(this.directory, 'pin'); this.configFile = path.join(this.directory, 'stream.json');
    this.socket = path.join(this.directory, 'stream.sock');
    this.child = null; this.timer = null; this.starting = null; this.activeStreams = new Set(); this.generation = 0;
    this.spawn = options.spawn || spawn; this.resolve = options.resolve || dns.lookup;
    this.timeoutMs = options.timeoutMs || 60000;
  }
  async status() {
    const exists = async p => !!(await fs.stat(p).catch(() => null));
    return { configured: await exists(this.pinFile), available: await exists(this.binary) };
  }
  async setPin(pin) {
    if (typeof pin !== 'string' || !/^\d{4,32}$/.test(pin)) throw Object.assign(new Error('O PIN ou padrão em números é inválido.'), { status: 400 });
    await this.stop(); await fs.mkdir(this.directory, { recursive: true, mode: 0o700 }); await fs.chmod(this.directory, 0o700);
    const temp = this.pinFile + '.tmp'; await fs.writeFile(temp, pin, { mode: 0o600 }); await fs.chmod(temp, 0o600); await fs.rename(temp, this.pinFile);
  }
  async start() {
    if (this.child && this.child.exitCode === null) { this.arm(); return; }
    if (this.starting) return this.starting;
    this.starting = this._start(++this.generation);
    try { await this.starting; } finally { this.starting = null; }
  }
  async _start(generation) {
    try {
      const pin = (await fs.readFile(this.pinFile, 'utf8')).trim();
      if (!/^\d{4,32}$/.test(pin)) throw Error('pin');
      const data = JSON.parse(await fs.readFile(path.join(this.home, '.roborock'), 'utf8'));
      const home = data.cacheData.homeData;
      const dev = [...(home.devices || []), ...(home.receivedDevices || [])].find(x => x.duid === this.deviceId);
      if (!dev || !dev.localKey) throw Error('device');
      const r = data.userData.rriot; const broker = new URL(r.r.m);
      const address = await this.resolve(broker.hostname, { family: 4 });
      const query = new URLSearchParams({ u:r.u, s:r.s, k:r.k, did:this.deviceId, key:dev.localKey, pin, connect_ip:address.address });
      const source = `roborock://${broker.host}?${query}`;
      await fs.mkdir(this.directory, { recursive:true, mode:0o700 }); await fs.chmod(this.directory,0o700);
      await fs.rm(this.socket,{force:true});
      await fs.writeFile(this.configFile, JSON.stringify({api:{listen:'',unix_listen:this.socket},rtsp:{listen:''},webrtc:{listen:''},streams:{rocky:source}}), {mode:0o600});
      await fs.chmod(this.configFile,0o600);
    } catch (_) { throw Object.assign(new Error('Não foi possível preparar a ligação privada à câmara.'), {status:503}); }
    if (generation !== this.generation) { await fs.rm(this.configFile,{force:true}); throw Object.assign(new Error('A visualização foi cancelada.'),{status:409}); }
    const env = {...process.env, EDDY_WATCH_PARENT:'1', SSL_CERT_FILE:'/data/data/com.termux/files/usr/etc/tls/cert.pem'};
    this.child = this.spawn(this.binary, ['-config',this.configFile], {env,stdio:'ignore'});
    const spawned = this.child;
    spawned.on('error',()=>{}); spawned.once('exit',()=>{ if (this.child === spawned) { this.child=null; fs.rm(this.configFile,{force:true}).catch(()=>{}); fs.rm(this.socket,{force:true}).catch(()=>{}); } });
    for (let i=0;i<60;i++) {
      if (generation !== this.generation || !this.child || this.child.exitCode !== null) break;
      if (await fs.stat(this.socket).then(s=>s.isSocket()).catch(()=>false)) { this.arm(); return; }
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    await this.stop(); throw Object.assign(new Error('O serviço privado da câmara não iniciou.'), {status:503});
  }
  arm() { clearTimeout(this.timer); this.timer=setTimeout(()=>{if(!this.activeStreams.size)this.stop().catch(()=>{});},this.timeoutMs); this.timer.unref?.(); }
  async video(response) {
    if (!this.child || this.child.exitCode !== null) throw Object.assign(new Error('A visualização não está ativa.'),{status:409});
    clearTimeout(this.timer);
    const upstream=http.request({socketPath:this.socket,path:'/api/stream.mp4?src=rocky',method:'GET'});
    this.activeStreams.add(upstream);
    const cleanup=()=>{this.activeStreams.delete(upstream); upstream.destroy(); this.arm();}; response.once('close',cleanup);
    try {
      const input=await new Promise((resolve,reject)=>{upstream.once('response',resolve);upstream.once('error',reject);upstream.end();});
      if(input.statusCode!==200){input.resume();throw Error('camera unavailable');}
      response.writeHead(200,{'Content-Type':'video/mp4','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
      await pipeline(input,response);
    } catch (_) {
      if(!response.headersSent){response.writeHead(503,{'Content-Type':'application/json','Cache-Control':'no-store'});response.end(JSON.stringify({error:'Não foi possível receber vídeo do Rocky. Verifica o PIN e tenta novamente.'}));}
      else response.destroy();
    } finally {response.off('close',cleanup);cleanup();}
  }
  async stop() {
    this.generation++;
    clearTimeout(this.timer); for(const stream of this.activeStreams)stream.destroy(); this.activeStreams.clear();
    const child=this.child; this.child=null; if(child&&child.exitCode===null)child.kill();
    await Promise.all([fs.rm(this.configFile,{force:true}),fs.rm(this.socket,{force:true})]);
  }
}
module.exports={RockyCamera};
