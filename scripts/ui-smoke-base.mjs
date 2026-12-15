// 화면 스모크 — 기준 경로 + 앞단 로그인(계정별 인스턴스 · 마스터 #2900 · bs.jslee7518.com/<계정>).
// 서버가 낸 index.html(/alice/)을 그대로 띄우고, 앞단 nginx 처럼 신원 머리를 붙여 보낸다 — 패스프레이즈 없이 들어가는지,
// 화면이 내는 모든 요청(fetch·WS·모듈 스크립트)이 /alice/ 아래인지, 브라우저 저장소 키가 모두 '/alice|' 로 시작하는지 본다.
import { JSDOM } from 'jsdom';
import WS from 'ws';
import { setup } from '../dist/test/helpers.js';

// 로그아웃 뒤 남은 폴링이 401 을 받는 것은 브라우저에선 콘솔 오류일 뿐 — node 를 죽이지 않게 그것만 삼킨다
process.on('unhandledRejection', (e) => {
  if (e?.status === 401) return;
  throw e;
});
const ctx = await setup({ basePath: '/alice', proxyAuth: { header: 'x-bs-user', user: 'ak-uid-alice' }, modules: ['face', 'delegations', 'requests', 'merge'], faceDrafter: 'alpha', faceReviewer: 'beta' });
const base = ctx.base; // http://127.0.0.1:N/alice
const errors = [];
const outside = [];
const seen = [];
const html = (await (await fetch(base + '/')).text()).replace(/<script[^>]*><\/script>/g, '');
const dom = new JSDOM(html, { url: base + '/', runScripts: 'outside-only', pretendToBeVisual: true });
const w = dom.window;
let cookie = '';
const note = (u) => {
  const p = new URL(u, base + '/').pathname;
  seen.push(p);
  if (!p.startsWith('/alice/')) outside.push(p);
};
w.fetch = async (u, o = {}) => {
  note(u);
  // 앞단 nginx 가 붙이는 신원 머리(Authentik uid)
  const headers = { ...(o.headers || {}), Origin: ctx.origin, 'x-bs-user': 'ak-uid-alice' };
  if (cookie) headers.Cookie = cookie;
  const r = await fetch(new URL(u, base + '/'), { ...o, headers });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  return r;
};
w.WebSocket = class extends WS {
  constructor(u) {
    note(u);
    super(u, { headers: { Cookie: cookie, Origin: ctx.origin } });
  }
};
w.alert = (m) => errors.push('alert: ' + m);
w.Element.prototype.scrollIntoView = () => {};
w.addEventListener('error', (e) => errors.push('error: ' + e.message));
w.BS_LOAD_SCRIPT = async (src) => w.eval(await (await w.fetch(src)).text());
const src = async (f) => (await fetch(`${base}/${f}`)).text();
w.eval(
  (await src('i18n-dict.js')) +
    '\n' + (await Promise.all(['i18n.js', 'runs.js', 'admin.js', 'claims.js', 'questions.js', 'app.js'].map(src))).join('\n') +
    '\nwindow.__S = S;',
);
const $ = (id) => w.document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what) => {
  const e = Date.now() + 8000;
  while (!f()) {
    if (Date.now() > e) throw new Error('timeout: ' + what);
    await sleep(40);
  }
};
const ok = (c, what) => {
  if (!c) throw new Error('실패: ' + what);
  console.log('  ✓ ' + what);
};

try {
  await until(() => !$('app-view').hidden, '앞단 로그인으로 작업 화면');
  ok($('login-view').hidden, '패스프레이즈 없이 들어감(앞단 신원 머리 → /alice/api/auth/proxy)');
  ok(seen.includes('/alice/api/auth/proxy'), '앞단 로그인 길을 접두 안으로 부름');
  await until(() => w.__S.ws && w.__S.ws.readyState === 1, 'WS 연결');
  ok(seen.includes('/alice/ws'), 'WS 는 /alice/ws');
  await until(() => seen.some((p) => p.startsWith('/alice/modules/face/')), '모듈 화면 조각');
  ok(true, '모듈 스크립트도 /alice/modules/ 아래');
  // 글 하나 보내기 — 받는 쪽을 «메모»(아무에게도 안 보냄)로 밝힌다(마스터 #271)
  await until(() => !$('thread').hidden && $('recipients').querySelector('input[data-memo]'), '메인 채팅방 · 수신 칩');
  const memo = $('recipients').querySelector('input[data-memo]');
  memo.checked = true;
  memo.dispatchEvent(new w.Event('change'));
  $('body').value = '기준 경로 시험';
  $('body').dispatchEvent(new w.Event('input', { bubbles: true }));
  $('composer').dispatchEvent(new w.Event('submit', { cancelable: true }));
  await until(() => [...w.document.querySelectorAll('.msg')].some((m) => m.textContent.includes('기준 경로 시험')), '보낸 글이 보임');
  ok(true, '글 보내기 · 받기');
  // 저장소 키
  const keys = [];
  for (let i = 0; i < w.localStorage.length; i++) keys.push(w.localStorage.key(i));
  ok(keys.length > 0 && keys.every((k) => k.startsWith('/alice|')), `localStorage 키 ${keys.length}개 모두 '/alice|' 로 시작(${keys.slice(0, 4).join(', ')}…)`);
  ok(outside.length === 0, `접두 밖으로 나간 요청 없음(${seen.length}건 중)${outside.length ? ' — ' + outside.join(', ') : ''}`);
  // 로그아웃 → 로그인 화면에 머문다(같은 쪽에서 다시 자동으로 들어가지 않음)
  $('logout-btn').click();
  await until(() => !$('login-view').hidden, '로그아웃 → 로그인 화면');
  await sleep(300);
  ok(!$('login-view').hidden, '로그아웃 뒤 자동 재로그인 없음');
  ok(errors.length === 0, 'errors: ' + JSON.stringify(errors));
  console.log('기준 경로 화면 스모크 통과');
} finally {
  w.close();
  await ctx.close();
}
