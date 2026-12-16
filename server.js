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

const APP_VERSION = '1.0.4';
const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_PLAYERS = 50;
const MAX_NAME_LENGTH = 24;
const MAX_CHAT_LENGTH = 200;
const MAX_AVATAR_BYTES = 8192;
const HEARTBEAT_MS = 30000;

const VALID_ANIMS = new Set(['idle', 'walk', 'run', 'jump']);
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

// Envia para todos os jogadores que já entraram, exceto `exceptId` (se dado).
function broadcast(message, exceptId = null) {
  const data = JSON.stringify(message);
  for (const player of players.values()) {
    if (player.id === exceptId) continue;
    if (player.ws.readyState === WebSocket.OPEN) player.ws.send(data);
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
    const body = JSON.stringify({ ok: true, players: players.size });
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
            x: 0,
            y: 0,
            z: 0,
            ry: 0,
            anim: 'idle',
          };
          players.set(id, player);
          connection.joined = true;

          const others = [...players.values()]
            .filter((p) => p.id !== id)
            .map(publicPlayer);
          send(ws, { type: 'welcome', id, players: others });
          broadcast({ type: 'player_joined', player: publicPlayer(player) }, id);
          console.log(`[join] ${name} entrou (id=${id}) — total: ${players.size}`);
        } else {
          // Reenvio de join = atualização de nome/avatar.
          const player = players.get(id);
          if (!player) return;
          player.name = name;
          player.avatar = avatar;
          broadcast({ type: 'player_updated', player: publicPlayer(player) }, id);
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

        broadcast(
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
        // Ecoa para todo mundo, inclusive quem enviou.
        broadcast({ type: 'chat', id, name: player.name, text });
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
        broadcast({ type: 'emote', id, emote: msg.emote }, id);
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
      broadcast({ type: 'player_left', id });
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
