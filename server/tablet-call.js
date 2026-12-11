'use strict';

const { randomUUID } = require('node:crypto');
const { ApiError } = require('./jobs');

const validSdp = value => typeof value === 'string' && value.length > 0 && value.length <= 48000;

function tabletCall(now = Date.now) {
  let call;
  return (side, message) => {
    const time = now();
    if (call && (time - call.phoneSeen > 9000 || time - call.tabletSeen > 15000)) call = null;
    if (side === 'phone' && ['invite', 'start'].includes(message.action)) {
      if (call) throw new ApiError('Já existe uma chamada.', 409);
      const name = typeof message.name === 'string' ? message.name.trim() : '';
      if (!name || name.length > 40 || (message.action === 'start' && !validSdp(message.sdp))) {
        throw new ApiError('Pedido de chamada inválido.', 400);
      }
      call = { id: randomUUID(), name, offer: message.sdp, relayed: message.relayed === true, phoneSeen: time, tabletSeen: time };
      return { id: call.id };
    }
    if (!call || (message.id !== call.id && !(side === 'tablet' && message.action === 'poll' && !message.id))) return {};
    if (message.action === 'end') {
      call = null;
      return {};
    }
    if (message.ready === true) call[side + 'Ready'] = true;
    const ready = Boolean(call.phoneReady && call.tabletReady);
    if (side === 'tablet') {
      call.tabletSeen = time;
      if (message.action === 'answer' && validSdp(message.sdp)) {
        call.answer = message.sdp;
      }
      return { id: call.id, name: call.name, offer: call.offer, relayed: call.relayed, ready };
    }
    call.phoneSeen = time;
    if (message.action === 'offer') {
      if (!validSdp(message.sdp)) throw new ApiError('Proposta de chamada inválida.', 400);
      call.offer = message.sdp;
    }
    return { id: call.id, answer: call.answer, ready };
  };
}

module.exports = { tabletCall };
