import 'dotenv/config';
import express from 'express';
import pino from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import {
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  makeWASocket,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';

const ROOT = process.cwd();
const DATABASE_PATH = path.join(ROOT, 'database.json');
const DATABASE_TEMP_PATH = `${DATABASE_PATH}.tmp`;
const SESSION_PATH = path.join(ROOT, 'session');
const PORT = Number.parseInt(process.env.PORT || '8000', 10);
const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
const app = express();

const DEFAULT_DATABASE = {
  botName: 'Deryck🤖',
  ownerName: 'SALIMO JARIQUE',
  owners: ['258875428893', '258835589847'],
  prefix: '.',
  mode: 'public',
  tabela: '',
  pagamento: '',
  autoReplies: {},
  antilink: {},
  welcome: {},
  welcomeText: ''
};

function readDatabase() {
  if (!fs.existsSync(DATABASE_PATH)) {
    writeDatabase(DEFAULT_DATABASE);
  }

  const parsed = JSON.parse(fs.readFileSync(DATABASE_PATH, 'utf8'));
  return {
    ...DEFAULT_DATABASE,
    ...parsed,
    owners: Array.isArray(parsed.owners) ? parsed.owners : [...DEFAULT_DATABASE.owners],
    autoReplies: parsed.autoReplies && typeof parsed.autoReplies === 'object' ? parsed.autoReplies : {},
    antilink: parsed.antilink && typeof parsed.antilink === 'object' ? parsed.antilink : {},
    welcome: parsed.welcome && typeof parsed.welcome === 'object' ? parsed.welcome : {}
  };
}

let db = DEFAULT_DATABASE;
db = readDatabase();

function writeDatabase(nextDatabase = db) {
  fs.writeFileSync(DATABASE_TEMP_PATH, `${JSON.stringify(nextDatabase, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  });
  fs.renameSync(DATABASE_TEMP_PATH, DATABASE_PATH);
  if (nextDatabase !== db) db = nextDatabase;
}

const state = {
  connection: 'DISCONNECTED',
  pairingCode: '',
  startedAt: Date.now(),
  connectedAt: null,
  logs: [],
  socket: null,
  reconnectTimer: null,
  reconnectDelay: 3000,
  shuttingDown: false
};

function logEvent(message, level = 'info') {
  const entry = {
    time: new Date().toISOString(),
    message: String(message)
  };
  state.logs.unshift(entry);
  state.logs = state.logs.slice(0, 60);
  logger[level]?.({ message: entry.message }, entry.message);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function boldUnicode(value) {
  const upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const lower = 'abcdefghijklmnopqrstuvwxyz';
  const digits = '0123456789';
  return [...String(value)].map((character) => {
    const upperIndex = upper.indexOf(character);
    if (upperIndex !== -1) return String.fromCodePoint(0x1d400 + upperIndex);
    const lowerIndex = lower.indexOf(character);
    if (lowerIndex !== -1) return String.fromCodePoint(0x1d41a + lowerIndex);
    const digitIndex = digits.indexOf(character);
    if (digitIndex !== -1) return String.fromCodePoint(0x1d7ce + digitIndex);
    return character;
  }).join('');
}

function formatUptime(milliseconds) {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [days && `${days}d`, hours && `${hours}h`, minutes && `${minutes}m`, `${seconds}s`]
    .filter(Boolean)
    .join(' ');
}

function maputoDate() {
  return new Intl.DateTimeFormat('pt-MZ', {
    timeZone: 'Africa/Maputo',
    dateStyle: 'full',
    timeStyle: 'short'
  }).format(new Date());
}

function ownerNumbers() {
  return db.owners.map((owner) => String(owner).replace(/\D/g, '')).filter(Boolean);
}

function jidNumber(jid) {
  if (typeof jid !== 'string') return '';
  if (jid.endsWith('@s.whatsapp.net')) return jid.split('@')[0].replace(/\D/g, '');
  return '';
}

function identitiesMatch(left, right) {
  if (!left || !right) return false;
  const normalizedLeft = String(left).toLowerCase();
  const normalizedRight = String(right).toLowerCase();
  if (normalizedLeft === normalizedRight) return true;
  const leftNumber = jidNumber(normalizedLeft);
  const rightNumber = jidNumber(normalizedRight);
  return Boolean(leftNumber && rightNumber && leftNumber === rightNumber);
}

function getSenderJid(message) {
  return message.key.participant || message.key.remoteJid;
}

function isOwner(senderJid, message, metadata = null) {
  const allowed = ownerNumbers();
  const candidates = [
    senderJid,
    message.key.participantAlt,
    message.key.remoteJidAlt,
    message.participant?.phoneNumber,
    message.participant?.id,
    message.participant?.lid
  ].filter(Boolean);
  for (const candidate of candidates) {
    const number = jidNumber(candidate) || String(candidate).replace(/\D/g, '');
    if (number && allowed.includes(number)) return true;
  }
  if (metadata?.participants) {
    const participant = metadata.participants.find((entry) =>
      [entry.id, entry.phoneNumber, entry.lid].some((identity) =>
        candidates.some((candidate) => identitiesMatch(identity, candidate))
      )
    );
    if (participant) {
      const number = jidNumber(participant.phoneNumber || participant.id)
        || String(participant.phoneNumber || '').replace(/\D/g, '');
      if (number && allowed.includes(number)) return true;
    }
  }
  return false;
}

function unwrapMessage(message) {
  let current = message;
  while (current && typeof current === 'object') {
    if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
    else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message;
    else if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
    else if (current.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
    else break;
  }
  return current || {};
}

function messageText(message) {
  const content = unwrapMessage(message.message);
  return content.conversation
    || content.extendedTextMessage?.text
    || content.imageMessage?.caption
    || content.videoMessage?.caption
    || content.documentMessage?.caption
    || content.buttonsResponseMessage?.selectedButtonId
    || content.listResponseMessage?.singleSelectReply?.selectedRowId
    || '';
}

function quotedText(message) {
  const content = unwrapMessage(message.message);
  const context = content.extendedTextMessage?.contextInfo
    || content.imageMessage?.contextInfo
    || content.videoMessage?.contextInfo
    || content.documentMessage?.contextInfo;
  if (!context?.quotedMessage) return '';
  return messageText({ message: context.quotedMessage });
}

function quotedParticipant(message) {
  const content = unwrapMessage(message.message);
  const context = content.extendedTextMessage?.contextInfo
    || content.imageMessage?.contextInfo
    || content.videoMessage?.contextInfo
    || content.documentMessage?.contextInfo;
  return context?.participant || context?.remoteJid || '';
}

function mentionsFrom(message) {
  const content = unwrapMessage(message.message);
  const context = content.extendedTextMessage?.contextInfo
    || content.imageMessage?.contextInfo
    || content.videoMessage?.contextInfo
    || content.documentMessage?.contextInfo;
  return context?.mentionedJid || [];
}

function header(sender, socket) {
  const user = jidNumber(sender) || String(sender || '').split('@')[0] || 'utilizador';
  const connectionText = state.connection === 'CONNECTED' ? '𝗖𝗼𝗻𝗻𝗲𝗰𝘁𝗲𝗱 🟢' : '𝗖𝗼𝗻𝗻𝗲𝗰𝘁𝗶𝗻𝗴 🟡';
  const modeText = db.mode === 'public' ? '_Public 🌍_' : '_Private 🔒_';
  return [
    `╭━━━〔 ⚡ ${boldUnicode(db.botName)} ⚡ 〕━━━┈⊷`,
    `┃ 👤 𝗨𝘀𝗲𝗿: @${user}`,
    `┃ 👑 𝗢𝘄𝗻𝗲𝗿: ${boldUnicode(db.ownerName)}`,
    `┃ 🟢 𝗦𝘁𝗮𝘁𝘂𝘀: ${connectionText}`,
    '┃ ⚙️ 𝗦𝘆𝘀𝘁𝗲𝗺: 𝗔𝗰𝘁𝗶𝘃𝗲 ⚡',
    '┃ 🌐 𝗦𝗲𝗿𝘃𝗲𝗿: 𝗥𝘂𝗻𝗻𝗶𝗻𝗴 🚀',
    '┃ 📱 𝗕𝗮𝗶𝗹𝗲𝘆𝘀: _Multi-Device_',
    `┃ 📅 𝗗𝗮𝘁𝗲: _${maputoDate()}_`,
    `┃ ⏳ 𝗨𝗽𝘁𝗶𝗺𝗲: _${formatUptime(Date.now() - state.startedAt)}_`,
    `┃ 🔑 𝗣𝗿𝗲𝗳𝗶𝘅: [ ${db.prefix} ]`,
    `┃ 🛡️ 𝗠𝗼𝗱𝗲: ${modeText}`,
    '╰━━━━━━━━━━━━━━━━━━┈⊷'
  ].join('\n');
}

function actionBox(title, details = '') {
  return [
    `╭━━━〔 ⚡ ${boldUnicode(db.botName)} ⚡ 〕━━━┈⊷`,
    `┃ ✅ *${title}*`,
    ...String(details).split('\n').map((line) => `┃ ${line}`),
    '╰━━━━━━━━━━━━━━━━━━┈⊷'
  ].join('\n');
}

async function sendBox(socket, jid, title, details = '', options = {}) {
  const { quoted, ...messageOptions } = options;
  return socket.sendMessage(jid, {
    text: actionBox(title, details),
    ...messageOptions
  }, quoted ? { quoted } : undefined);
}

function menuText(sender, socket) {
  const prefix = db.prefix;
  return [
    header(sender, socket),
    '',
    '┌───⭓ ⚡ 𝗩𝗘𝗡𝗗𝗔𝗦 & 𝗧𝗔𝗕𝗘𝗟𝗔𝗦 ⭓───',
    `│ ⬡ ${prefix}tabela`,
    `│ ⬡ ${prefix}pagamento`,
    `│ ⬡ ${prefix}settabela`,
    `│ ⬡ ${prefix}setpagamento`,
    `│ ⬡ ${prefix}addreply`,
    `│ ⬡ ${prefix}delreply`,
    `│ ⬡ ${prefix}listreply`,
    '└───────────────────⭓',
    '',
    '┌───⭓ ⚡ 𝗢𝗪𝗡𝗘𝗥 & 𝗦𝗜𝗦𝗧𝗘𝗠𝗔 ⭓───',
    `│ ⬡ ${prefix}menu`,
    `│ ⬡ ${prefix}ping`,
    `│ ⬡ ${prefix}alive`,
    `│ ⬡ ${prefix}public`,
    `│ ⬡ ${prefix}private`,
    `│ ⬡ ${prefix}setprefix`,
    `│ ⬡ ${prefix}setbotname`,
    `│ ⬡ ${prefix}setownername`,
    `│ ⬡ ${prefix}addowner`,
    `│ ⬡ ${prefix}delowner`,
    `│ ⬡ ${prefix}broadcast`,
    '└───────────────────⭓',
    '',
    '┌───⭓ ⚡ 𝗚𝗥𝗢𝗨𝗣 𝗠𝗔𝗡𝗔𝗚𝗘𝗠𝗘𝗡𝗧 ⭓───',
    `│ ⬡ ${prefix}antilink`,
    `│ ⬡ ${prefix}welcome`,
    `│ ⬡ ${prefix}setwelcome`,
    `│ ⬡ ${prefix}lock`,
    `│ ⬡ ${prefix}unlock`,
    `│ ⬡ ${prefix}tagall`,
    `│ ⬡ ${prefix}hidetag`,
    `│ ⬡ ${prefix}kick`,
    `│ ⬡ ${prefix}promote`,
    `│ ⬡ ${prefix}demote`,
    '└───────────────────⭓'
  ].join('\n');
}

function pairingDigits(value) {
  return String(value || '').replace(/\D/g, '').slice(0, 8);
}

function statusPayload() {
  const connected = state.connection === 'CONNECTED';
  return {
    botName: db.botName,
    ownerName: db.ownerName,
    status: state.connection,
    pairingCode: connected ? '' : state.pairingCode,
    uptime: formatUptime(Date.now() - state.startedAt),
    mode: db.mode,
    prefix: db.prefix,
    tabelaConfigured: Boolean(db.tabela),
    pagamentoConfigured: Boolean(db.pagamento),
    autoReplies: Object.keys(db.autoReplies).length,
    logs: state.logs.map(({ time, message }) => ({ time, message }))
  };
}

app.get('/api/status', (_request, response) => {
  response.json(statusPayload());
});

app.get('/', (_request, response) => {
  const status = statusPayload();
  const escapedLogs = status.logs.map((entry) =>
    `<li><time>${escapeHtml(new Date(entry.time).toLocaleTimeString('pt-MZ', { timeZone: 'Africa/Maputo' }))}</time><span>${escapeHtml(entry.message)}</span></li>`
  ).join('');
  const statusColor = status.status === 'CONNECTED' ? '#47d18c' : '#f5bc57';
  const code = status.pairingCode
    ? `${escapeHtml(status.pairingCode.slice(0, 4))}-${escapeHtml(status.pairingCode.slice(4))}`
    : 'A aguardar código';
  response.type('html').send(`<!doctype html>
<html lang="pt">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="6">
<title>${escapeHtml(status.botName)} — Painel</title>
<style>
:root{color-scheme:dark;--bg:#0b1020;--card:#141b2e;--muted:#9ba8c1;--text:#edf2ff;--line:#26314a;--accent:#8b7bff}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at top,#172140 0,#0b1020 52%);color:var(--text);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:980px;margin:0 auto;padding:36px 18px}.top{margin-bottom:24px}.top p{color:var(--muted);margin:7px 0}
h1{font-size:clamp(28px,5vw,42px);margin:0;letter-spacing:-1px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px}
.card{background:linear-gradient(145deg,#171f35,#11182a);border:1px solid var(--line);border-radius:16px;padding:20px;box-shadow:0 12px 30px #0002}
.label{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:1px}.value{font-size:18px;font-weight:650;margin-top:8px;overflow-wrap:anywhere}
.code{font:700 26px ui-monospace,SFMono-Regular,monospace;letter-spacing:3px;color:#c5bdff}.wide{grid-column:1/-1}.logs{list-style:none;padding:0;margin:10px 0 0;max-height:300px;overflow:auto}
.logs li{display:flex;gap:14px;border-top:1px solid var(--line);padding:10px 0}.logs time{color:var(--muted);white-space:nowrap;font-size:12px}.logs span{overflow-wrap:anywhere}
.pill{display:inline-flex;align-items:center;gap:8px}.dot{width:9px;height:9px;background:${statusColor};border-radius:50%;box-shadow:0 0 12px ${statusColor}}
footer{color:var(--muted);text-align:center;padding:20px;font-size:12px}
@media(max-width:520px){main{padding:24px 12px}.card{padding:16px}.logs li{gap:8px;flex-direction:column}}
</style></head>
<body><main>
<header class="top"><h1>${escapeHtml(status.botName)}</h1><p>Painel de estado e ligação WhatsApp</p></header>
<section class="grid">
<article class="card"><div class="label">Master Owner</div><div class="value">${escapeHtml(status.ownerName)}</div></article>
<article class="card"><div class="label">Estado</div><div class="value pill"><i class="dot"></i>${escapeHtml(status.status)}</div></article>
<article class="card"><div class="label">Código de pareamento</div><div class="value code">${code}</div></article>
<article class="card"><div class="label">Uptime</div><div class="value">${escapeHtml(status.uptime)}</div></article>
<article class="card"><div class="label">Modo</div><div class="value">${escapeHtml(status.mode)}</div></article>
<article class="card"><div class="label">Prefixo</div><div class="value">${escapeHtml(status.prefix)}</div></article>
<article class="card"><div class="label">Tabela / Pagamento</div><div class="value">${status.tabelaConfigured ? 'Tabela configurada' : 'Tabela vazia'} · ${status.pagamentoConfigured ? 'Pagamento configurado' : 'Pagamento vazio'}</div></article>
<article class="card"><div class="label">Auto-replies</div><div class="value">${status.autoReplies}</div></article>
<article class="card wide"><div class="label">Registo em tempo real</div><ul class="logs">${escapedLogs || '<li><span>Sem registos ainda.</span></li>'}</ul></article>
</section><footer>Actualização automática a cada 6 segundos</footer></main>
<script>setTimeout(()=>location.reload(),6000)</script></body></html>`);
});

app.listen(PORT, '0.0.0.0', () => {
  logEvent(`Painel iniciado na porta ${PORT}.`);
});

function getParticipant(metadata, identity) {
  if (!identity || !metadata?.participants) return null;
  const targetNumber = jidNumber(identity) || String(identity).replace(/\D/g, '');
  return metadata.participants.find((participant) => {
    const identifiers = [participant.id, participant.phoneNumber, participant.lid].filter(Boolean);
    return identifiers.some((candidate) =>
      identitiesMatch(candidate, identity)
      || (targetNumber && (jidNumber(candidate) || String(candidate).replace(/\D/g, '')) === targetNumber)
    );
  }) || null;
}

function participantIsAdmin(participant) {
  return Boolean(participant?.admin || participant?.isAdmin || participant?.isSuperAdmin);
}

function botIsAdmin(metadata, socket) {
  const self = socket.user?.id || socket.user?.lid || '';
  const selfAlt = socket.user?.phoneNumber || '';
  const participant = metadata?.participants?.find((entry) =>
    [entry.id, entry.phoneNumber, entry.lid].some((identity) =>
      identitiesMatch(identity, self) || identitiesMatch(identity, selfAlt)
    )
  );
  return participantIsAdmin(participant);
}

async function groupMetadata(socket, jid) {
  if (!jid.endsWith('@g.us')) throw new Error('Este comando só pode ser usado num grupo.');
  return socket.groupMetadata(jid);
}

async function requireGroupPermission(socket, message, sender, { requireBotAdmin = false } = {}) {
  const jid = message.key.remoteJid;
  const metadata = await groupMetadata(socket, jid);
  const owner = isOwner(sender, message, metadata);
  const participant = getParticipant(metadata, sender)
    || getParticipant(metadata, message.key.participantAlt);
  if (!owner && !participantIsAdmin(participant)) {
    throw new Error('Este comando só pode ser usado por um administrador ou pelo owner.');
  }
  if (requireBotAdmin && !botIsAdmin(metadata, socket)) {
    throw new Error('Preciso de ser administrador do grupo para executar esta acção.');
  }
  return metadata;
}

function hasLink(text) {
  return /(?:https?:\/\/|www\.|chat\.whatsapp\.com\/|wa\.me\/|t\.me\/|discord\.gg\/)/i.test(text);
}

async function enforceAntilink(socket, message, text, sender) {
  const jid = message.key.remoteJid;
  if (!jid?.endsWith('@g.us') || !db.antilink[jid] || !hasLink(text)) return false;
  const metadata = await groupMetadata(socket, jid);
  const author = getParticipant(metadata, sender)
    || getParticipant(metadata, message.key.participantAlt);
  if (isOwner(sender, message, metadata) || participantIsAdmin(author)) return false;
  if (botIsAdmin(metadata, socket)) {
    try {
      await socket.sendMessage(jid, { delete: message.key });
    } catch (error) {
      logEvent(`Não foi possível apagar uma mensagem com link: ${error.message}`, 'warn');
    }
  }
  const number = jidNumber(sender) || String(sender).split('@')[0];
  await sendBox(socket, jid, 'Aviso de link', `@${number}, não envie links neste grupo.`, {
    mentions: [sender]
  });
  return true;
}

function commandRest(text, token) {
  return text.slice(token.length).replace(/^\s/, '');
}

function messageLatency(message) {
  const timestamp = Number(message.messageTimestamp);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return 0;
  const receivedAt = timestamp < 1e12 ? timestamp * 1000 : timestamp;
  return Math.max(0, Date.now() - receivedAt);
}

function normalizeKeyword(value) {
  return String(value).trim().toLocaleLowerCase('pt-MZ');
}

function quotedOrText(message, rest) {
  const quote = quotedText(message);
  return quote || rest;
}

function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  return digits;
}

function findTarget(message, rest, metadata) {
  const mention = mentionsFrom(message)[0];
  const quoted = quotedParticipant(message);
  const typed = rest.trim().split(/\s+/)[0] || '';
  const rawTarget = mention || quoted || typed;
  if (!rawTarget) return null;
  const participant = getParticipant(metadata, rawTarget);
  if (participant?.id) return participant.id;
  if (rawTarget.includes('@')) return rawTarget;
  const number = normalizePhone(rawTarget);
  if (!number) return null;
  const byPhone = metadata.participants.find((entry) =>
    normalizePhone(entry.phoneNumber || entry.id) === number
  );
  return byPhone?.id || `${number}@s.whatsapp.net`;
}

function resolveWelcomeText(metadata, participant) {
  const number = jidNumber(participant?.phoneNumber || participant?.id || participant?.lid) || 'utilizador';
  const base = db.welcomeText || db.tabela || `Bem-vindo(a), @user! Escreve ${db.prefix}menu para veres os comandos.`;
  return base.replaceAll('@user', `@${number}`).replaceAll('@group', metadata.subject || 'grupo');
}

async function processGroupCommand(socket, message, sender, command, rest, isSenderOwner) {
  const jid = message.key.remoteJid;
  if (command === 'antilink') {
    const metadata = await requireGroupPermission(socket, message, sender);
    const setting = rest.trim().toLowerCase();
    if (!['on', 'off'].includes(setting)) throw new Error(`Uso: ${db.prefix}antilink on/off`);
    db.antilink[jid] = setting === 'on';
    writeDatabase();
    await sendBox(socket, jid, 'Anti-link actualizado', `O anti-link foi ${setting === 'on' ? 'activado' : 'desactivado'} neste grupo.`);
    return true;
  }
  if (command === 'welcome') {
    await requireGroupPermission(socket, message, sender);
    const setting = rest.trim().toLowerCase();
    if (!['on', 'off'].includes(setting)) throw new Error(`Uso: ${db.prefix}welcome on/off`);
    db.welcome[jid] = setting === 'on';
    writeDatabase();
    await sendBox(socket, jid, 'Boas-vindas actualizadas', `As boas-vindas foram ${setting === 'on' ? 'activadas' : 'desactivadas'} neste grupo.`);
    return true;
  }
  if (command === 'setwelcome') {
    await requireGroupPermission(socket, message, sender);
    const welcomeText = quotedOrText(message, rest);
    if (!welcomeText.trim()) throw new Error(`Indica o texto ou responde a uma mensagem. Uso: ${db.prefix}setwelcome <texto>`);
    db.welcomeText = welcomeText;
    writeDatabase();
    await sendBox(socket, jid, 'Boas-vindas guardadas', 'O texto foi guardado. Usa @user para identificar a pessoa e @group para o nome do grupo.');
    return true;
  }
  if (command === 'lock' || command === 'unlock') {
    await requireGroupPermission(socket, message, sender, { requireBotAdmin: true });
    await socket.groupSettingUpdate(jid, command === 'lock' ? 'announcement' : 'not_announcement');
    await sendBox(socket, jid, command === 'lock' ? 'Grupo fechado' : 'Grupo aberto',
      command === 'lock' ? 'Só os administradores podem enviar mensagens.' : 'Todos os participantes podem enviar mensagens.');
    return true;
  }
  if (command === 'tagall' || command === 'hidetag') {
    const metadata = await requireGroupPermission(socket, message, sender);
    const members = metadata.participants || [];
    const mentions = members.map((participant) => participant.id).filter(Boolean);
    const text = quotedOrText(message, rest);
    if (command === 'tagall') {
      const visible = members.map((participant) => {
        const number = jidNumber(participant.phoneNumber || participant.id || participant.lid)
          || String(participant.id || participant.lid || '').split('@')[0];
        return `│ @${number}`;
      });
      await socket.sendMessage(jid, {
        text: actionBox('Atenção, grupo', [text || 'Menção geral', ...visible].join('\n')),
        mentions
      });
    } else {
      await socket.sendMessage(jid, {
        text: actionBox('Atenção, grupo', text || 'Foi feita uma menção geral.'),
        mentions
      });
    }
    return true;
  }
  if (['kick', 'promote', 'demote'].includes(command)) {
    const metadata = await requireGroupPermission(socket, message, sender, { requireBotAdmin: true });
    const target = findTarget(message, rest, metadata);
    if (!target) throw new Error(`Indica uma pessoa por @menção, resposta ou número. Uso: ${db.prefix}${command} <número>`);
    if (identitiesMatch(target, socket.user?.id) || identitiesMatch(target, socket.user?.lid)) {
      throw new Error('Não posso executar esta acção sobre mim próprio.');
    }
    const action = command === 'kick' ? 'remove' : command;
    await socket.groupParticipantsUpdate(jid, [target], action);
    const titles = { kick: 'Participante removido', promote: 'Participante promovido', demote: 'Participante rebaixado' };
    const number = jidNumber(target) || target.split('@')[0];
    await sendBox(socket, jid, titles[command], `A acção foi concluída para @${number}.`, { mentions: [target] });
    return true;
  }
  return false;
}

async function processMessage(socket, message) {
  if (!message?.message || message.key.fromMe) return;
  const jid = message.key.remoteJid;
  if (!jid || jid === 'status@broadcast') return;
  const text = messageText(message);
  if (!text) return;
  const sender = getSenderJid(message);

  if (jid.endsWith('@g.us')) {
    const moderated = await enforceAntilink(socket, message, text, sender);
    if (moderated) return;
  }

  const senderIsOwner = isOwner(sender, message);
  if (db.mode === 'private' && !senderIsOwner) return;
  const prefix = db.prefix;
  const hasPrefix = text.startsWith(prefix);
  if (!hasPrefix) {
    const plainCommand = normalizeKeyword(text.trim());
    if (plainCommand === 'tabela') {
      await sendSavedText(socket, jid, 'tabela', message);
      return;
    }
    if (plainCommand === 'pagamento') {
      await sendSavedText(socket, jid, 'pagamento', message);
      return;
    }
    const key = Object.keys(db.autoReplies)
      .sort((left, right) => right.length - left.length)
      .find((keyword) => normalizeKeyword(text).includes(normalizeKeyword(keyword)));
    if (key) await socket.sendMessage(jid, { text: db.autoReplies[key] }, { quoted: message });
    return;
  }

  const firstSpace = text.search(/\s/);
  const token = firstSpace === -1 ? text : text.slice(0, firstSpace);
  const command = token.slice(prefix.length).toLowerCase();
  const rest = commandRest(text, token);
  if (!command) return;

  if (['antilink', 'welcome', 'setwelcome', 'lock', 'unlock', 'tagall', 'hidetag', 'kick', 'promote', 'demote'].includes(command)) {
    await processGroupCommand(socket, message, sender, command, rest, senderIsOwner);
    return;
  }
  if (command === 'menu') {
    await socket.sendMessage(jid, { text: menuText(sender, socket), mentions: [sender] }, { quoted: message });
    return;
  }
  if (command === 'ping') {
    await sendBox(socket, jid, 'Pong ⚡', `Latência: ${messageLatency(message)} ms`, { quoted: message });
    return;
  }
  if (command === 'alive') {
    const aliveLines = header(sender, socket).split('\n');
    aliveLines.splice(-1, 0, `┃ ⚡ 𝗟𝗮𝘁𝗲̂𝗻𝗰𝗶𝗮: ${messageLatency(message)} ms`);
    await socket.sendMessage(jid, {
      text: aliveLines.join('\n')
    }, { quoted: message });
    return;
  }
  if (command === 'tabela' || command === 'pagamento') {
    await sendSavedText(socket, jid, command, message);
    return;
  }
  if (command === 'listreply') {
    const entries = Object.keys(db.autoReplies);
    await sendBox(socket, jid, 'Respostas automáticas', entries.length
      ? entries.map((keyword) => `• ${keyword}`).join('\n')
      : 'Ainda não há respostas automáticas configuradas.', { quoted: message });
    return;
  }

  const ownerOnlyCommands = new Set([
    'settabela', 'setpagamento', 'addreply', 'delreply', 'public', 'private',
    'setprefix', 'setbotname', 'setownername', 'addowner', 'delowner', 'broadcast'
  ]);
  if (ownerOnlyCommands.has(command) && !senderIsOwner) {
    await sendBox(socket, jid, 'Acesso recusado', 'Este comando está reservado ao Master Owner.', { quoted: message });
    return;
  }

  if (command === 'settabela' || command === 'setpagamento') {
    const value = quotedOrText(message, rest);
    if (!value) throw new Error(`Indica um texto ou responde a uma mensagem. Uso: ${prefix}${command} <texto>`);
    const property = command === 'settabela' ? 'tabela' : 'pagamento';
    db[property] = value;
    writeDatabase();
    await sendBox(socket, jid, 'Conteúdo guardado', `O conteúdo de ${property} foi actualizado.`, { quoted: message });
    return;
  }
  if (command === 'addreply') {
    const separator = rest.indexOf('|');
    if (separator < 0) throw new Error(`Uso: ${prefix}addreply <palavra> | <resposta>`);
    const keyword = rest.slice(0, separator).trim();
    const response = rest.slice(separator + 1).trim();
    if (!keyword || !response) throw new Error('A palavra-chave e a resposta não podem estar vazias.');
    db.autoReplies[keyword] = response;
    writeDatabase();
    await sendBox(socket, jid, 'Resposta automática adicionada', `Palavra-chave: ${keyword}`, { quoted: message });
    return;
  }
  if (command === 'delreply') {
    const keyword = rest.trim();
    const existing = Object.keys(db.autoReplies).find((key) => normalizeKeyword(key) === normalizeKeyword(keyword));
    if (!existing) throw new Error('Essa palavra-chave não está registada.');
    delete db.autoReplies[existing];
    writeDatabase();
    await sendBox(socket, jid, 'Resposta automática removida', `Palavra-chave: ${existing}`, { quoted: message });
    return;
  }
  if (command === 'public' || command === 'private') {
    db.mode = command;
    writeDatabase();
    await sendBox(socket, jid, 'Modo actualizado', `O bot está agora no modo ${command === 'public' ? 'público' : 'privado'}.`, { quoted: message });
    return;
  }
  if (command === 'setprefix') {
    const nextPrefix = rest.trim();
    if (nextPrefix.length < 1 || nextPrefix.length > 3 || /\s/.test(nextPrefix)) {
      throw new Error('O prefixo deve ter entre 1 e 3 caracteres, sem espaços.');
    }
    db.prefix = nextPrefix;
    writeDatabase();
    await sendBox(socket, jid, 'Prefixo actualizado', `O novo prefixo é [ ${nextPrefix} ].`, { quoted: message });
    return;
  }
  if (command === 'setbotname' || command === 'setownername') {
    const value = rest.trim();
    if (!value) throw new Error('Indica o novo nome.');
    const property = command === 'setbotname' ? 'botName' : 'ownerName';
    db[property] = value;
    writeDatabase();
    await sendBox(socket, jid, 'Nome actualizado', `${property === 'botName' ? 'Bot' : 'Owner'}: ${boldUnicode(value)}`, { quoted: message });
    return;
  }
  if (command === 'addowner' || command === 'delowner') {
    const mentioned = mentionsFrom(message)[0];
    const quoted = quotedParticipant(message);
    const value = mentioned || quoted || rest.trim();
    let number = jidNumber(value) || normalizePhone(value);
    if (!jidNumber(value) && (mentioned || quoted) && jid.endsWith('@g.us')) {
      const metadata = await groupMetadata(socket, jid);
      const participant = getParticipant(metadata, value);
      number = normalizePhone(participant?.phoneNumber || jidNumber(participant?.id) || '');
    }
    if (!number) throw new Error('Indica um número válido ou menciona uma pessoa.');
    if (command === 'addowner') {
      if (ownerNumbers().includes(number)) throw new Error('Esse número já é owner.');
      db.owners.push(number);
      writeDatabase();
      await sendBox(socket, jid, 'Owner adicionado', `O número ${number} tem agora permissões de owner.`, { quoted: message });
      return;
    }
    const index = ownerNumbers().indexOf(number);
    if (index < 0) throw new Error('Esse número não está na lista de owners.');
    if (db.owners.length <= 1) throw new Error('Não é possível remover o último owner.');
    db.owners.splice(index, 1);
    writeDatabase();
    await sendBox(socket, jid, 'Owner removido', `O número ${number} foi removido da lista.`, { quoted: message });
    return;
  }
  if (command === 'broadcast') {
    const content = quotedOrText(message, rest);
    if (!content) throw new Error(`Indica o texto ou responde a uma mensagem. Uso: ${prefix}broadcast <texto>`);
    const groups = await socket.groupFetchAllParticipating();
    const groupIds = Object.keys(groups);
    let sent = 0;
    let failed = 0;
    for (const groupJid of groupIds) {
      try {
        await socket.sendMessage(groupJid, {
          text: actionBox('Comunicado', content)
        });
        sent += 1;
      } catch (error) {
        failed += 1;
        logEvent(`Falha no broadcast para ${groupJid}: ${error.message}`, 'warn');
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    await sendBox(socket, jid, 'Broadcast concluído', `Enviados: ${sent}\nFalhados: ${failed}`, { quoted: message });
    return;
  }
}

async function sendSavedText(socket, jid, property, message) {
  if (db[property]) {
    await socket.sendMessage(jid, { text: db[property] }, { quoted: message });
  } else {
    const label = property === 'tabela' ? 'Tabela' : 'Pagamento';
    await sendBox(socket, jid, `${label} não configurada`, `O conteúdo ainda não foi definido.`, { quoted: message });
  }
}

async function handleMessage(socket, message) {
  try {
    await processMessage(socket, message);
  } catch (error) {
    logEvent(`Erro ao processar mensagem: ${error.message}`, 'error');
    const jid = message?.key?.remoteJid;
    if (jid && jid !== 'status@broadcast') {
      try {
        await sendBox(socket, jid, 'Não foi possível concluir', error.message, { quoted: message });
      } catch (sendError) {
        logEvent(`Não foi possível enviar a mensagem de erro: ${sendError.message}`, 'error');
      }
    }
  }
}

async function handleParticipantsUpdate(socket, update) {
  if (update.action !== 'add' || !db.welcome[update.id]) return;
  const metadata = await groupMetadata(socket, update.id);
  const participants = (metadata.participants || []).filter((participant) =>
    update.participants.some((identity) =>
      [participant.id, participant.phoneNumber, participant.lid].some((candidate) => identitiesMatch(identity, candidate))
    )
  );
  for (const participant of participants) {
    const user = participant.id || participant.phoneNumber || participant.lid;
    const number = jidNumber(participant.phoneNumber || participant.id || participant.lid);
    const text = resolveWelcomeText(metadata, participant);
    await socket.sendMessage(update.id, {
      text: actionBox('Boas-vindas', text),
      mentions: [user].filter(Boolean)
    });
    if (!number) logEvent('Uma pessoa foi recebida no grupo sem número de telefone disponível.', 'warn');
  }
}

function scheduleReconnect(delay = state.reconnectDelay) {
  if (state.shuttingDown || state.reconnectTimer) return;
  state.connection = 'DISCONNECTED';
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    void startBot();
  }, delay);
}

async function startBot() {
  if (state.shuttingDown) return;
  state.connection = 'CONNECTING';
  try {
    const { state: authState, saveCreds } = await useMultiFileAuthState(SESSION_PATH);
    const { version } = await fetchLatestBaileysVersion();
    const socket = makeWASocket({
      version,
      auth: {
        creds: authState.creds,
        keys: makeCacheableSignalKeyStore(authState.keys, logger)
      },
      logger,
      printQRInTerminal: false,
      markOnlineOnConnect: true,
      generateHighQualityLinkPreview: false
    });
    state.socket = socket;
    socket.ev.on('creds.update', saveCreds);
    socket.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const message of messages) void handleMessage(socket, message);
    });
    socket.ev.on('group-participants.update', (update) => {
      void handleParticipantsUpdate(socket, update).catch((error) => {
        logEvent(`Erro nas boas-vindas: ${error.message}`, 'error');
      });
    });
    socket.ev.on('connection.update', (update) => {
      if (update.connection === 'open') {
        state.connection = 'CONNECTED';
        state.connectedAt = Date.now();
        state.pairingCode = '';
        state.reconnectDelay = 3000;
        logEvent('Ligação WhatsApp estabelecida.');
      } else if (update.connection === 'connecting') {
        state.connection = 'CONNECTING';
      } else if (update.connection === 'close') {
        state.connection = 'DISCONNECTED';
        const statusCode = update.lastDisconnect?.error?.output?.statusCode;
        logEvent(`Ligação encerrada${statusCode ? ` (código ${statusCode})` : ''}.`, 'warn');
        if (statusCode === DisconnectReason.loggedOut) {
          try {
            fs.rmSync(SESSION_PATH, { recursive: true, force: true });
            state.pairingCode = '';
            logEvent('Sessão terminada; a autenticação será reiniciada.', 'warn');
          } catch (error) {
            logEvent(`Não foi possível limpar a sessão: ${error.message}`, 'error');
          }
        }
        state.reconnectDelay = Math.min(Math.max(state.reconnectDelay * 2, 3000), 30000);
        scheduleReconnect(state.reconnectDelay);
      }
    });

    if (!authState.creds.registered) {
      const phone = String(process.env.PHONE_NUMBER || '').replace(/\D/g, '');
      if (!phone) {
        logEvent('Define PHONE_NUMBER com o número WhatsApp em formato internacional para obter o código de pareamento.', 'warn');
      } else {
        setTimeout(async () => {
          if (state.socket !== socket || authState.creds.registered) return;
          try {
            const rawCode = await socket.requestPairingCode(phone);
            const digits = pairingDigits(rawCode);
            if (digits.length !== 8) throw new Error('O WhatsApp não devolveu um código de pareamento de 8 dígitos.');
            state.pairingCode = `${digits.slice(0, 4)}-${digits.slice(4)}`;
            logEvent(`Código de pareamento: ${state.pairingCode}`);
            console.log(`Código de pareamento: ${state.pairingCode}`);
          } catch (error) {
            logEvent(`Não foi possível obter o código de pareamento: ${error.message}`, 'error');
          }
        }, 3000);
      }
    }
  } catch (error) {
    state.connection = 'DISCONNECTED';
    logEvent(`Falha ao iniciar a ligação WhatsApp: ${error.message}`, 'error');
    state.reconnectDelay = Math.min(Math.max(state.reconnectDelay * 2, 3000), 30000);
    scheduleReconnect(state.reconnectDelay);
  }
}

process.on('SIGINT', () => {
  state.shuttingDown = true;
  if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
  state.socket?.end(new Error('Processo encerrado.'));
  process.exit(0);
});

process.on('SIGTERM', () => {
  state.shuttingDown = true;
  if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
  state.socket?.end(new Error('Processo encerrado.'));
  process.exit(0);
});

void startBot();
