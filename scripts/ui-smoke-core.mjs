// 화면 스모크 — core 만(선택 모듈 전부 꺼짐 · docs/MODULES.md). 꺼진 모듈의 단추·탭이 없고, 그 경로를 부르다 터지지 않는지 본다.
// 전부 켠 쪽은 ui-smoke.mjs 가 본다.
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import WS from 'ws';
import { setup, MASTER_PASS, newThread, post } from '../dist/test/helpers.js';

const ctx = await setup({ faceDrafter: 'alpha', faceReviewer: 'beta' }); // 모듈은 꺼짐 — 아래 face 설치 시험이 대면을 켤 때 쓸 두 쪽
const base = ctx.base;
const errors = [];
const seen404 = [];
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').replace(/<script[^>]*><\/script>/, '');
const dom = new JSDOM(html, { url: base + '/', runScripts: 'outside-only', pretendToBeVisual: true });
const w = dom.window;
let cookie = '';
w.fetch = async (u, o = {}) => {
  const headers = { ...(o.headers || {}), Origin: base };
  if (cookie) headers.Cookie = cookie;
  const r = await fetch(new URL(u, base), { ...o, headers });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  if (r.status === 404) seen404.push(String(u));
  return r;
};
w.WebSocket = class extends WS {
  constructor(u) {
    super(u, { headers: { Cookie: cookie, Origin: base } });
  }
};
w.alert = (m) => errors.push('alert: ' + m);
w.HTMLFormElement.prototype.requestSubmit = function () {
  this.dispatchEvent(new w.Event('submit', { cancelable: true }));
};
w.Element.prototype.scrollIntoView = () => {};
w.addEventListener('error', (e) => errors.push('error: ' + e.message));
w.localStorage.setItem('bs.lang', 'ko');
w.localStorage.setItem('bs.aux-tab', 'claims'); // 전에 선점 탭을 보던 사람 — 꺼지면 실행 탭으로 돌아가야 한다
w.localStorage.setItem('bs.side-tab', 'room'); // 옛 «메인» 탭을 기억하던 사람(#3190 에 없앰) — 스레드 탭으로 읽어야 한다
w.localStorage.setItem('bs.menu-open', 'admin,bogus'); // 메뉴 묶음 «관리»만 열어 두었던 사람(#3190) — 모르는 이름은 무시
const src = (f) => fs.readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');
// 모듈 화면 스크립트(/modules/<id>/*.js · v0.54.0)는 브라우저에선 <script src> — jsdom(outside-only)은 여기서 받아 따로 읽는다
w.BS_LOAD_SCRIPT = async (src) => w.eval(await (await w.fetch(src)).text());
w.eval(
  (await (await fetch(new URL('/i18n-dict.js', base))).text()) +
    '\n' + ['i18n.js', 'runs.js', 'admin.js', 'claims.js', 'questions.js', 'app.js'].map(src).join('\n') +
    '\nwindow.__S = S; window.__openThread = openThread; window.__fetchNew = fetchNew;',
);
const $ = (id) => w.document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what) => {
  const e = Date.now() + 6000;
  while (!f()) {
    if (Date.now() > e) throw new Error('timeout: ' + what);
    await sleep(40);
  }
};
const ok = (c, what) => {
  if (!c) throw new Error('실패: ' + what);
  console.log('  ✓ ' + what);
};
await until(() => !$('login-view').hidden, '로그인 화면');
$('login-pass').value = MASTER_PASS;
$('login-form').dispatchEvent(new w.Event('submit', { cancelable: true }));
await until(() => !$('app-view').hidden, '앱 화면');

ok(w.__S.modules.size === 0, '/api/me.modules 가 비어 있다');
ok(w.document.querySelector('.menu-item[data-menu="claims"]').hidden, '메뉴에 «선점» 없음');
ok($('tabbtn-claims').hidden, '보조 패널에 선점 탭 없음');
ok(w.__S.tab === 'runs', '저장된 선점 탭은 실행 탭으로 돌아감');
ok($('sidebar').dataset.sideTab === 'threads' && $('side-tab-threads').getAttribute('aria-selected') === 'true' && !$('side-tab-room'), '저장된 옛 «메인» 탭(room)은 스레드 탭으로 읽음(#3190)');
{
  const open = [...w.document.querySelectorAll('#menu .menu-sec')].filter((x) => x.classList.contains('open')).map((x) => x.dataset.group);
  ok(open.join() === 'admin' && w.document.querySelector('#mg-admin').getAttribute('aria-expanded') === 'true', `저장된 열린 묶음(bs.menu-open=admin)을 시작 때 되살림 (${open})`);
}

const th = await newThread(ctx, 'core 스레드', null, ['alpha']);
await post(ctx, th, 'core 글');
const seq = (await ctx.master('GET', `/api/threads/${th}/messages`)).json.messages.at(-1).seq;
const kid = (await ctx.master('POST', `/api/threads/${th}/fork`, { from_seq: seq, title: 'core 하위' })).json.thread.id;
await w.__openThread(kid);
await until(() => w.__S.detail?.thread?.id === kid, '하위 스레드 열림');
await sleep(100);
ok(!$('t-face') && !$('face') && !w.document.querySelector('link[data-module]'), '«대면 모드» 단추·세 열·css 없음(조각을 안 붙임)');
ok($('t-merge').hidden, '«상위로 합치기» 단추 없음');
ok(w.__S.detail.request_holds === undefined, '보류 목록 칸 없음');
ok(seen404.length === 0, `꺼진 모듈 경로를 안 부른다${seen404.length ? ': ' + seen404.join(', ') : ''}`);
// 단계 카드(마스터 #2035) — ```steps 2/3 → 카드 · «완료» → 그 글에 «✓ …» 답장 · 다시 그리면 «완료됨»
await post(ctx, th, 'x\n```steps 2/3\n앱 정보 넣기\n1. **시작** 누름\n2. 이름 넣기\n```');
const sseq = (await ctx.master('GET', `/api/threads/${th}/messages`)).json.messages.at(-1).seq;
await w.__openThread(th);
await until(() => $(`m${sseq}`)?.querySelector('.steps-card'), '단계 카드 그려짐');
const card = $(`m${sseq}`).querySelector('.steps-card');
ok(card.querySelector('.steps-head').textContent.includes('2') && card.querySelector('.steps-title').textContent === '앱 정보 넣기', '카드 머리 2/3 · 제목');
ok(card.querySelectorAll('.steps-body ol li').length === 2, '단계 목록 2줄');
card.querySelector('.steps-actions button').click();
for (let k = 0; ; k++) {
  if ((await ctx.master('GET', `/api/threads/${th}/messages`)).json.messages.some((m) => m.reply_to_seq === sseq && m.body.startsWith('✓ '))) break;
  if (k > 100) throw new Error('timeout: «완료» 답장 저장');
  await sleep(60);
}
ok(true, '«완료» 답장 저장');
// 원문 → 답 묶어 보이기(마스터 #2039) — 원문1·원문2 뒤에 원문1의 답이 오면 화면에는 원문1 > 답 > 원문2
const i1 = (await post(ctx, th, '원문1')).message.seq;
const i2 = (await post(ctx, th, '원문2')).message.seq;
const ar = await ctx.agent('alpha', 'POST', `/api/threads/${th}/messages`, { client_key: 'k-ans1-' + Date.now(), body: '원문1의 답', reply_to_seq: i1 });
if (ar.status !== 201) throw new Error('에이전트 답 ' + ar.status + ' ' + JSON.stringify(ar.json));
const a1 = ar.json.message.seq;
await w.__fetchNew?.();
await until(() => $(`m${a1}`), '답 그려짐');
await sleep(50);
const ids = [...$('messages').querySelectorAll(':scope > .msg')].map((n) => n.id);
ok(ids.indexOf(`m${i1}`) + 1 === ids.indexOf(`m${a1}`) && ids.indexOf(`m${a1}`) + 1 === ids.indexOf(`m${i2}`), `화면 순서 원문1 > 답 > 원문2 (${ids.slice(-3).join(' ')})`);
ok(!$('placed-note')?.hidden, '위에 들어간 답 알림');
await until(() => $(`m${sseq}`)?.querySelector('.steps-done'), '«완료됨» 표시');
// 같은 에이전트가 뒤에 단계 카드를 또 내면 앞 카드의 «완료» 단추는 «새 카드로 넘어감»으로 바뀐다(마스터 #3138)
{
  const sc = async (b, k) => (await ctx.agent('alpha', 'POST', `/api/threads/${th}/messages`, { client_key: 'k-steps-' + k + Date.now(), body: b })).json.message.seq;
  const s1 = await sc('```steps 1/5\n커넥터 추가\n1. 추가\n```', 1);
  await w.__fetchNew?.();
  await until(() => $(`m${s1}`)?.querySelector('.steps-actions button'), '앞 카드 «완료» 단추');
  const s2 = await sc('```steps 1/5\n커넥터 추가 — 다시\n1. 추가\n```', 2);
  await w.__fetchNew?.();
  await until(() => $(`m${s2}`)?.querySelector('.steps-actions button'), '새 카드 «완료» 단추');
  await until(() => !$(`m${s1}`).querySelector('.steps-actions button') && $(`m${s1}`).querySelector('.steps-done')?.textContent.includes(`#${s2}`), '앞 카드는 «새 카드로 넘어감 · #새»(바로 바뀜)');
  await w.__openThread(kid);
  await w.__openThread(th);
  await until(() => $(`m${s1}`)?.querySelector('.steps-done')?.textContent.includes(`#${s2}`) && $(`m${s2}`)?.querySelector('.steps-actions button'), '다시 그려도 앞 카드만 넘어감');
  // #3363: 판정은 렌더러와 같다 — 다른 코드 블록 안의 ```steps 예시는 카드가 아니고, ~~~steps 는 카드다
  const s3 = await sc('쓰는 법:\n~~~\n```steps 1/5\n예시\n```\n~~~', 3);
  await w.__fetchNew?.();
  await until(() => $(`m${s3}`), '예시 글');
  ok(!$(`m${s3}`).querySelector('.steps-card') && !!$(`m${s2}`).querySelector('.steps-actions button'), '코드 블록 안 ```steps 예시는 앞 «완료»를 안 끔');
  const s4 = await sc('~~~steps 2/5\n물결 카드\n1. 하나\n~~~', 4);
  await w.__fetchNew?.();
  await until(() => $(`m${s4}`)?.querySelector('.steps-actions button'), '~~~steps 카드');
  ok(!$(`m${s2}`).querySelector('.steps-actions button'), '~~~steps 새 카드가 앞 «완료»를 끔');
  await w.__openThread(kid);
  await w.__openThread(th);
  await until(() => $(`m${s4}`)?.querySelector('.steps-actions button'), '다시 엶');
  ok(!$(`m${s2}`).querySelector('.steps-actions button') && $(`m${s2}`).querySelector('.steps-done')?.textContent.includes(`#${s4}`), '다시 그려도 같은 판정(#~~~steps 글로 넘어감)');
}
// #3363: 브라우저 저장소가 막혀 있어도(SecurityError) 시작한다 · 배율은 100% 에서 바뀐다
{
  const d2 = new JSDOM(html, { url: base + '/', runScripts: 'outside-only', pretendToBeVisual: true });
  const v = d2.window;
  for (const k of ['localStorage', 'sessionStorage'])
    Object.defineProperty(v, k, { configurable: true, get() { throw new v.DOMException('blocked', 'SecurityError'); } });
  v.fetch = async (u, o = {}) => fetch(new URL(u, base), { ...o, headers: { ...(o.headers || {}), Origin: base } });
  v.WebSocket = class {};
  v.eval((await (await fetch(new URL('/i18n-dict.js', base))).text()) + '\n' + ['i18n.js', 'runs.js', 'admin.js', 'claims.js', 'questions.js', 'app.js'].map(src).join('\n'));
  await until(() => !v.document.getElementById('login-view').hidden, '저장소 막힌 로그인 화면');
  v.document.getElementById('ui-zoom-in').click();
  ok(v.document.getElementById('ui-zoom-val').textContent === '110%', '저장소가 막혀도 시작하고 배율 단추가 듣는다');
  v.close();
}
// 모듈 화면 조각(v0.54.0 · 마스터 #2098): 꺼진 모듈 조각은 404 · 재시작 없이 설치하면 단추가 생기고 제거하면 사라진다
{
  const g = async (p) => (await fetch(new URL(p, base))).status;
  ok((await g('/modules/face/')) === 404 && (await g('/modules/face/face.js')) === 404 && (await g('/modules/face/face.css')) === 404, '꺼진 face: /modules/face/ · face.js · face.css 404');
  ok((await (await fetch(new URL('/modules/', base))).json()).modules.length === 0, '/modules/ 비어 있음');
  ok((await g('/face.js')) === 404, '옛 /face.js 길 없음');
  const fth = await newThread(ctx, 'face 설치 스레드', null, ['alpha', 'beta']);
  await w.__openThread(fth);
  await until(() => w.__S.detail?.thread?.id === fth, 'face 설치 스레드 열림');
  ok((await ctx.master('POST', '/api/modules/face/install')).status === 200, '설치 API');
  await until(() => $('t-face') && !$('t-face').hidden, '재시작 없이 설치 → «대면 모드» 단추');
  ok($('t-face').textContent === '대면 모드' && !!$('face') && !!w.document.querySelector('link[data-module="face"]') && w.bsModules.mounted().includes('face'), '설치 → 머리 단추(모듈 사전 글자) · 세 열 조각 · css 붙음');
  ok((await g('/modules/face/face.js')) === 200, '설치 → /modules/face/face.js 200');
  $('t-face').click();
  await until(() => $('face') && !$('face').hidden && $('messages').hidden, '설치한 face 로 대면 켬');
  ok($('recipients').textContent.includes('새 지시'), '대면 켬 → 받는 이 칸을 모듈이 쥠');
  ok((await ctx.master('POST', '/api/modules/face/uninstall')).status === 200, '제거 API');
  await until(() => !$('t-face') && !$('face') && !$('messages').hidden, '제거 → 단추·세 열 사라지고 보통 목록');
  ok(!w.document.querySelector('link[data-module]') && w.bsModules.mounted().length === 0, '제거 → css 떨어짐');
  await until(() => $('recipients').querySelector('input[data-agent]'), '제거 → 받는 이 칩 돌아옴');
  ok((await g('/modules/face/face.js')) === 404, '제거 → face.js 다시 404');
  ok((await ctx.master('POST', '/api/modules/face/install')).status === 200, '다시 설치');
  await until(() => $('t-face') && !$('t-face').hidden && !$('face').hidden, '다시 설치 → 스크립트를 다시 안 읽고 단추·세 열(이 스레드는 대면) 돌아옴');
  ok(true, '다시 설치 → 단추·세 열 돌아옴');
}
console.log('errors:', errors);
if (errors.length) throw new Error('화면 오류');
console.log('core 화면 스모크 통과');
w.close();
await ctx.close();
process.exit(0);
