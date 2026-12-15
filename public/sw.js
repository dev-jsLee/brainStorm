// 앱 셸만 캐시한다. /api 와 /ws 는 절대 가로채지 않는다(원본은 서버).
// 모듈 화면 조각(/modules/… · v0.54.0 마스터 #2098)은 셸에 미리 넣지 않는다 — 설치 집합이 다시 띄우지 않고 바뀌므로
// 네트워크 우선으로 받고 성공한 것만 담아 두며(끊겼을 때만 캐시), 404(제거됨)를 받으면 담아 둔 것도 지운다.
// 기준 경로(계정별 인스턴스 · 마스터 #2900): 제 scope 에서 접두를 읽는다 — `/` 면 '' · `/alice/` 면 '/alice'.
// 같은 출처의 다른 인스턴스와 캐시가 안 섞이게 캐시 이름에 접두를 붙이고, 지울 때도 제 이름 꼴만 지운다(남의 캐시를 안 건드린다)
const BASE = new URL(self.registration.scope).pathname.replace(/\/$/, '');
const VER = 'brainstorm-shell-v80';
const CACHE = BASE ? `${VER}@${BASE}` : VER;
const mine = (k) => (BASE ? k.startsWith('brainstorm-shell-') && k.endsWith(`@${BASE}`) : /^brainstorm-shell-v\d+$/.test(k));
const SHELL = ['/', '/i18n-dict.js', '/i18n.js', '/app.js', '/runs.js', '/admin.js', '/claims.js', '/questions.js', '/style.css', '/fonts.css', '/manifest.webmanifest', '/icon.svg'].map((p) => BASE + p);

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && mine(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const mod = url.pathname.startsWith(`${BASE}/modules/`);
  if (!mod && !SHELL.includes(url.pathname)) return;
  // 네트워크 우선, 끊기면 캐시
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        } else if (mod && res.status === 404) caches.open(CACHE).then((c) => c.delete(e.request));
        return res;
      })
      .catch(() => caches.match(e.request)),
  );
});
