'use strict';

const fold = value => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const INVOCATION = /^(?:(?:eddy|eddie)\s+teddy|he+y+[\s,!]+(?:eddy|eddie)|ol[aá][\s,!]+(?:eddy|eddie)|eddy|eddie)\b[\s,!:.–—-]*/i;

/** The wake detector grants one turn; it does not make all nearby speech a request. */
function stripVoiceAddress(text) {
  return text.trim().replace(INVOCATION, '').trim();
}

function isDirectedVoiceRequest(text, conversation, now = Date.now()) {
  const addressed = stripVoiceAddress(text);
  const line = fold(addressed).replace(/^[\s,;:!]+/, '').replace(/[.!?]+$/, '').trim();
  if (!line || line.length < 2) return false;
  const command = line.replace(/^(?:ola[, ]+|por favor[, ]+|se faz favor[, ]+)/, '');

  // Vocatives naming somebody else, reported speech and recalled orders must
  // not become commands just because a wake phrase was heard before them.
  if (/^["“«`]/.test(line) || /^(?:eu|ele|ela|eles|elas|nos|ontem|hoje|o\s+\S+|a\s+\S+|\S+\s+(?:disse|disseram|dizia|diziam|pediu|pediram|mandou|mandaram|comentou|comentaram))\b.*\b(?:disse|disseram|dizia|diziam|pediu|pediram|mandou|mandaram|comentou|comentaram)\b/.test(line) || /^(?:disse|disseram|dizia|diziam|pediu|pediram|mandou|mandaram|comentou|comentaram)\b/.test(line)) return false;
  if (/^(?:(?:o|a)\s+)?[a-z][a-z'-]*(?:\s+[a-z][a-z'-]*)?\s*[,!:]\s+(?:liga|desliga|poe|mete|podes|podias|faz|traz|vai|vem|diz|olha|fecha|abre|limpa|aspira|lava)\b/.test(command)) return false;
  if (/^(?:se|imagina que|supondo que|caso|quando eu|quando ele|quando ela|quando nos|quando eles|quando elas)\b/.test(line)) return false;
  if (/^para\s+/.test(command) && !/^para\s+(?:(?:o|a|os|as)\s+)?(?:rocky|aspirador|robo|limpeza|musica|radio|som|reproducao|cancao|faixa|antena|orbital|isso|de falar|por favor)\b/.test(command)) return false;

  const recent = conversation && Number.isFinite(conversation.lastUsed) && now - conversation.lastUsed <= 60000;
  const pending = conversation?.pendingLight;
  if (/^(?:quero|queria|gostava de) ouvir\s+(?:(?:a|uma)\s+)?(?:radio|orbital|antena ?(?:1|um|uma)|cidade|cdd|ce de de|comercial)\b|^(?:sintoniza|sintonizar)\s+/.test(command)) return true;
  if (conversation?.pendingRoom && now - conversation.pendingRoom.at < 45000 && /^(?:sim|isso|confirmo|nao|cancela)$/.test(line)) return true;
  if (pending && now - pending.at <= 120000) {
    if (/^(?:repete|podes repetir|nao percebi|como assim|quais luzes|nao|cancela|cancelar|esquece|deixa estar)$/.test(line)) return true;
    if (pending.change && /^(?:(?:so|apenas)\s+)?(?:(?:a|as|o|os|da|das|do|dos)\s+)*(?:sanca|tira(?: de led)?|fita(?: de led)?|led|(?:todos(?: os)? )?(?:focos|spots)(?: todos)?|focos?\s+(?:numero\s+)?[1-8](?:\s*(?:,|e)\s*[1-8])*|todas(?: as luzes)?(?: da sala(?: de estar| de jantar)?)?|tudo|(?:luzes? da )?sala(?: toda)?|sala de (?:estar(?: e jantar)?|jantar)|focos e (?:a )?sanca|sanca e (?:os )?focos)$/.test(line)) return true;
    if (pending.ids && /^(?:liga|ligar|acende|acender|desliga|desligar|apaga|apagar|(?:(?:poe|mete|ajusta|baixa) (?:a |para )?)?\d{1,3}\s*(?:%|por cento))$/.test(line)) return true;
  }

  if (/^(?:tu )?(?:podes|podias|poderias|consegues|conseguias|sabes|achas|pensas|dizes|tens|queres|es|estas|vais|fazes|percebes)\s+\S/.test(command)) return true;
  if (/^(?:quero|queria|preciso|gostava) que\s+\S|^(?:quero|queria|gostava de) saber\b|^preciso de ajuda\b/.test(command)) return true;
  if (/^(?:liga|desliga|acende|apaga|poe|mete|ajusta|baixa|aumenta|reduz|sobe|aspira|lava|limpa|pausa|para|retoma|continua|volta|regressa|manda|envia|chama|toca|reproduz|inicia|comeca|cancela|esquece|fecha|sai|desativa|ativa|silencia|descreve|explica|resume|traduz|pesquisa|procura|mostra|diz|conta|le|verifica|confirma|calcula|resolve|ajuda|repete|apresenta|compara|recomenda|responde|analisa|define|converte)\b/.test(command)) return true;

  // A direct question is a request too. Plain statements and speech fragments
  // stay silent, including a name heard in conversation about the assistant.
  if (/^(?:qual|quais|quem|onde|quanto|quantos|quantas|a que horas|que horas|ha quanto|para que|de que|de onde|em que)\b\s+\S/.test(command)) return true;
  if (/^(?:porque|por que)\b/.test(command) && (/\?\s*$/.test(addressed) || /^por que motivo\b|^porque e que\b/.test(command))) return true;
  if (/^quando\s+(?:e|sera|vai|vais|posso|podemos|joga|chega|comeca|abre|fecha|acontece|foi|nasceu)\b/.test(command)) return true;
  if (/^o que\s+(?!eu\b|ele\b|ela\b|nos\b|eles\b|elas\b)\S/.test(command)) return true;
  if (/^como\s+(?:e|esta|estao|foi|sera|vai|vais|posso|podemos|faco|fazemos|fazes|funciona|funcionam|se|fazer|ligar|resolver|te|me|nos)\b/.test(command) || /^como\s+\S/.test(command) && /\?\s*$/.test(addressed)) return true;
  if (/\?\s*$/.test(addressed) && /^(?:sera que|devo|posso|e possivel|vale a pena)\b/.test(command)) return true;

  if (recent && conversation.history?.some(item => item.role === 'assistant')) {
    if (/^e\s+.{1,90}\?\s*$/.test(fold(addressed))) return true;
    const reply = [...conversation.history].reverse().find(item => item.role === 'assistant');
    if (reply && /\?\s*$/.test(reply.content) && !pending) {
      if (/^(?:sim|nao|talvez|pode ser|isso|essa|esse|esta|este|obrigad[oa])(?:[, ]+(?:por favor|sff|podes continuar|explica|continua))?$/.test(command)) return true;
      if (command.length <= 180 && !/^(?:vamos|fomos|ontem|amanha eu|hoje eu)\b|\b(?:foi|esta) (?:a |ao |em )?\S/.test(command)) return true;
    }
  }
  return false;
}

module.exports = { isDirectedVoiceRequest, stripVoiceAddress };
