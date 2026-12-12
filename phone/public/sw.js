'use strict';
// Offline shell plus push notifications. Pushes arrive empty; the text is
// fetched from the computer so nothing readable passes through the push service.
const CACHE = 'clideck-phone-v1';
const SHELL = ['/', '/app.js', '/app.css', '/manifest.webmanifest', '/icon.svg', '/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});

// Network first for the shell, so an updated plugin shows at once; the cache
// is only used when the computer cannot be reached. API calls are never cached.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !SHELL.includes(url.pathname)) return;
  event.respondWith(fetch(event.request)
    .then((response) => {
      if (response.ok) { const copy = response.clone(); caches.open(CACHE).then((cache) => cache.put(event.request, copy)); }
      return response;
    })
    .catch(() => caches.match(event.request).then((hit) => hit || caches.match('/'))));
});

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let items = [], repeat = false;
    try {
      const response = await fetch('/api/push/pending', { credentials: 'same-origin', cache: 'no-store' });
      if (response.ok) ({ items, repeat } = await response.json());
    } catch {}
    if (!items.length) {
      await self.registration.showNotification('CliDeck', { body: 'Something needs a look. Open CliDeck to check.', tag: 'clideck', icon: '/icon-192.png', data: { url: '/' } });
      return;
    }
    await Promise.all(items.map((item) => self.registration.showNotification(item.title, {
      body: item.body, tag: item.tag, renotify: !repeat, silent: repeat,
      icon: '/icon-192.png', badge: '/icon-192.png', timestamp: item.at, data: { url: item.url },
    })));
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin === self.location.origin) {
        await client.focus();
        return client.navigate(target).catch(() => {});
      }
    }
    return self.clients.openWindow(target);
  })());
});
