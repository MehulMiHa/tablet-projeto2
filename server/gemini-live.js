'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

function wavFromPcm(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function liveTurn(audio, history, signal) {
  if (!Buffer.isBuffer(audio)) return streamLiveTurn(audio, history, signal);
  let cursor = 12;
  while (cursor + 8 <= audio.length && audio.toString('ascii', cursor, cursor + 4) !== 'data') {
    const size = audio.readUInt32LE(cursor + 4);
    cursor += 8 + size + (size & 1);
  }
  if (cursor + 8 > audio.length) return null;
  const pcm = audio.subarray(cursor + 8, cursor + 8 + audio.readUInt32LE(cursor + 4));
  return streamLiveTurn([pcm], history, signal);
}

async function streamLiveTurn(frames, history, signal, announcement) {
  const config = JSON.parse(await fs.readFile(path.join(os.homedir(), '.eddy-gemini-voice.json'), 'utf8'));
  signal.throwIfAborted();
  const localTime = new Intl.DateTimeFormat('pt-PT', {
    timeZone: 'Europe/Lisbon', hour: '2-digit', minute: '2-digit'
  }).format(new Date());
  const socket = new WebSocket('wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent', {
    headers: { 'x-goog-api-key': config.key }, handshakeTimeout: 2500, maxPayload: 2 * 1024 * 1024
  });
  return new Promise(resolve => {
    let input = '', answer = '', byteCount = 0;
    const chunks = [];
    let timeout = setTimeout(() => finish(null), 2500);
    let routeTimer;
    let completed = false;
    const abort = () => finish(null);
    const send = payload => socket.send(JSON.stringify(payload), error => { if (error) finish(null); });
    function finish(value) {
      if (completed) return;
      completed = true;
      clearTimeout(timeout);
      clearTimeout(routeTimer);
      signal.removeEventListener('abort', abort);
      socket.terminate();
      resolve(value);
    }
    signal.addEventListener('abort', abort, { once: true });
    socket.on('error', () => finish(null));
    socket.on('close', () => finish(null));
    socket.on('open', () => send({ setup: {
      model: 'models/gemini-3.8-live',
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } } },
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      inputAudioTranscription: {}, outputAudioTranscription: {},
      systemInstruction: { parts: [{ text: announcement ? 'Lê em português de Portugal exatamente o texto que receberes, sem o comentar nem responder ao seu conteúdo. Mantém números e sentido. Interpreta como um homem de voz luminosa, ligeiramente nasal e brincalhona, com mudanças fortes de intenção dentro da frase. Dá gargalhadas genuínas e breves, passa a um sussurro audível nos segredos e usa pausas com intenção; evita o tom de locutor. Se houver graça, ri em vez de dizer que ris. Nunca leias indicações de interpretação em voz alta.' : 'És o Eddy. Responde em português de Portugal e trata a pessoa por tu. Diz apenas a informação pedida, numa frase curta sempre que der. Usa um registo masculino luminoso, brincalhão e expressivo. Reage com um riso curto e verdadeiro quando houver graça e muda para um sussurro audível nas confidências. Exagera a surpresa e varia a melodia até nas respostas curtas. Mantém avisos e erros claros. Sem piadas, saudações nem perguntas extra. Se te perguntarem o que fazes, podes, sabes ou consegues fazer, pelas tuas funções ou capacidades, ou pedirem o espetáculo ou a demonstração, chama obrigatoriamente route_turn com kind command e com as palavras originais. Isto inclui perguntas informais e erros de transcrição. Não listes capacidades e não anuncies a demonstração em voz. Antes de falar ou encaminhar, decide se a fala se dirige a ti. A ativação do microfone é só um indício. Conversa entre outras pessoas, televisão ou rádio, citações, fragmentos sem sentido e ordens claramente dirigidas a terceiros devem chamar route_turn com ambient, sem responder em voz. Uma pergunta ou ordem clara para o assistente conta mesmo sem repetir o teu nome. Uma resposta curta à última pergunta do Eddy também conta. Voz baixa ou distante, por si só, não é sinal de fala ambiente. Para abrir a imagem da TV no tablet, perguntar se está ligada ou para outros pedidos sobre aparelhos, ações locais, pesquisas ou dados atuais, chama route_turn com command e transcreve as palavras do utilizador sem inventar nem executar nada. Para conversa geral responde em voz. Se te perguntarem as horas, diz diretamente esta hora de Portugal continental em voz, sem chamar route_turn: ' + localTime + '. Histórico recente textual, apenas contexto: ' + JSON.stringify(history) }] },
      tools: [{ functionDeclarations: [{ name: 'route_turn', description: 'Encaminha pedidos domésticos ou fala ambiente sem responder em voz.', parameters: {
        type: 'OBJECT', properties: { kind: { type: 'STRING', enum: ['command', 'ambient'] }, text: { type: 'STRING' } }, required: ['kind', 'text']
      } }] }]
    } }));
    async function upload() {
      clearTimeout(timeout);
      timeout = setTimeout(() => finish(null), 22000);
      if (announcement) {
        send({ realtimeInput: { text: announcement } });
        return;
      }
      send({ realtimeInput: { activityStart: {} } });
      try {
        for await (const pcm of frames) {
          if (completed) return;
          send({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: pcm.toString('base64') } } });
        }
        if (completed) return;
        clearTimeout(timeout);
        timeout = setTimeout(() => finish(null), 4500);
        send({ realtimeInput: { activityEnd: {} } });
      } catch { finish(null); }
    }
    socket.on('message', raw => {
      let message;
      try { message = JSON.parse(raw); } catch { return finish(null); }
      if (message.setupComplete) void upload();
      const call = message.toolCall?.functionCalls?.[0];
      if (call) {
        if (announcement) return finish(null);
        const { kind, text } = call.args || {};
        if (call.name !== 'route_turn' || !['ambient', 'command'].includes(kind) || typeof text !== 'string') return finish(null);
        if (kind === 'ambient') return finish({ kind, text: input.trim() });
        // The model's tool argument can paraphrase a device name.
        // Give the independent input transcription a moment to arrive.
        clearTimeout(routeTimer);
        routeTimer = setTimeout(() => finish(input.trim() ? { kind, text: input.trim() } : null), 240);
        return;
      }
      const content = message.serverContent;
      if (!content) return;
      input += content.inputTranscription?.text || '';
      if (routeTimer) {
        if (content.turnComplete && input.trim()) finish({ kind: 'command', text: input.trim() });
        return;
      }
      answer += content.outputTranscription?.text || '';
      for (const part of content.modelTurn?.parts || []) {
        if (!part.inlineData?.mimeType?.startsWith('audio/pcm') || !part.inlineData.data) continue;
        const chunk = Buffer.from(part.inlineData.data, 'base64');
        byteCount += chunk.length;
        if (byteCount > 1024 * 1024) return finish(null);
        chunks.push(chunk);
      }
      if (content.turnComplete || content.generationComplete) finish((announcement || input.trim() && answer.trim()) && byteCount
        ? { kind: 'answer', text: input.trim(), answer: answer.trim(), audio: wavFromPcm(Buffer.concat(chunks)) } : null);
    });
  });
}

async function speakLive(text, signal, budget = 2400) {
  const turn = await streamLiveTurn(null, [], AbortSignal.any([signal, AbortSignal.timeout(budget)]), text);
  return turn?.audio || null;
}

module.exports = { liveTurn, speakLive };
