/* WebClip Service Worker
   - アプリ本体（同一オリジンの HTML）はネットワーク優先。オンラインなら常に最新版を表示し、オフライン時だけキャッシュを使う。
   - アイコン・マニフェストはキャッシュ優先。
   - 他サイトには関与しない（WebClip は外部と通信しない。区分 A）。
   - ページを取りに行くときは URL のクエリ（共有メニューで受け取った文字など）を外す（v1.5）。
   - 先頭の SecurityGuard（tools/build-security.js が書き込む）が、自分のオリジン以外への fetch を止める。 */
/*GUARD-START*/
function installGuard(scope, cfg) {
  if (scope.__wcGuard) return scope.__wcGuard;
  var log = [], MAX = 200;
  var record = function (api, url, why) {
    var e = { api: api, url: String(url).slice(0, 300), why: why || '', time: Date.now() };
    if (log.length < MAX) log.push(e);
    try { scope.console && scope.console.warn('[SecurityGuard] blocked ' + api + ': ' + e.url + (why ? ' (' + why + ')' : '')); } catch (x) {}
  };
  var here = function () { try { return scope.location.href; } catch (x) { return 'about:blank'; } };
  var origin = function () { try { return scope.location.origin; } catch (x) { return 'null'; } };
  var parse = function (raw) { try { return new URL(String(raw), here()); } catch (x) { return null; } };
  var allowed = function (raw) {
    var u = parse(raw);
    if (!u) return false;
    if (u.protocol === 'data:' || u.protocol === 'blob:') return true;
    return !!cfg.sameOrigin && /^https?:$/.test(u.protocol) && u.origin === origin() && origin() !== 'null';
  };
  // 利用者が明示的に開くリンク：自分のページ内・http(s)・mailto
  var navAllowed = function (raw, byUser) {
    var u = parse(raw);
    if (!u) return false;
    if (u.protocol === 'data:' || u.protocol === 'blob:') return true;
    if (/^https?:$/.test(u.protocol) && u.origin === origin() && origin() !== 'null') return true;
    return !!byUser && /^(https?|mailto):$/.test(u.protocol);
  };
  var urlOf = function (input) { return input && typeof input === 'object' && 'url' in input ? input.url : input; };
  var lock = function (obj, name, value) { try { Object.defineProperty(obj, name, { value: value, writable: false, configurable: false, enumerable: false }); } catch (x) {} };
  var secErr = function (api, url) {
    var msg = 'SecurityGuard: ' + api + ' to ' + String(url).slice(0, 120) + ' is not allowed (offline app)';
    try { return new DOMException(msg, 'SecurityError'); } catch (x) { return new Error(msg); }
  };
  var wrapCtor = function (name, api, never) {
    var Orig = scope[name];
    if (typeof Orig !== 'function') return;
    var Wrapped = function () {
      var args = Array.prototype.slice.call(arguments);
      if (!new.target) return Orig.apply(this, args);
      var url = args[0] === undefined ? '' : args[0];
      if (never || !allowed(url)) { record(api, url); throw secErr(api, url); }
      return Reflect.construct(Orig, args, new.target === Wrapped ? Orig : new.target);
    };
    Wrapped.prototype = Orig.prototype;
    try { Object.setPrototypeOf(Wrapped, Orig); } catch (x) {}
    lock(scope, name, Wrapped);
  };
  if (typeof scope.fetch === 'function') {
    var ofetch = scope.fetch;
    lock(scope, 'fetch', function fetch(input, init) {
      var url = urlOf(input);
      if (!allowed(url)) { record('fetch', url); return Promise.reject(new TypeError('SecurityGuard: fetch blocked (offline app)')); }
      return ofetch.call(this === undefined || this === null ? scope : this, input, init);
    });
  }
  if (scope.XMLHttpRequest && scope.XMLHttpRequest.prototype) {
    var P = scope.XMLHttpRequest.prototype, xopen = P.open;
    lock(P, 'open', function (method, url) {
      if (!allowed(url)) { record('XMLHttpRequest', url); throw secErr('XMLHttpRequest', url); }
      return xopen.apply(this, arguments);
    });
  }
  wrapCtor('WebSocket', 'WebSocket', true);
  wrapCtor('EventSource', 'EventSource', true);
  wrapCtor('WebTransport', 'WebTransport', true);
  wrapCtor('RTCPeerConnection', 'RTCPeerConnection', true);
  wrapCtor('webkitRTCPeerConnection', 'RTCPeerConnection', true);
  wrapCtor('Worker', 'Worker');
  wrapCtor('SharedWorker', 'SharedWorker');
  if (scope.navigator && typeof scope.navigator.sendBeacon === 'function') {
    var NP = Object.getPrototypeOf(scope.navigator), beacon = NP.sendBeacon;
    lock(NP, 'sendBeacon', function (url, data) {
      if (!allowed(url)) { record('sendBeacon', url); return false; }
      return beacon.call(this, url, data);
    });
  }
  if (typeof scope.importScripts === 'function') {
    var imp = scope.importScripts;
    lock(scope, 'importScripts', function () {
      for (var i = 0; i < arguments.length; i++) if (!allowed(arguments[i])) { record('importScripts', arguments[i]); throw secErr('importScripts', arguments[i]); }
      return imp.apply(scope, arguments);
    });
  }
  if (typeof scope.open === 'function' && scope.document) {
    var wopen = scope.open;
    lock(scope, 'open', function (url) {
      var ua = scope.navigator && scope.navigator.userActivation;
      var byUser = ua ? ua.isActive : true;   // userActivation が無い古いブラウザでは判定できない
      if (url !== undefined && url !== '' && String(url) !== 'about:blank' && !navAllowed(url, byUser)) { record('window.open', url, byUser ? '' : 'no user activation'); return null; }
      return wopen.apply(scope, arguments);
    });
  }
  if (scope.document && scope.document.addEventListener) {
    var onLink = function (ev) {
      var t = ev.target, a = t && t.closest ? t.closest('a[href], area[href]') : null;
      if (!a) return;
      var href = a.getAttribute('href') || '';
      if (href.charAt(0) === '#' || navAllowed(a.href, ev.isTrusted)) return;
      ev.preventDefault();   // 遷移だけを止める（javascript: のブックマークレット見本はアプリ側の案内を出す）
      record('link', a.href, ev.isTrusted ? 'scheme' : 'not a user click');
    };
    scope.document.addEventListener('click', onLink, true);
    scope.document.addEventListener('auxclick', onLink, true);
    scope.document.addEventListener('securitypolicyviolation', function (ev) { record('csp:' + ev.effectiveDirective, ev.blockedURI || 'inline', 'Content-Security-Policy'); });
  } else if (scope.addEventListener) {
    scope.addEventListener('securitypolicyviolation', function (ev) { record('csp:' + ev.effectiveDirective, ev.blockedURI || 'inline', 'Content-Security-Policy'); });
  }
  var api = Object.freeze({
    blocked: function () { return log.map(function (e) { return Object.assign({}, e); }); },
    count: function () { return log.length; },
  });
  lock(scope, '__wcGuard', api);
  return api;
}
installGuard(self, {"sameOrigin":true});
/*GUARD-END*/
const CACHE = 'webclip-1.5.0';
const ASSETS = ['./', './index.html', './WebClip.html', './manifest.webmanifest',
  './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png', './icons/apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('webclip-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const isPage = req.mode === 'navigate' || /\.html$|\/$/.test(url.pathname);
  if (isPage) {
    // 共有メニュー（share_target は GET）で受け取った title・text・url は、このページの URL の ?… に入る。
    // それを公開サーバーへ送らないよう、ネットワークからはクエリを外したページを取り、ページ側は自分の URL から読む。
    e.respondWith(fetch(url.origin + url.pathname, { credentials: 'same-origin' }).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(url.pathname, copy)); }
      return res;
    }).catch(() => caches.match(url.pathname).then(r => r || caches.match('./WebClip.html'))));
    return;
  }
  e.respondWith(caches.match(req, { ignoreSearch: true }).then(r => r || fetch(req)));
});
