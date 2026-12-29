// Servidor multiplayer da Pryx
// Node.js (>= 18) + ws. Estado apenas em memória (sem banco nesta fase).
//
// - HTTP: serve o jogo (index.html na raiz ou em public/) em /
// - GET /health -> {"ok":true,"players":N}
// - GET /version.json -> {"version":"x.y.z",...} (atualizador automático)
// - WebSocket em /ws, mensagens JSON em texto (ver README.md)

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const APP_VERSION = '1.1.12';
const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_PLAYERS = 50;
const MAX_NAME_LENGTH = 24;
const MAX_CHAT_LENGTH = 200;
const MAX_AVATAR_BYTES = 8192;
const HEARTBEAT_MS = 30000;

const VALID_ANIMS = new Set(['idle', 'walk', 'run', 'jump']);
// Salas: "hub" e uma sala por mini jogo (id do jogo). Qualquer mini jogo
// futuro fica online automaticamente ao entrar na sala com o id dele.
const ROOM_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const VALID_GAME_EVENTS = new Set(['progress', 'coin', 'finish', 'start']);
const VALID_EMOTES = new Set(['acenar', 'dancar', 'pular', 'girar']);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function clampNumber(value, min, max, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Remove tags HTML, caracteres de controle e espaços repetidos nas pontas.
function sanitizeText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/<[^>]*>/g, '')
    .replace(/[<>]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function sanitizeName(value) {
  const name = sanitizeText(value, MAX_NAME_LENGTH);
  return name || 'Jogador';
}

// Aceita só objeto simples e com tamanho razoável; qualquer outra coisa vira {}.
function sanitizeAvatar(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  try {
    const serialized = JSON.stringify(value);
    if (!serialized || serialized.length > MAX_AVATAR_BYTES) return {};
    // Reparse para descartar getters/chaves estranhas e ficar com dados puros.
    const parsed = JSON.parse(serialized);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    delete parsed.__proto__;
    delete parsed.constructor;
    delete parsed.prototype;
    return parsed;
  } catch {
    return {};
  }
}

// Janela deslizante simples para limitar taxa de mensagens por conexão.
function isRateLimited(timestamps, limit, windowMs, now) {
  while (timestamps.length && now - timestamps[0] >= windowMs) timestamps.shift();
  if (timestamps.length >= limit) return true;
  timestamps.push(now);
  return false;
}

// ---------------------------------------------------------------------------
// Estado dos jogadores (em memória)
// ---------------------------------------------------------------------------

/** @type {Map<string, object>} id -> jogador */
const players = new Map();

function publicPlayer(player) {
  return {
    id: player.id,
    name: player.name,
    room: player.room,
    avatar: player.avatar,
    x: player.x,
    y: player.y,
    z: player.z,
    ry: player.ry,
    anim: player.anim,
  };
}

function send(ws, message) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function sendError(ws, message) {
  send(ws, { type: 'error', message });
}

// Envia para os jogadores de uma sala, exceto `exceptId` (se dado).
// Movimento, chat, emotes e eventos de jogo só circulam dentro da sala:
// quem está no hub não recebe o que acontece dentro de um mini jogo e
// vice-versa. Mini jogos futuros ganham sala própria pelo id do jogo.
function broadcastRoom(room, message, exceptId = null) {
  const data = JSON.stringify(message);
  for (const player of players.values()) {
    if (player.room !== room) continue;
    if (player.id === exceptId) continue;
    if (player.ws.readyState === WebSocket.OPEN) player.ws.send(data);
  }
}

function playersInRoom(room, exceptId = null) {
  return [...players.values()]
    .filter((player) => player.room === room && player.id !== exceptId)
    .map(publicPlayer);
}

// Contagem de jogadores por sala, para os anéis do Lobby mostrarem em
// tempo real quantos estão jogando cada mini jogo.
function roomCounts() {
  const counts = { hub: 0, parkour: 0, moedas: 0, aneis: 0 };
  for (const player of players.values()) {
    counts[player.room] = (counts[player.room] || 0) + 1;
  }
  return counts;
}

function broadcastRoomCounts() {
  const data = JSON.stringify({ type: 'room_counts', counts: roomCounts() });
  for (const player of players.values()) {
    if (player.ws.readyState === WebSocket.OPEN) player.ws.send(data);
  }
}

// Estado compartilhado por sala de mini jogo (em memória). Hoje guarda as
// moedas já pegas na Caça às Moedas para o servidor arbitrar quem pegou
// primeiro; salas vazias são descartadas.
const roomStates = new Map();

function roomState(room) {
  if (!roomStates.has(room)) {
    roomStates.set(room, { coinClaims: new Map(), roundStartedAt: 0 });
  }
  return roomStates.get(room);
}

function dropRoomStateIfEmpty(room) {
  const occupied = [...players.values()].some((player) => player.room === room);
  if (!occupied) roomStates.delete(room);
}

// Dados de evento de jogo: só objeto simples e pequeno, sem chaves perigosas.
function sanitizeGameData(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  try {
    const serialized = JSON.stringify(value);
    if (!serialized || serialized.length > 1024) return {};
    const parsed = JSON.parse(serialized);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    delete parsed.__proto__;
    delete parsed.constructor;
    delete parsed.prototype;
    return parsed;
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// HTTP: arquivos estáticos + /health
// ---------------------------------------------------------------------------

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function serveStatic(req, res, pathname) {
  let relativePath;
  try {
    relativePath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Requisição inválida');
    return;
  }
  if (relativePath === '/' || relativePath === '') relativePath = '/index.html';

  const sendContent = (target, content) => {
    const type = MIME_TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': content.length,
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : content);
  };

  // Arquivos do PWA servidos da raiz (lista fechada).
  const PWA_FILES = new Set(['/manifest.webmanifest', '/sw.js', '/icon-192.png', '/icon-512.png']);
  if (PWA_FILES.has(relativePath)) {
    const target = path.join(__dirname, relativePath.slice(1));
    fs.readFile(target, (readErr, content) => {
      if (readErr) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Não encontrado');
        return;
      }
      sendContent(target, content);
    });
    return;
  }

  // O jogo pode ficar na raiz (index.html, upload simples pelo celular)
  // ou em public/index.html. Só o index e os arquivos PWA são servidos da
  // raiz, nunca o código do servidor.
  if (relativePath === '/index.html') {
    const candidates = [
      path.join(__dirname, 'index.html'),
      path.join(PUBLIC_DIR, 'index.html'),
    ];
    const tryNext = (index) => {
      if (index >= candidates.length) {
        // Sem o HTML o servidor continua de pé (só o multiplayer).
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Servidor multiplayer da Pryx no ar. Conecte em /ws');
        return;
      }
      fs.readFile(candidates[index], (readErr, content) => {
        if (readErr) tryNext(index + 1);
        else sendContent(candidates[index], content);
      });
    };
    tryNext(0);
    return;
  }

  const filePath = path.normalize(path.join(PUBLIC_DIR, relativePath));
  // Proteção contra path traversal (../ fora de public/).
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Proibido');
    return;
  }

  fs.stat(filePath, (statErr, stats) => {
    const target = !statErr && stats.isDirectory()
      ? path.join(filePath, 'index.html')
      : filePath;

    fs.readFile(target, (readErr, content) => {
      if (readErr) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Não encontrado');
        return;
      }
      sendContent(target, content);
    });
  });
}

const server = http.createServer((req, res) => {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  let pathname = '/';
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    pathname = '/';
  }

  if (pathname === '/health') {
    const body = JSON.stringify({ ok: true, players: players.size, rooms: new Set([...players.values()].map((player) => player.room)).size });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }

  if (pathname === '/version.json') {
    const body = JSON.stringify({
      version: APP_VERSION,
      name: 'Pryx',
      url: 'https://pryx.onrender.com/',
      apk: 'https://github.com/ai-apps-spec/Pryx---plataforma-de-mini-jogos-/releases/latest',
      apkDownload: 'https://github.com/ai-apps-spec/Pryx---plataforma-de-mini-jogos-/releases/download/v'
        + APP_VERSION + '/Pryx-v' + APP_VERSION + '.apk',
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Método não permitido');
    return;
  }

  serveStatic(req, res, pathname);
});

// ---------------------------------------------------------------------------
// WebSocket: /ws
// ---------------------------------------------------------------------------

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16384 });

wss.on('connection', (ws) => {
  const id = crypto.randomUUID();
  ws.isAlive = true;

  const connection = {
    id,
    ws,
    joined: false,
    moveTimestamps: [],
    chatTimestamps: [],
    emoteTimestamps: [],
    gameEventTimestamps: [],
    messageTimestamps: [],
  };

  if (players.size >= MAX_PLAYERS) {
    sendError(ws, 'O servidor está cheio no momento. Tente de novo em alguns minutos.');
    ws.close(1013, 'Servidor cheio');
    return;
  }

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    const now = Date.now();

    // Limite geral anti-flood: 80 mensagens por segundo por conexão.
    if (isRateLimited(connection.messageTimestamps, 80, 1000, now)) return;

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      sendError(ws, 'Mensagem inválida: envie JSON válido.');
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      sendError(ws, 'Mensagem inválida: campo "type" é obrigatório.');
      return;
    }

    switch (msg.type) {
      case 'join': {
        const name = sanitizeName(msg.name);
        const avatar = sanitizeAvatar(msg.avatar);

        if (!connection.joined) {
          if (players.size >= MAX_PLAYERS) {
            sendError(ws, 'O servidor está cheio no momento. Tente de novo em alguns minutos.');
            ws.close(1013, 'Servidor cheio');
            return;
          }
          const player = {
            id,
            ws,
            name,
            avatar,
            room: 'hub',
            x: 0,
            y: 0,
            z: 0,
            ry: 0,
            anim: 'idle',
          };
          players.set(id, player);
          connection.joined = true;

          send(ws, { type: 'welcome', id, room: player.room, players: playersInRoom(player.room, id) });
          broadcastRoom(player.room, { type: 'player_joined', player: publicPlayer(player) }, id);
          broadcastRoomCounts();
          console.log(`[join] ${name} entrou (id=${id}) — total: ${players.size}`);
        } else {
          // Reenvio de join = atualização de nome/avatar.
          const player = players.get(id);
          if (!player) return;
          player.name = name;
          player.avatar = avatar;
          broadcastRoom(player.room, { type: 'player_updated', player: publicPlayer(player) }, id);
          console.log(`[update] ${name} atualizou nome/avatar (id=${id}) — total: ${players.size}`);
        }
        break;
      }

      case 'move': {
        const player = players.get(id);
        if (!player) {
          sendError(ws, 'Entre no jogo (join) antes de se mover.');
          return;
        }
        // No máximo 40 movimentos por segundo por conexão.
        if (isRateLimited(connection.moveTimestamps, 40, 1000, now)) return;

        player.x = clampNumber(msg.x, -1000, 1000, player.x);
        player.y = clampNumber(msg.y, -1000, 1000, player.y);
        player.z = clampNumber(msg.z, -1000, 1000, player.z);
        player.ry = clampNumber(msg.ry, -Math.PI * 4, Math.PI * 4, player.ry);
        player.anim = VALID_ANIMS.has(msg.anim) ? msg.anim : 'idle';

        broadcastRoom(
          player.room,
          {
            type: 'player_moved',
            id,
            x: player.x,
            y: player.y,
            z: player.z,
            ry: player.ry,
            anim: player.anim,
          },
          id,
        );
        break;
      }

      case 'chat': {
        const player = players.get(id);
        if (!player) {
          sendError(ws, 'Entre no jogo (join) antes de falar no chat.');
          return;
        }
        // No máximo 5 mensagens de chat a cada 5 segundos por conexão.
        if (isRateLimited(connection.chatTimestamps, 5, 5000, now)) {
          sendError(ws, 'Calma aí: você está mandando mensagens rápido demais.');
          return;
        }
        const text = sanitizeText(msg.text, MAX_CHAT_LENGTH);
        if (!text) return;
        // Ecoa para a sala, inclusive quem enviou.
        broadcastRoom(player.room, { type: 'chat', id, name: player.name, text });
        break;
      }

      case 'emote': {
        const player = players.get(id);
        if (!player) {
          sendError(ws, 'Entre no jogo (join) antes de usar emotes.');
          return;
        }
        if (!VALID_EMOTES.has(msg.emote)) {
          sendError(ws, 'Emote desconhecido.');
          return;
        }
        // No máximo 5 emotes a cada 5 segundos por conexão.
        if (isRateLimited(connection.emoteTimestamps, 5, 5000, now)) return;
        broadcastRoom(player.room, { type: 'emote', id, emote: msg.emote }, id);
        break;
      }

      case 'join_room': {
        const player = players.get(id);
        if (!player) {
          sendError(ws, 'Entre no jogo (join) antes de trocar de sala.');
          return;
        }
        const room = typeof msg.room === 'string' ? msg.room.trim().toLowerCase() : '';
        if (!ROOM_PATTERN.test(room)) {
          sendError(ws, 'Sala inválida.');
          return;
        }
        if (room === player.room) {
          send(ws, { type: 'welcome_room', room, players: playersInRoom(room, id), takenCoins: [...roomState(room).coinClaims.keys()] });
          return;
        }
        const previousRoom = player.room;
        broadcastRoom(previousRoom, { type: 'player_left', id }, id);
        player.room = room;
        dropRoomStateIfEmpty(previousRoom);
        send(ws, { type: 'welcome_room', room, players: playersInRoom(room, id), takenCoins: [...roomState(room).coinClaims.keys()] });
        broadcastRoom(room, { type: 'player_joined', player: publicPlayer(player) }, id);
        broadcastRoomCounts();
        console.log(`[room] ${player.name} foi de ${previousRoom} para ${room} (id=${id})`);
        break;
      }

      case 'game_event': {
        const player = players.get(id);
        if (!player) {
          sendError(ws, 'Entre no jogo (join) antes de enviar eventos.');
          return;
        }
        if (!VALID_GAME_EVENTS.has(msg.event)) {
          sendError(ws, 'Evento de jogo desconhecido.');
          return;
        }
        // No máximo 30 eventos de jogo por segundo por conexão.
        if (isRateLimited(connection.gameEventTimestamps, 30, 1000, now)) return;
        const data = sanitizeGameData(msg.data);
        const state = roomState(player.room);

        if (msg.event === 'start') {
          // Nova rodada só limpa as moedas se a anterior já acabou
          // (sem moedas pegas ou rodada antiga), para ninguém resetar
          // as moedas compartilhadas no meio do jogo dos outros.
          if (state.coinClaims.size === 0 || now - state.roundStartedAt > 90000) {
            state.coinClaims.clear();
            state.roundStartedAt = now;
          }
        }

        if (msg.event === 'coin') {
          const coinId = sanitizeText(String(data.coinId ?? ''), 64);
          if (!coinId) return;
          data.coinId = coinId;
          const claimedBy = state.coinClaims.get(coinId);
          if (claimedBy && claimedBy !== id) {
            // Outro jogador pegou primeiro: esta moeda não conta.
            send(ws, { type: 'coin_denied', coinId });
            return;
          }
          state.coinClaims.set(coinId, id);
        }

        broadcastRoom(
          player.room,
          { type: 'game_event', id, name: player.name, event: msg.event, data },
          id,
        );
        break;
      }

      default:
        sendError(ws, `Tipo de mensagem desconhecido: ${sanitizeText(msg.type, 32)}`);
    }
  });

  const cleanup = () => {
    const player = players.get(id);
    if (player) {
      players.delete(id);
      broadcastRoom(player.room, { type: 'player_left', id });
      dropRoomStateIfEmpty(player.room);
      broadcastRoomCounts();
      console.log(`[leave] ${player.name} saiu (id=${id}) — total: ${players.size}`);
    }
    connection.joined = false;
  };

  ws.on('close', cleanup);
  ws.on('error', (err) => {
    console.error(`[ws] erro na conexão ${id}: ${err.message}`);
    cleanup();
  });
});

// Heartbeat: derruba conexões mortas que não respondem ao ping.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_MS);

wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, HOST, () => {
  console.log(`Pryx — servidor multiplayer ouvindo em http://${HOST}:${PORT}`);
  console.log(`WebSocket em ws://${HOST}:${PORT}/ws · Health em http://${HOST}:${PORT}/health`);
});
