'use strict';

const path = require('node:path');
const fs = require('node:fs');

module.exports = {
  apps: [{
    name: 'eddy-server',
    script: path.join(__dirname, 'server.js'),
    cwd: __dirname,
    autorestart: true,
    restart_delay: 3000,
    kill_timeout: 6500,
    env: { PORT: '3000' }
  }]
};

const familySmb = path.join(__dirname, 'runtime', 'eddy-family-smb');
const smbSettings = path.join(__dirname, 'data', 'family-smb.local.json');
const sftpSettings = path.join(__dirname, 'data', 'family-sftp.local.json');
if ([familySmb, smbSettings, sftpSettings].every(file => fs.existsSync(file))) {
  module.exports.apps.push({
    name: 'eddy-family-smb',
    script: familySmb,
    args: [smbSettings, sftpSettings],
    interpreter: 'none',
    cwd: __dirname,
    autorestart: true,
    restart_delay: 3000
  });
}

const relayExecutable = path.join(__dirname, 'runtime', 'eddy-call-relay');
const relaySecret = path.join(__dirname, 'data', 'call-relay-secret');
const frameConfig = path.join(__dirname, 'data', 'frame-admin.json');
if ([relayExecutable, relaySecret, frameConfig].every(file => fs.existsSync(file))) {
  const { address } = JSON.parse(fs.readFileSync(frameConfig, 'utf8'));
  if (address) module.exports.apps.push({
    name: 'eddy-call-relay',
    script: relayExecutable,
    args: [address, relaySecret],
    interpreter: 'none',
    cwd: __dirname,
    autorestart: true,
    restart_delay: 5000
  });
}
