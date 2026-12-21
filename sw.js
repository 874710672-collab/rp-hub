// 本地自用版：预缓存静态资源，离线可打开；AI 请求不缓存。
const CACHE = 'rphub-local-202612220558';
const CORE = [
  './', './index.html', './manifest.webmanifest',
  './character/index.html', './novel/index.html',
  './assets/vendor/tailwind.js', './assets/vendor/vue.global.prod.js',
  './assets/vendor/marked.js', './assets/vendor/dompurify.js',
  './assets/vendor/sortable.js', './assets/vendor/localforage.js',
  './assets/vendor/jquery.js', './assets/vendor/daisyui.css',
  './assets/css/fonts.css', './assets/css/theme.css', './assets/css/styles.css',
  './assets/js/theme.js', './assets/js/tailwind-theme.js',
  './assets/js/built-in-content.js', './assets/js/core-utils.js',
  './assets/js/api-utils.js', './assets/js/data-services.js',
  './assets/js/runtime-services.js', './assets/js/cloud-backup.js',
  './assets/js/update-check.js', './assets/js/ui-components.js', './assets/js/app.js',
  './assets/icons/icon-192.png', './assets/icons/icon-512.png',
  './assets/icons/apple-touch-icon.png',
  './assets/square-placeholder.html'
];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('message', event => {
  const data = event.data || {};
  if (data.type === 'RPHUB_CLEAR_CACHE') {
    event.waitUntil(caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k)))));
  }
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // AI API、外部链接直接走网络
  event.respondWith(
    caches.match(req).then(hit => hit || fetch(req).then(resp => {
      if (resp && resp.ok) { const copy = resp.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return resp;
    }).catch(() => caches.match('./index.html')))
  );
});
