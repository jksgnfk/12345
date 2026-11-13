/* 宸阳书院报销系统 · 网页版 Service Worker
 * 策略：同源 GET 走 network-first（部署后自动更新），离线回退缓存。
 * /api/ 共享数据接口完全不拦截（必须实时、绝不缓存）；file:// 协议下不会注册本脚本。
 * 「日程 · 待办」数据存于本机 localStorage['daily-planner-v1']，本脚本不读取、不转发其任何内容。
 */
var CACHE = 'cy-web-v16';
var CORE = [
  './', './index.html', './app.js', './zip.js', './pkgcheck.js', './visual.js', './world.js', './calendar.js', './guide.js',
  './todo.html', './使用说明书.html', './manifest.webmanifest', './icon.svg', './多端使用方案.html'
];
var ART = [
  './art/ak-01.jpg', './art/ak-02.jpg', './art/ak-03.jpg', './art/ak-04.webp',
  './art/ak-05.jpg', './art/ak-06.webp', './art/ak-07.webp', './art/ak-08.jpg',
  './art/ak-09.jpg', './art/ak-10.jpg', './art/ak-11.jpg', './art/ak-12.jpg',
  './art/ak-13.jpg', './art/ak-14.jpg', './art/ak-15.jpg', './art/ak-16.jpg',
  './art/ak-17.jpg', './art/ak-18.jpg', './art/ak-19.jpg', './art/ak-20.jpg',
  './art/ak-21.jpg', './art/ak-22.jpg'
];

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (c) {
      /* 逐个缓存：任一资源缺失不影响其它资源，避免 addAll 原子失败导致整站无缓存 */
      return Promise.all(CORE.concat(ART).map(function (u) {
        return c.add(u).catch(function () { });
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (ks) {
      return Promise.all(ks.filter(function (k) { return k !== CACHE; })
        .map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') return;
  var u;
  try { u = new URL(e.request.url); } catch (err) { return; }
  if (u.origin !== self.location.origin) return;
  if (u.pathname.indexOf('/api/') === 0) return;   // 共享数据接口实时走网络，绝不缓存
  e.respondWith(
    fetch(e.request).then(function (res) {
      var copy = res.clone();
      caches.open(CACHE).then(function (c) { return c.put(e.request, copy); }).catch(function () { });
      return res;
    }).catch(function () {
      return caches.match(e.request).then(function (r) { return r || caches.match('./index.html'); });
    })
  );
});
