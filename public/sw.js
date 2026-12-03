// ResultPro service worker. Its job is small and safe:
//  - makes the website installable like an app
//  - shows a friendly page if there is no internet
// It NEVER stores results, scores or anything from /api — that data is always fetched live,
// and a new version of the website is never hidden behind an old saved copy.
const VERSION = 'resultpro-shell-v1';
const OFFLINE_URL = '/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION)
      .then((cache) => cache.addAll([OFFLINE_URL, '/icons/icon-192.png']))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  if (req.method !== 'GET' || url.origin !== self.location.origin) return; // leave other sites alone
  if (url.pathname.startsWith('/api/')) return;                            // live data is never saved

  // Opening a page: always ask the server. Only if there is no internet, show the offline page.
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).catch(() => caches.match(OFFLINE_URL)));
    return;
  }

  // Scripts and icons: ask the server first, so a new version always wins; fall back to a saved copy offline.
  event.respondWith(
    fetch(req).then((res) => {
      if (res.ok && /\.(js|css|png)$/.test(url.pathname)) {
        const copy = res.clone();
        caches.open(VERSION).then((cache) => cache.put(req, copy));
      }
      return res;
    }).catch(() => caches.match(req))
  );
});
