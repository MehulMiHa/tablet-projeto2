'use strict';
const { scheduledActuatorOrder } = require('./light-dialogue');

const fold = value => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const playbackNoun = /\b(?:radio|musica|som|reproducao|cancao|faixa|orbital|antena|cidade|cdd|comercial)\b/;
const stations = [
  ['orbital', 'Orbital', /^orbital(?: fm)?$/],
  ['antena1', 'Antena 1', /^antena ?(?:1|um|uma)$/],
  ['cidade', 'Cidade FM', /^(?:cidade|cdd|ce de de)(?:[ _-]+(?:fm|efe eme))?$/],
  ['comercial', 'Rádio Comercial', /^comercial(?: fm)?$/]
];
const stationList = 'Antena 1, Orbital, Cidade FM e Rádio Comercial';

/** Deterministic user playback requests; model text never becomes a media URL. */
function mediaCommand(text, now = Date.now()) {
  const original = text.trim().replace(/[.!?]+$/, '').replace(/[, ]+(?:por favor|sff|se faz favor)$/i, '').trim();
  const normalized = fold(original);
  if (/^(?:(?:eddy|eddy teddy)[, ]+)?(?:que|quais)(?: as)? (?:radios|estacoes(?: de radio)?)(?: (?:tens|conheces|ha|posso ouvir|podes tocar))?$/.test(normalized)) {
    return { kind: 'reply', text: 'Tenho ' + stationList + '.' };
  }
  if (scheduledActuatorOrder(text) || /["“”«»`]|\b(?:nao|se|quando|depois|antes|imagina|hipoteticamente)\b/.test(normalized.replace(/se faz favor/g, '')) || /^(?:como|explica|pesquisa|procura|traduz|o que|porque|por que)\b/.test(normalized)) return null;
  const prefix = /^(?:(?:ola eddy|hey eddy|eddy teddy|eddy)[,! ]*)?(?:por favor[, ]*)?(?:podes |podias |consegues |queria que |quero que |preciso que |gostava de |queria |quero )?(?:me )?/i;
  const command = normalized.replace(prefix, '');
  const control = command.match(/^(pausa|pausar|retoma|retomar|continua|continuar|para|parar|desliga|desligar|interrompe|interromper)\b/);
  if (control && playbackNoun.test(command) && !/\b(?:rocky|aspirador|luzes|focos|sanca|tv)\b/.test(command)) {
    const type = /^(?:retoma|retomar|continua|continuar)$/.test(control[1]) ? 'resume' : /^(?:pausa|pausar|interrompe|interromper)$/.test(control[1]) ? 'pause' : 'stop';
    return { kind: 'action', clientAction: { type }, text: type === 'pause' ? 'Vou pausar a reprodução.' : type === 'resume' ? 'Vou retomar a reprodução.' : 'Vou parar a reprodução.' };
  }
  if (/^(?:poe|mete)\b/.test(command) && playbackNoun.test(command) && /\bem pausa$/.test(command)) return { kind: 'action', clientAction: { type: 'pause' }, text: 'Vou pausar a reprodução.' };
  const start = command.match(/^(toca|tocar|poe|por|mete|meter|reproduz|reproduzir|liga|ligar|ouvir|sintoniza|sintonizar|abre|abrir|da-me)\s+(.+)$/);
  if (!start) return null;
  const target = start[2].replace(/^(?:a|o|as|os|na|no)\s+/, '').replace(/\s+a tocar$/, '');
  const radio = target.match(/^(?:radio)(?:\s+(.+))?$/);
  if ((radio && !radio[1]) || /^(?:um pouco de radio|qualquer radio|uma radio)$/.test(target)) {
    const sunday = new Intl.DateTimeFormat('en', { weekday: 'short', timeZone: 'Europe/Lisbon' }).format(now) === 'Sun';
    const stationId = sunday ? 'orbital' : 'antena1';
    return { kind: 'action', clientAction: { type: 'radio', stationId }, text: sunday ? 'Vou ligar a Orbital.' : 'Vou ligar a Antena 1.' };
  }
  const station = (radio ? radio[1] : target).replace(/^(?:a |da )/, '');
  const selected = stations.find(([, , pattern]) => pattern.test(station));
  if (selected) {
    const [stationId, title] = selected;
    return { kind: 'action', clientAction: { type: 'radio', stationId }, text: 'Vou ligar a ' + title + '.' };
  }
  if (radio) return { kind: 'reply', text: 'Tenho ' + stationList + '. Qual queres ouvir?' };
  if (/^(?:liga|ligar|abre|abrir|da-me|ouvir|sintoniza|sintonizar)$/.test(start[1]) && !playbackNoun.test(target)) return null;
  if (/^(?:luzes?|focos?|sanca|tira|fita|sala|rocky|aspirador|tv|televisao|sincronizacao|brilho|temperatura)\b/.test(target)) return null;
  if (/\b(?:e|mas)\s+(?:liga|desliga|pausa|para|poe|mete|aspira|lava)\b/.test(target)) return null;
  return { kind: 'reply', text: 'Podes pedir ' + stationList + '.' };
}

module.exports = { mediaCommand };
