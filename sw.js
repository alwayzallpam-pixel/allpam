// 최신 화면을 먼저 받고, 느리거나 끊기면 저장해 둔 화면을 보여 줌
var CACHE = 'olpam-v3';
var FILES = ['./', 'manifest.json', 'icon-192.png', 'badge-96.png'];
// index.html의 CONFIG.API_URL과 같은 주소
var API_URL = 'https://script.google.com/macros/s/AKfycbxwgKhuUdXeHA8RaHrPsdMe4O5V4riA5g31CIywPtzg_Wp8cajihVsGCEnDqs9UGdh_/exec';

self.addEventListener('install', function(e) {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(function(c) { // 파일 하나를 못 받아도 나머지는 저장
    return Promise.all(FILES.map(function(f){ return c.add(f).catch(function(){}); }));
  }));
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
    var slow = new Promise(function(done){ setTimeout(function(){ done(saved); }, 400); });
    return Promise.race([net.catch(function(){ return saved; }), slow]);
  }));
});

/* ---- 핸드폰 알림: 앱을 닫아 두어도 이 파일이 받아서 잠금화면에 띄움 ---- */
function showPush(msg) {
  msg = msg || { t: '팀올팜', b: '새 소식이 있어요' };
  return self.registration.showNotification(msg.t, {
    body: msg.b, icon: 'icon-192.png', badge: 'badge-96.png', lang: 'ko',
    tag: msg.g || undefined, renotify: !!msg.g, // 같은 종류는 쌓이지 않고 새것으로 바뀜
    data: { go: msg.go || '' }
  });
}
/** 내용 없이 신호만 온 경우 글을 서버에서 가져옴 */
function pullPush() {
  return self.registration.pushManager.getSubscription().then(function(s) {
    return fetch(API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'pushPull', url: s.endpoint }) });
  }).then(function(r){ return r.json(); }).then(function(res){ return res.msg; }).catch(function(){ return null; });
}
self.addEventListener('push', function(e) {
  var msg = null;
  try { msg = e.data ? e.data.json() : null; } catch (err) {}
  e.waitUntil(msg ? showPush(msg) : pullPush().then(showPush)); // 아이폰은 받을 때마다 꼭 띄워야 함
});
self.addEventListener('notificationclick', function(e) {
  var go = (e.notification.data && e.notification.data.go) || '';
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(list) {
    var open = list.filter(function(c){ return c.url.indexOf(self.registration.scope) === 0; })[0];
    if (!open) return self.clients.openWindow('./' + (go ? '?go=' + go : ''));
    open.postMessage({ go: go });
    return open.focus();
  }));
});
