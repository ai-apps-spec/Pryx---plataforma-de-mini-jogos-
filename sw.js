// Service worker da Pryx (PWA).
// Rede primeiro para a página: o atualizador automático continua entregando
// a versão nova. O cache é só reserva para abrir offline.
'use strict';

const CACHE_NAME = 'pryx-v1.1.12';
const APP_SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Nunca cachear versão, saúde do servidor ou multiplayer.
  if (url.pathname === '/version.json' || url.pathname === '/health' || url.pathname === '/ws') {
    return;
  }
  if (url.origin !== self.location.origin) return;

  const isPage = request.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html';
  if (isPage) {
    // Rede primeiro: sempre a versão mais nova; cache só se estiver offline.
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put('/index.html', copy)).catch(() => {});
          return response;
        })
        .catch(() => caches.match('/index.html', { ignoreSearch: true }))
    );
    return;
  }

  // Demais arquivos do app: cache primeiro, atualizando em segundo plano.
  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
