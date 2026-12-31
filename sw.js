/* 仅缓存本站静态文件；跨域数据请求一律不拦截、不缓存。
 * 策略：网络优先（保证更新后立即生效），离线时回退缓存。更新应用时请递增 CACHE_NAME。 */
const CACHE_NAME = 'amlr25c-static-v12';
const FILES = ['./', './index.html', './app.js', './strategy.js', './manifest.webmanifest', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE_NAME).then(c => c.addAll(FILES)));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.endsWith('/proxy') || url.pathname.endsWith('/proxy-health')) return; // 数据代理不缓存，不得冒充新数据
  e.respondWith(
    fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE_NAME).then(c => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req).then(hit => hit || caches.match('./index.html')))
  );
});
