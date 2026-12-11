'use strict';
const fold = text => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const clean = text => fold(text).replace(/^eddy[,! ]*/, '').replace(/[.!?]+$/, '').replace(/[, ]+(?:por favor|sff|se faz favor)$/, '').trim();

/** Scheduling is not supported: a future-time request must never run now. */
function scheduledActuatorOrder(text) {
  const line = fold(text);
  const hour = '(?:\\d{1,2}|uma|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze|treze|catorze|quatorze|quinze|dezasseis|dezassete|dezoito|dezanove|vinte(?: e (?:uma|duas|tres))?)';
  // "As duas luzes" describes targets, whereas "às duas" supplies a time.
  const atHour = new RegExp('\\b(?:as|pelas)\\s+' + hour + '\\b(?!\\s+(?:luzes|lampadas|tiras|fitas|sancas|salas|bases|televisoes)\\b)');
  return atHour.test(line) || /\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*h(?:\s*\d{2})?\b/.test(line) ||
    /\b(?:amanha|hoje|posteriormente)\b|mais tarde|logo a noite|ao (?:meio[- ]dia|amanhecer|anoitecer)|a meia[- ]noite|(?:esta|a) (?:noite|tarde|manha)\b/.test(line) ||
    /\b(?:daqui|dentro)\b.*\b(?:segundos?|minutos?|horas?|dias?)\b|\bem\s+(?:\d+|um|uma|dois|duas|tres|quatro|cinco|dez|quinze|vinte|trinta|meia)\s+(?:segundos?|minutos?|horas?|dias?)\b/.test(line) ||
    /\b(?:na|no|a|para|proxim[oa])\s+(?:proxim[oa]\s+)?(?:segunda(?:-feira)?|terca(?:-feira)?|quarta(?:-feira)?|quinta(?:-feira)?|sexta(?:-feira)?|sabado|domingo)\b|\b(?:no|para o) dia\s+\d{1,2}\b|\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/.test(line);
}

function uncertainLightOrder(text) {
  const line = fold(text).replace(/se faz favor/g, '');
  return scheduledActuatorOrder(text) || /["“”«»`´]|\b(?:nao|se|quando|depois|antes|amanha|daqui|ou|horas?|minutos?|segundos?)\b|mais tarde/.test(line) ||
    /\b(?:liga|ligar|acende|acender)\b/.test(line) && /\b(?:desliga|desligar|apaga|apagar)\b/.test(line);
}

function targetIds(text, state) {
  const line = clean(text).replace(/^(?:so |apenas )/, '').replace(/^(?:(?:a|as|o|os|da|das|do|dos) )+/, '');
  const known = state.lights.map(light => light.id);
  if (/^(?:todas(?: as luzes)?(?: da sala(?: de estar| de jantar)?)?|tudo|(?:luzes? da )?sala(?: toda)?|sala de (?:estar(?: e jantar)?|jantar)|sala de estar\/jantar|focos e (?:a )?sanca|sanca e (?:os )?focos)$/.test(line)) return known;
  if (/^(?:todos(?: os)? )?(?:focos|spots)(?: todos)?$/.test(line)) return known.filter(id => id.startsWith('foco-'));
  if (/^(?:sanca|tira(?: de led)?|fita(?: de led)?|led)$/.test(line)) return known.includes('sanca') ? ['sanca'] : [];
  const numbered = line.match(/^focos?\s+(?:numero\s+)?([1-8](?:\s*(?:,|e)\s*[1-8])*)$/);
  if (numbered) {
    const ids = [...new Set(numbered[1].match(/[1-8]/g).map(number => 'foco-' + number))];
    return ids.every(id => known.includes(id)) ? ids : [];
  }
  return null;
}

function bareChange(text) {
  const line = clean(text);
  if (/^(?:desliga|desligar|apaga|apagar)$/.test(line)) return { on: false };
  if (/^(?:liga|ligar|acende|acender)$/.test(line)) return { on: true };
  const percent = line.match(/^(?:(?:poe|mete|ajusta|baixa) (?:a |para )?)?(\d{1,3})\s*(?:%|por cento)$/);
  if (percent && +percent[1] >= 1 && +percent[1] <= 100) return { brightness: +percent[1] };
  return null;
}

function canonical(change, ids, state) {
  const all = state.lights.map(light => light.id);
  const spots = all.filter(id => id.startsWith('foco-'));
  let scope;
  const same = values => values.length === ids.length && values.every(id => ids.includes(id));
  if (same(all)) scope = 'as luzes da sala';
  else if (same(spots)) scope = 'os focos';
  else if (ids.length === 1 && ids[0] === 'sanca') scope = 'a sanca';
  else scope = 'os focos ' + ids.map(id => id.slice(5)).join(' e ');
  const verb = change.on === false ? 'Desliga' : change.on === true ? 'Liga' : 'Põe';
  const value = change.brightness != null ? ` a ${change.brightness} por cento` : change.temperature != null ? ` a ${change.temperature} kelvin` : '';
  return `${verb} ${scope}${value}`;
}

/** Only a fresh, explicit user request can supply the missing half of a command. */
function lightDialogue(text, state, conversation, now) {
  const line = clean(text);
  let pending = conversation.pendingLight;
  if (pending && now - pending.at > 120000) pending = null;
  if (pending && /^(?:repete|podes repetir|nao percebi|como assim|quais luzes)$/.test(line)) return { text: pending.change ? `Quais luzes queres ${pending.change.on === false ? 'desligar' : pending.change.on === true ? 'ligar' : 'ajustar'}: a sala toda, os focos ou a sanca?` : 'Queres ligar, desligar ou ajustar o brilho dessas luzes?' };
  delete conversation.pendingLight;
  if (scheduledActuatorOrder(text)) return null;
  if (pending && /^(?:nao|cancela|cancelar|esquece|deixa estar)$/.test(line)) return { text: 'Está bem. Não alterei as luzes.' };
  const ids = targetIds(text, state);
  const change = bareChange(text);
  const complete = pending && (pending.change && ids?.length ? { change: pending.change, ids } : pending.ids?.length && change ? { change, ids: pending.ids } : null);
  if (complete) return { local: { name: 'set_lights', args: { ids: complete.ids, ...complete.change } }, commandText: canonical(complete.change, complete.ids, state) };
  if (ids?.length) {
    conversation.pendingLight = { ids, at: now };
    return { text: 'Queres ligar, desligar ou ajustar o brilho dessas luzes?' };
  }
  const order = line.replace(/^(?:por favor[, ]*|podes |podias |quero que |preciso que )/, '');
  if (uncertainLightOrder(order)) return null;
  // The household has chosen a specific default for an otherwise unqualified
  // singular request. Keep explicit scopes and values on their existing path.
  const generic = order.match(/^(liga|ligar|acende|acender|desliga|desligar|apaga|apagar)(?:[- ]me)? (?:a )?luz(?: agora)?$/);
  if (generic) {
    const on = /^(?:liga|ligar|acende|acender)$/.test(generic[1]);
    const spots = Array.from({ length: 8 }, (_, i) => `foco-${i + 1}`);
    const target = on ? spots : ['sanca', ...spots];
    const change = on ? { on: true, brightness: 50 } : { on: false };
    return { local: { name: 'set_lights', args: { ids: target, ...change } }, commandText: canonical(change, target, state) };
  }
  // Other singular-light requests still need clarification. Explicit scopes
  // continue through the normal parser.
  if (!/\bluz\b/.test(order) || /\b(?:sala|sanca|tira|fita|led|foco|focos|luzes)\b/.test(order)) return null;
  let adjustment = /^(?:desliga|desligar|apaga|apagar)\b/.test(order) ? { on: false } : /^(?:liga|ligar|acende|acender)\b/.test(order) ? { on: true } : null;
  const percent = order.match(/\b(\d{1,3})\s*(?:%|por cento)/);
  if (!adjustment && /^(?:poe|mete|ajusta|baixa)\b/.test(order) && percent && +percent[1] >= 1 && +percent[1] <= 100) adjustment = { brightness: +percent[1] };
  if (!adjustment) return null;
  conversation.pendingLight = { change: adjustment, at: now };
  return { text: `Quais luzes queres ${adjustment.on === false ? 'desligar' : adjustment.on === true ? 'ligar' : 'ajustar'}: a sala toda, os focos ou a sanca?` };
}
module.exports = { lightDialogue, uncertainLightOrder, scheduledActuatorOrder };
