// SPDX-License-Identifier: GPL-2.0-only
/*
 * Copyright (C) 2026 Arthur <arthur.paludo.c@gmail.com>
 */

const CACHE_NAME = 'flashcards-v15.84'; // Increment version to trigger update

const BASE_PATH = self.registration && self.registration.scope 
  ? new URL(self.registration.scope).pathname.replace(/\/$/, '') 
  : '';

const RAW_ASSETS = [
  '/',
  '/index.html',
  '/pages/game.html',
  '/pages/generate.html',
  '/pages/stats.html',
  '/pages/bulk-add.html',
  '/pages/how-to-write-good-flashcards.html',
  '/css/tailwind.min.css',
  '/css/style.css',
  '/css/distortion-waves.css',
  '/assets/fonts/fonts.css',
  '/assets/fonts/bitcount-prop-single.woff2',
  '/assets/fonts/material-symbols-rounded.woff2',
  '/assets/fonts/roboto-flex.woff2',
  '/assets/vendor/material-web.bundle.js',
  '/assets/vendor/purify.min.js',
  '/assets/audio/tutorial_hello.mp3',
  '/assets/audio/tutorial_hey.mp3',
  '/assets/audio/tutorial_listen.mp3',
  '/assets/audio/tutorial_look.mp3',
  '/assets/audio/tutorial_out.mp3',
  '/assets/audio/trophy.mp3',
  '/assets/img/trophy.svg',
  '/assets/img/pro_avatar_ring.png',
  '/assets/img/pro_tier_wave.svg',
  '/assets/img/select_all.svg',
  '/js/i18n.js',
  '/js/dialogs.js',
  '/js/tutorial.js',
  '/js/index.js',
  '/js/game.js',
  '/js/account-modal.js',
  '/js/image-editor-modal.js',
  '/js/image-editor-ui.js',
  '/js/transfer.js',
  '/js/console.js',
  '/js/firebase-client.js',
  '/js/backend-api.js',
  '/js/slot-manager.js',
  '/js/share-manager.js',
  '/js/explore-modal.js',
  '/js/payment-confirmation.js',
  '/js/pending-generation.js',
  '/js/bulk-add.js',
  '/js/chart-renderer.js',
  '/js/video-processor.js',
  '/js/engine/scheduler.js',
  '/js/engine/notebook-scheduler.js',
  '/js/engine/effects.js',
  '/js/engine/pro-unlock-celebration.js',
  '/js/engine/input-controller.js',
  '/js/engine/tutor.js',
  '/js/engine/pomodoro.js',
  '/js/engine/notifications.js',
  '/js/engine/pwa-install.js',
  '/js/engine/apkg-importer.js',
  '/js/generate.js',
  '/js/guide.js',
  '/js/stats.js',
  '/js/stats-tracker.js',
  '/js/stats-ai.js',
  '/js/gtag-init.js',
  '/js/pwa-capture.js',
  '/js/typescale-init.js',
  '/js/m3-shapes.js',
  '/js/m3-loading-indicator.js',
  '/js/tutorial-bootstrap.js',
  '/js/generate-boot.js',
  '/js/ripple.js',
  '/js/utils.js',
  '/js/config.js',
  '/js/pdf-worker.js',
  '/manifest.json',
  '/favicon.png',
  '/favicon.ico',
  '/assets/img/favicon.png',
  '/assets/img/favicon.svg',
  '/assets/img/favicon-32x32.png',
  '/assets/img/favicon-16x16.png',
  '/assets/img/apple-touch-icon.png',
  '/assets/img/icon-192.png',
  '/assets/img/icon-512.png',
  '/assets/img/icon-192-maskable.png',
  '/assets/img/icon-512-maskable.png',
  '/assets/img/logo.svg',
  '/assets/img/logo.png',
  '/assets/img/notification-icon.png',
  '/assets/img/badge.svg',
  '/assets/img/badge.png',
  '/assets/img/menu.svg',
  '/assets/img/stats.svg',
  '/assets/img/bulk_add.svg',
  '/assets/img/fire.svg',
  '/assets/img/config_ai.svg',
  '/assets/img/enabled_ai.svg',
  '/assets/img/highlight.svg',
  '/assets/img/tutor.svg',
  '/assets/img/open_chat.svg',
  '/assets/img/exit.svg',
  '/assets/img/open.svg',
  '/assets/img/open_double.svg',
  '/assets/img/fill.svg',
  '/assets/img/flowchart.svg',
  '/assets/img/next_step.svg',
  '/assets/img/parallel.svg',
  '/assets/img/anki.svg',
  '/assets/img/multiple choice.svg',
  '/assets/img/comment.svg',
  '/assets/img/img_deck.svg',
  '/assets/img/voice_explain.svg',
  '/assets/img/mic.svg',
  '/assets/img/flip.svg',
  '/assets/img/settings.svg',
  '/assets/img/notifications.svg',
  '/assets/img/paywall.svg',
  '/assets/img/PRO.svg',
  '/assets/img/open_folder.svg',
  '/assets/img/criar_novo.svg',
  '/assets/img/install_webapp/apple_share.png',
  '/assets/img/install_webapp/apple_add.png',
  '/assets/img/install_webapp/apple_add.svg',
  '/assets/img/apple_share.png',
  '/assets/img/apple_add.png',
  '/assets/img/apple_add.svg',
  '/assets/img/Google__G__logo.svg',
  '/assets/img/google_g_logo.svg',
  '/assets/img/gorit-logo.svg',
  '/assets/img/warning.svg',
  '/assets/img/error.svg'
];

const ASSETS_TO_CACHE = RAW_ASSETS.map(p => p === '/' ? (BASE_PATH || '/') : `${BASE_PATH}${p}`);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.allSettled(
        ASSETS_TO_CACHE.map(async (url) => {
          try {
            await cache.add(url);
          } catch (e) {
            console.warn(`[SW] Aviso ao cachear ${url}:`, e);
          }
        })
      );
      await self.skipWaiting();
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.map((key) => {
        if (key !== CACHE_NAME) return caches.delete(key);
      })
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawTarget = event.notification?.data?.url;
  const normalizedTarget = (typeof rawTarget === 'string' && rawTarget.startsWith('/') && !rawTarget.startsWith('//'))
    ? `${BASE_PATH}${rawTarget}`
    : `${BASE_PATH}/pages/game.html`;
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url && 'focus' in client) {
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(normalizedTarget);
      }
    })
  );
});

self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch (e) {
      data = { body: event.data.text() };
    }
  }
  const title = data.title || 'Flashcards';
  const options = {
    body: data.body || 'Hora de revisar seus cards e acelerar seu aprendizado.',
    icon: `${BASE_PATH}/assets/img/logo.png`,
    badge: `${BASE_PATH}/assets/img/badge.png`,
    tag: data.tag || 'flashcards-push',
    renotify: true,
    data: data.data || { url: '/pages/game.html' }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

const ALLOWED_CDN_HOSTS = new Set([
  'cdnjs.cloudflare.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'cdn.jsdelivr.net'
]);

const IMMUTABLE_LOCAL_REGEX = /\.(?:woff2?|mp3|png|svg|ico|webp|jpg|jpeg)$|\/assets\/vendor\//i;

function isCacheableResponse(response) {
  return Boolean(response && response.ok && response.status === 200 && response.type !== 'opaque');
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // 1. Same-origin requests
  if (url.origin === self.location.origin) {
    // 1a. Cache-First for immutable local assets (fonts, icons, vendor bundles)
    if (IMMUTABLE_LOCAL_REGEX.test(url.pathname)) {
      event.respondWith(
        caches.match(event.request, { ignoreSearch: true }).then((cached) => {
          if (cached) return cached;
          return fetch(event.request).then((response) => {
            if (isCacheableResponse(response)) {
              const copy = response.clone();
              event.waitUntil(
                caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)).catch(() => {})
              );
            }
            return response;
          }).catch(() => new Response('Offline', { status: 503, statusText: 'Offline' }));
        })
      );
      return;
    }

    // 1b. Network-First with Offline Cache Fallback for HTML, JS, CSS, Manifest
    event.respondWith(
      fetch(event.request, { cache: 'no-cache' })
        .then((response) => {
          if (isCacheableResponse(response)) {
            const copy = response.clone();
            event.waitUntil(
              caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)).catch(() => {})
            );
          }
          return response;
        })
        .catch(async () => {
          const exactMatch = await caches.match(event.request);
          if (exactMatch) return exactMatch;
          const baseMatch = await caches.match(event.request, { ignoreSearch: true });
          if (baseMatch) return baseMatch;
          if (event.request.mode === 'navigate') {
            return caches.match(`${BASE_PATH}/index.html`, { ignoreSearch: true });
          }
          return new Response('Offline', { status: 503, statusText: 'Offline' });
        })
    );
    return;
  }

  // 2. Strategy: Cache-First for whitelisted CDNs
  if (ALLOWED_CDN_HOSTS.has(url.hostname)) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((response) => {
          if (isCacheableResponse(response)) {
            const copy = response.clone();
            event.waitUntil(
              caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)).catch(() => {})
            );
          }
          return response;
        }).catch(() => new Response('Offline', { status: 503, statusText: 'Offline' }));
      })
    );
  }
});