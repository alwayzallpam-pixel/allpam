// 최신 화면을 먼저 받고, 느리거나 끊기면 저장해 둔 화면을 보여 줌
var CACHE = 'olpam-v1';
var FILES = ['./', 'manifest.json', 'icon-192.png'];

self.addEventListener('install', function(e) {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(function(c){ return c.addAll(FILES); }));
});
self.addEventListener('activate', function(e) {
  e.waitUntil(caches.keys().then(function(keys) {
    return Promise.all(keys.filter(function(k){ return k !== CACHE; }).map(function(k){ return caches.delete(k); }));
  }).then(function(){ return self.clients.claim(); }));
});
self.addEventListener('fetch', function(e) {
  var url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // 서버(Apps Script) 요청은 건드리지 않음
  var key = e.request.mode === 'navigate' ? './' : e.request;
  var net = fetch(e.request.mode === 'navigate' ? new Request(url.pathname, { cache: 'no-cache' }) : e.request)
    .then(function(res) {
      if (res.ok) { var copy = res.clone(); caches.open(CACHE).then(function(c){ c.put(key, copy); }); }
      return res;
    });
  e.respondWith(caches.match(key).then(function(saved) {
    if (!saved) return net;
    var slow = new Promise(function(done){ setTimeout(function(){ done(saved); }, 1500); });
    return Promise.race([net.catch(function(){ return saved; }), slow]);
  }));
});
