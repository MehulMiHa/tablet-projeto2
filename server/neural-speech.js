'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ApiError } = require('./jobs');

const VOICE_CONFIG = path.join(os.homedir(), '.eddy-gemini-voice.json');
const VOICE = 'Puck';
const FIXED_PHRASES = new Map([
  ['olá', 'ola'],
  ['até logo', 'ate-logo'],
  ['claro', 'claro'],
  ['combinado', 'combinado'],
  ['de nada', 'de-nada'],
  ['sim', 'sim'],
  ['não', 'nao'],
  ['feito', 'feito'],
  ['o rocky precisa de água limpa. podes encher o depósito da base', 'agua-limpa'],
  ["o rocky vai aspirar a casa toda e lavar a seguir. posso começar", "rocky-pergunta"],
  ["pedido enviado. o rocky vai aspirar primeiro e lavar a seguir", "rocky-enviado"],
  ["o rocky já iniciou a limpeza pedida", "rocky-iniciou"],
  ["não consegui enviar o pedido ao rocky", "rocky-nao-enviado"],
  ["a limpeza pedida já terminou", "rocky-terminou"],
  ["o acompanhamento da limpeza do rocky foi interrompido. verifica o estado no tablet", "rocky-interrompido"],
  ["o pedido de limpeza ao rocky falhou. verifica o estado no tablet", "rocky-falhou"],
  ["o rocky ainda não confirmou o pedido", "rocky-sem-confirmacao"],
  ["a tarefa do rocky ficou em pausa", "rocky-pausa"],
  ["a tarefa do rocky foi retomada", "rocky-retoma"],
  ["mandei o rocky voltar à base", "rocky-base"],
  ['luzes ajustadas', 'luzes-ajustadas'],
  ['pedido enviado às luzes', 'luzes-enviado'],
  ['a atualizar a moldura', 'moldura-atualizar'],
  ['a conversa anterior terminou. repete o pedido, por favor', 'conversa-terminada'],
  ['enviei o sinal para ligar a televisão e ela está a responder na rede', 'tv-a-responder'],
  ['enviei o sinal para ligar a televisão, mas ela ainda não respondeu', 'tv-sem-resposta'],
  ['a televisão está em standby ou sem ligação', 'tv-standby']
]);

const callAnnouncements = new Map();
const callAnnouncementPattern = /^Estou a receber uma chamada de [\p{L}\p{M}\p{N} '’.-]{1,40}… Vou atender\.$/u;

async function synthesizeSpeech(text, signal) {
  if (!callAnnouncementPattern.test(text)) return generateSpeech(text, signal);
  const existing = callAnnouncements.get(text);
  if (existing?.expires > Date.now()) return existing.audio;
  if (callAnnouncements.size >= 12) callAnnouncements.delete(callAnnouncements.keys().next().value);
  const entry = {
    expires: Date.now() + 24 * 60 * 60 * 1000,
    audio: generateSpeech(text, AbortSignal.timeout(10500))
  };
  callAnnouncements.set(text, entry);
  try {
    return await entry.audio;
  } catch (error) {
    if (callAnnouncements.get(text) === entry) callAnnouncements.delete(text);
    throw error;
  }
}

async function generateSpeech(text, signal, voiceKey) {
  const phrase = text.trim().toLocaleLowerCase('pt-PT').replace(/[.!?]+$/u, '');
  const caller = /^estou a receber uma chamada de ([a-z]{1,40})… vou atender$/u.exec(phrase)?.[1];
  const fixed = FIXED_PHRASES.get(phrase) || (caller && 'chamada-' + caller);
  const target = fixed && path.join(path.dirname(VOICE_CONFIG), '.eddy-speech', VOICE, 'expressiva-v1', fixed + '.wav');
  if (target) {
    const saved = await fs.readFile(target).catch(() => null);
    if (saved?.length) return saved;
  }
  const config = await fs.readFile(VOICE_CONFIG, 'utf8').then(JSON.parse).catch(() => null);
  const key = voiceKey || config?.key;
  if (!key || !config?.model) {
    throw new ApiError('A voz Gemini ainda não está configurada.', 503);
  }

  const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(9500)]),
    body: JSON.stringify({
      model: config.model,
      input: [{
        type: 'user_input',
        content: [{
          type: 'text',
          text,
          annotations: [{
            type: 'speech_metadata',
            style: 'Speak European Portuguese as a witty man talking to someone he knows, at room volume. Use a bright, focused, slightly nasal resonance, light consonants and an agile rise and fall in pitch. Join unstressed syllables naturally. Land the important word, then let the sentence fall away. Give a greeting warmth, a practical warning clarity, and a joke a tiny beat. Whisper or chuckle only when the line calls for it. Never read stage directions aloud. Speak only the transcript.'
          }]
        }]
      }],
      response_format: { type: 'audio' },
      generation_config: { speech_config: [{ voice: VOICE }] }
    })
  }).catch(() => null);

  if (response?.status === 429) throw new ApiError('A voz Gemini atingiu o limite de utilização.', 429);
  if (!response?.ok) throw new ApiError('A voz Gemini está indisponível.', 503);
  const result = await response.json().catch(() => null);
  const audio = result.steps?.findLast(step => step.type === 'model_output')?.content
    ?.findLast(item => item.type === 'audio' && item.data);
  const wav = Buffer.from(audio?.data || '', 'base64');
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new ApiError('O Gemini devolveu áudio num formato inesperado.', 502);
  }
  if (target) {
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = target + '.' + randomUUID();
    try {
      await fs.writeFile(temporary, wav, { mode: 0o600 });
      await fs.rename(temporary, target);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
  return wav;
}

module.exports = { synthesizeSpeech, generateSpeech };
