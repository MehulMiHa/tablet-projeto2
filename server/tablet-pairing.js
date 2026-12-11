'use strict';

const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');

function signature(id, hash) {
  return createHmac('sha256', Buffer.from(hash, 'hex')).update('eddy-pair:' + id).digest('hex').slice(0, 32);
}

function pairedTablet(key, hash) {
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) || !hash) return false;
  const legacy = timingSafeEqual(createHash('sha256').update(key).digest(), Buffer.from(hash, 'hex'));
  const signed = timingSafeEqual(Buffer.from(key.slice(32), 'hex'), Buffer.from(signature(key.slice(0, 32), hash), 'hex'));
  return legacy || signed;
}

function tabletPairing(hash) {
  let pending;
  return {
    create() {
      if (!hash) return null;
      const code = randomBytes(4).toString('hex').toUpperCase();
      pending = { code, expires: Date.now() + 180000, tries: 0 };
      return { code };
    },
    redeem(raw) {
      if (!pending || Date.now() >= pending.expires || pending.tries >= 8) return null;
      pending.tries++;
      if (typeof raw !== 'string' || raw.trim().toUpperCase() !== pending.code) return null;
      pending = null;
      const id = randomBytes(16).toString('hex');
      return { key: id + signature(id, hash) };
    }
  };
}

module.exports = { pairedTablet, tabletPairing };
