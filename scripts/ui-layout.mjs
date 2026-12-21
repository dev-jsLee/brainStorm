// 한 사이드바 배치 검사(마스터 #1740 · Claude WebUI 꼴) — 실제 chromium 으로 폭 × 접힘 × 화면을 열어 자리를 재고(겹침·가로 스크롤·잘림) 단언한다.
// 실행: npm run build && node scripts/ui-layout.mjs [--shots 폴더]     (npm run test:layout)
// 브라우저는 scripts/perf-room.mjs 머리와 같은 수법 — brainstorm 의 package.json 에는 playwright 를 넣지 않고 gridbase 의 것을 빌린다
//   (PLAYWRIGHT_MODULE · GRIDBASE_BROWSER_LIBS 로 바꿀 수 있음). 없으면 «건너뜀»으로 끝난다(exit 0). 서버는 임시 setup() — 운영 안 건드림.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup } from '../dist/test/helpers.js';
const argv = process.argv.slice(2);
const SHOTS = argv.includes('--shots') ? path.resolve(argv[argv.indexOf('--shots') + 1]) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const PW = process.env.PLAYWRIGHT_MODULE ?? path.join(os.homedir(), 'workspace/gridbase/node_modules/playwright/index.mjs');
if (!fs.existsSync(PW)) {
  console.log(`배치 검사 건너뜀 — playwright 없음(${PW})`);
  process.exit(0);
}
const { chromium } = await import(PW);
async function launch() {
  const root = process.env.GRIDBASE_BROWSER_LIBS ?? path.join(os.homedir(), '.cache/gridbase-browser-libs/root');
  const lib = [path.join(root, 'usr/lib/x86_64-linux-gnu'), path.join(root, 'lib/x86_64-linux-gnu')].filter((p) => fs.existsSync(p)).join(':');
  const env = { ...process.env };
  if (lib) env.LD_LIBRARY_PATH = lib;
  const fonts = path.join(root, '..', 'fonts.conf');
  if (fs.existsSync(fonts)) env.FONTCONFIG_FILE = fonts;
  env.LC_ALL = 'C.UTF-8';
  return chromium.launch({ env });
}

const ctx = await setup();
let k = 0;
const key = () => `shot-${k++}`;
const threads = (await ctx.master('GET', '/api/threads')).json.threads;
const roomId = threads.find((t) => t.kind === 'room').id;
for (const name of ['전력', 'NAS', '장애']) await ctx.master('POST', '/api/tags', { name });
for (let i = 1; i <= 40; i++) {
  const b = i % 7 === 0 ? `#전력 #NAS\n${i}번 글 — 전력 측정 결과를 정리했음. 자세한 것은 #${Math.max(1, i - 2)} 참고.` : `${i}번 글 — 서버 실행 전달 어댑터 세션 커서 메시지 스레드 복구 측정 배포 시험 로그.\n\n- 항목 하나\n- 항목 둘`;
  const r = await ctx.master('POST', `/api/threads/${roomId}/messages`, { client_key: key(), body: b });
  if (r.status !== 201) throw new Error('post ' + r.status + JSON.stringify(r.json));
}
const titles = ['HQ 이전 점검', 'NAS 백업 경로 정리', 'C서버 전원 자동 내림', '태그별 차선 설계', '메인 채팅방 성능', '어댑터 재접속 버그', '감사 기록 묶음 상한', '대면 모드 검토'];
const made = [];
for (const title of titles) {
  const r = await ctx.master('POST', '/api/threads', { title, default_recipient: null, members: ['alpha'] });
  const id = r.json.thread.id;
  made.push(id);
  await ctx.master('POST', `/api/threads/${id}/messages`, { client_key: key(), body: `${title} — 첫 글` });
}
// 분기(트리)
const f1 = await ctx.master('POST', `/api/threads/${roomId}/fork`, { from_seq: 3, title: '방에서 갈라진 스레드', client_key: key() });
if (f1.json?.thread) await ctx.master('POST', `/api/threads/${f1.json.thread.id}/fork`, { from_seq: (await ctx.master('GET', `/api/threads/${f1.json.thread.id}/messages?tail=1&limit=1`)).json.messages?.at(-1)?.seq ?? 3, title: '재분기', client_key: key() });

// 대면 모듈(face)을 설치해 둔다 — 키 낮은 창에서 모듈 머리 단추(.mod-slot)도 ⋯ 시트로 접히는지 본다(마스터 #2139)
const fi = await ctx.master('POST', '/api/modules/face/install', {});
if (fi.status !== 200 && fi.status !== 201) throw new Error('face install ' + fi.status + JSON.stringify(fi.json));
const browser = await launch();
const u = new URL(ctx.base);
const [cn, cv] = ctx.cookie.split('=');
const results = [];
const problems = [];

async function shot({ w, h, collapsed, mode, scheme = 'light', drawer = false, aux = false, navW = 0, sheet = false, menuOpen = '', clickGroups = [], tabSwitch = false, name }) {
  const bctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: scheme, deviceScaleFactor: 1 });
  await bctx.addCookies([{ name: cn, value: cv, domain: u.hostname, path: '/' }]);
  await bctx.addInitScript(
    ([c, a, nw, mo]) => {
      localStorage.setItem('bs.lang', 'ko');
      localStorage.setItem('bs.menu-open', mo); // 메뉴 묶음(#3190) — 기본은 모두 접힘
      if (nw) localStorage.setItem('bs.nav-w', String(nw));
      if (c !== null) localStorage.setItem('bs.rail', c ? 'collapsed' : 'open');
      localStorage.setItem('bs.aux-open', a ? '1' : '0');
      localStorage.setItem('bs.aux-tab', 'runs');
      localStorage.setItem('bs.side-tab', 'threads'); // 대화 목록 탭(#2935) — 옛 검사는 스레드 절이 보이는 꼴을 잰다
    },
    [collapsed, aux, navW, menuOpen],
  );
  const page = await bctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));
  const hash = mode === 'convo' ? roomId : mode === 'thread' ? made[0] : mode;
  await page.goto(`${ctx.base}/#${hash}`);
  if (mode === 'convo' || mode === 'thread') await page.waitForSelector('#messages .msg', { timeout: 20000 });
  else if (mode === 'runs') await page.waitForSelector('#runs-page:not([hidden])', { timeout: 20000 });
  else if (mode.startsWith('tag/')) await page.waitForSelector('#tag-page:not([hidden])', { timeout: 20000 });
  else await page.waitForSelector(`#${mode}-page:not([hidden])`, { timeout: 20000 });
  await page.waitForSelector('#thread-list .conv-item', { state: 'attached', timeout: 20000 });
  if (drawer) {
    await page.click('#menu-btn');
    await page.waitForTimeout(350);
    for (const g of clickGroups) { await page.click(`#mg-${g}`); await page.waitForTimeout(150); }
  }
  // 대화는 조금 올려서 «가장 아래로» 단추가 뜨게
  if (mode === 'convo') {
    await page.evaluate(() => { const m = document.getElementById('messages'); m.scrollTop = Math.max(0, m.scrollHeight - m.clientHeight - 900); m.dispatchEvent(new Event('scroll')); });
  }
  await page.waitForTimeout(400);
  if (sheet) {
    await page.click('#t-more-btn');
    await page.waitForTimeout(200);
  }
  const info = await page.evaluate(() => {
    const vis = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
    const rect = (e) => { if (!vis(e)) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), r: Math.round(r.right), b: Math.round(r.bottom) }; };
    const $ = (s) => document.querySelector(s);
    const main = ['#convo', '#runs-page', '#tag-page', '#audit-page', '#agents-page', '#members-page'].map((s) => [s, $(s)]).find(([, e]) => vis(e));
    const tb = $('#to-bottom');
    return {
      docScrollX: document.documentElement.scrollWidth > window.innerWidth,
      nav: rect($('#nav')),
      menu: rect($('#menu')),
      sidebar: rect($('#sidebar')),
      threadList: vis($('#thread-list')) ? rect($('#thread-list')) : null,
      search: rect($('#search')),
      main: main ? [main[0], rect(main[1])] : null,
      aux: rect($('#aux')),
      toBottom: tb && !tb.hidden ? rect(tb) : null,
      messages: rect($('#messages')),
      sideScrollX: $('#sidebar').scrollWidth > $('#sidebar').clientWidth + 1,
      navScrollX: $('#nav').scrollWidth > $('#nav').clientWidth + 1,
      menuBtn: rect($('#menu-btn')),
      railBtn: rect($('#rail-btn')),
      bodyCls: document.body.className,
      lang: rect($('#lang-select')),
      backdrop: !$('#backdrop').hidden,
      threadsSec: rect($('.side-threads')),
      tagList: rect($('#tag-list')),
      sideTabs: rect($('#side-tabs')),
      roomsSec: rect($('.side-rooms')),
      tagsSec: rect($('.side-tags')),
      menuItem: rect($('.menu-item[data-menu="runs"]')),
      label: rect($('.menu-item[data-menu="runs"] .mi-label')),
      // 키 낮은 창(마스터 #2139): 고정 영역 높이 · 머리 단추 접힘 · ⋯ 시트
      top: rect($('.top')),
      head: rect($('.convo-head')),
      composer: rect($('#composer')),
      tMore: rect($('#t-more-btn')),
      headBtns: [...document.querySelectorAll('.title-row .head-link, #t-menu, #aux-btn, .title-row .mod-slot > *')].filter(vis).map((e) => e.id || e.className),
      faceBtn: !!$('#t-face'),
      sheetItems: vis($('#t-sheet')) ? [...document.querySelectorAll('#t-sheet button')].map((b) => b.textContent.trim()) : null,
      tagRows: (() => { const tp = $('#tag-pick'); return vis(tp) ? Math.round(tp.getBoundingClientRect().height) : 0; })(),
      logout: rect($('.menu-item.menu-logout')),
      // 고정 칸(#3190): 검색·메인 채팅방
      pin: rect($('.side-pin')),
      // 메뉴 묶음(#3190): 머리 보임 · 펼침 · 보이는 항목 수 / 기능상 있는 항목 수
      groups: [...document.querySelectorAll('#menu .menu-sec')].map((x) => ({
        g: x.dataset.group,
        open: x.classList.contains('open'),
        head: rect(x.querySelector('.menu-group')),
        shown: [...x.querySelectorAll('.menu-item')].filter(vis).length,
        total: [...x.querySelectorAll('.menu-item')].filter((b) => !b.hidden).length,
        items: [...x.querySelectorAll('.menu-item')].filter(vis).map((b) => rect(b)),
      })),
    };
  });
  // 탭을 바꿔도 고정 칸(검색·메인 채팅방)이 같은 자리에 남는지(#3190)
  if (tabSwitch && info.sidebar) {
    const other = (await page.evaluate(() => document.getElementById('sidebar').dataset.sideTab)) === 'tags' ? 'threads' : 'tags';
    await page.click(`#side-tab-${other}`);
    await page.waitForTimeout(150);
    info.afterSwitch = await page.evaluate(() => {
      const r = (e) => { if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; };
      return { tab: document.getElementById('sidebar').dataset.sideTab, search: r(document.getElementById('search')), rooms: r(document.querySelector('.side-rooms')), tags: r(document.querySelector('.side-tags')), threads: r(document.querySelector('.side-threads')) };
    });
  }
  const file = `${name}.png`;
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, file) });
  const p = [];
  if (info.docScrollX) p.push('문서 가로 스크롤');
  if (info.sideScrollX) p.push('사이드바 가로 스크롤');
  if (info.navScrollX) p.push('nav 가로 스크롤');
  if (errs.length) p.push('pageerror: ' + errs.join(' | '));
  // 겹침: 펼친 서랍이 아니면 nav 와 본문이 겹치면 안 됨
  if (!drawer && info.nav && info.main?.[1] && info.nav.r > info.main[1].x + 1 && w > 760) p.push(`nav(${info.nav.r}) 가 본문(${info.main[1].x}) 과 겹침`);
  // 꼴 단언(#1740)
  const open = !drawer && (w >= 1000 ? !collapsed : false);
  const nav = info.nav, side = info.sidebar;
  const listShown = !!side && side.w > 100 && side.x >= 0 && side.r <= w;
  if (w >= 1000) {
    if (collapsed) {
      if (nav.w !== 64) p.push(`접힘인데 nav 폭 ${nav.w}`);
      if (side) p.push('접힘인데 대화 목록이 보임');
      if (info.label && info.label.w > 2) p.push('접힘인데 메뉴 글자가 보임');
    } else {
      if (navW ? Math.abs(nav.w - navW) > 1 : nav.w < 260 || nav.w > 284) p.push(`펼친 nav 폭 ${nav.w}(${navW || '264~280'} 기대)`);
      if (!listShown) p.push('펼쳤는데 대화 목록이 안 보임');
      if (side && info.menu && info.menu.b > side.y + 1) p.push('메뉴가 대화 목록 위에 있지 않음');
    }
    if (info.main?.[1] && Math.abs(info.main[1].x - nav.r) > 1) p.push(`본문이 nav 오른쪽에 붙지 않음(${info.main[1].x} vs ${nav.r})`);
  } else if (w > 760) {
    if (!drawer) {
      if (nav.w !== 64) p.push(`761–999 닫힘 nav 폭 ${nav.w}`);
      if (side) p.push('761–999 닫힘인데 목록이 보임');
    } else {
      if (!listShown || nav.w < 280) p.push('761–999 서랍에 목록이 없음');
      if (!info.backdrop) p.push('서랍인데 바깥 막 없음');
      if (side && info.menu && info.menu.b > side.y + 1) p.push('서랍: 메뉴가 목록 위가 아님');
    }
  } else {
    if (!drawer && nav.r > 0) p.push('≤760 닫힘인데 서랍이 화면에 걸침');
    if (drawer) {
      if (nav.x !== 0 || !listShown) p.push('≤760 서랍에 메뉴+목록이 안 나옴');
      if (side && info.menu && info.menu.b > side.y + 1) p.push('≤760 서랍: 메뉴가 목록 위가 아님');
      if (!info.backdrop) p.push('서랍인데 바깥 막 없음');
    }
  }
  if ((mode === 'runs' || mode === 'audit') && (open || drawer) && !info.threadList) p.push('페이지 화면에서 스레드 목록이 안 보임');
  if (mode.startsWith('tag/') && (!info.search || !info.roomsSec || info.threadsSec || !info.tagList)) p.push('태그 방: 고정 칸(검색·채팅방) + 태그 절 · 스레드 절 숨김 기대(#1700 · #3190)');
  // 대화 목록 탭(#2935): 목록이 보이면 하단 탭도 보이고 목록 아래에 붙는다 · 한 번에 한 절만
  if (info.sidebar && (!info.sideTabs || info.sideTabs.b > info.nav.b + 1 || info.sideTabs.y < info.sidebar.y)) p.push('대화 목록 탭이 사이드바 하단에 안 보임'); // 키 낮은 창은 #nav 가 스크롤 — 탭은 sticky 로 바닥에 붙는다
  if (!info.sidebar && info.sideTabs) p.push('목록이 숨었는데 탭이 보임');
  if (info.sidebar && [info.tagsSec, info.threadsSec].filter(Boolean).length !== 1) p.push('목록 탭: 태그·스레드 절 중 하나만 보여야 함');
  // 고정 칸(#3190): 목록이 보이면 검색·메인 채팅방이 늘 보이고, 탭 절보다 위
  if (info.sidebar) {
    const paneSec = info.tagsSec ?? info.threadsSec;
    if (!info.pin || !info.search || !info.roomsSec) p.push('고정 칸(검색·메인 채팅방)이 안 보임');
    else if (Math.abs(info.pin.y - info.sidebar.y) > 1) p.push(`고정 칸이 목록 맨 위에 붙지 않음(${info.pin.y} vs ${info.sidebar.y})`); // 목록을 굴리면 탭 절 위끝은 고정 칸 뒤로 간다(sticky)
    else if (paneSec && paneSec.b <= info.pin.b) p.push('탭 절이 고정 칸 아래로 이어지지 않음');
    else if (info.search.r > info.sidebar.r + 1 || info.roomsSec.r > info.sidebar.r + 1) p.push('고정 칸이 사이드바 밖으로 넘침');
  }
  if (info.afterSwitch) {
    const a = info.afterSwitch;
    if (!a.search || !a.rooms || a.search.y !== info.search?.y || a.rooms.y !== info.roomsSec?.y) p.push(`탭을 바꾸니 고정 칸이 움직임/사라짐 ${JSON.stringify(a)}`);
    if (!(a.tab === 'tags' ? a.tags && !a.threads : a.threads && !a.tags)) p.push(`탭 전환 뒤 절이 안 바뀜 ${JSON.stringify(a)}`);
  }
  // 메뉴 묶음(#3190): 레일(≥1000 접힘 · 761–999 닫힘)은 접힘 무시 — 머리 숨김·항목 전부 · 펼친 사이드바·서랍은 머리 보임 · 열린 묶음만 항목
  const rail = (w >= 1000 && collapsed && !drawer) || (w > 760 && w < 1000 && !drawer);
  const menuShown = w > 760 || drawer;
  if (menuShown) {
    for (const gi of info.groups) {
      if (rail) {
        if (gi.head) p.push(`레일인데 묶음 머리(${gi.g})가 보임`);
        if (gi.shown !== gi.total) p.push(`레일인데 «${gi.g}» 아이콘 ${gi.shown}/${gi.total}`);
      } else {
        if (!gi.head) p.push(`묶음 머리(${gi.g})가 안 보임`);
        else if (nav && gi.head.r > nav.r + 1) p.push(`묶음 머리(${gi.g})가 nav 밖으로 넘침`);
        if (gi.open ? gi.shown !== gi.total : gi.shown !== 0) p.push(`«${gi.g}» ${gi.open ? '열림' : '접힘'}인데 항목 ${gi.shown}/${gi.total}`);
        for (const it of gi.items) if (nav && it.r > nav.r + 1) p.push(`«${gi.g}» 항목이 nav 밖으로 넘침`);
      }
    }
    if (!rail && menuOpen === '' && !clickGroups.length && info.groups.some((gi) => gi.open)) p.push('기본인데 열린 묶음이 있음');
    // ≤760 서랍(#3225): 넓은 화면과 같은 세로 아코디언 — 머리가 세로로 쌓이고 누른 묶음이 모두 열려 있음(여럿 열림)
    if (w <= 760 && drawer && !rail) {
      const ys = info.groups.map((gi) => gi.head?.y).filter((v) => v != null);
      for (let k = 1; k < ys.length; k++) if (!(ys[k] > ys[k - 1] + 1)) p.push(`서랍 묶음 머리가 세로로 안 쌓임 (y ${ys.join(',')})`);
      for (const g of new Set(clickGroups)) if (clickGroups.filter((x) => x === g).length % 2 && !info.groups.find((gi) => gi.g === g)?.open) p.push(`서랍에서 누른 «${g}» 가 닫혀 있음`);
    }
  }
  if (info.sidebar && !mode.startsWith('tag/') && !info.threadsSec) p.push('스레드 탭인데 스레드 절이 안 보임');
  if (info.lang && nav && (info.lang.r > nav.r + 1)) p.push('언어 고르기가 nav 밖으로 나감');
  if (info.toBottom && info.messages && (info.toBottom.r > info.messages.r || info.toBottom.x < info.messages.x || info.toBottom.b > info.messages.b)) p.push('가장 아래로 단추가 대화 칸 밖');
  // 키 낮은 창(마스터 #2139 · 761+ × ≤860): 앱 머리는 사이드바 폭 띠 · 대화 머리는 한 줄 44px · 머리 단추는 ⋯ 로 · 작성 칸 ≤ 170px · 글 목록이 창 높이의 60% 이상
  const compact = w > 760 && h <= 860;
  if ((mode === 'convo' || mode === 'thread') && !drawer) {
    if (compact) {
      if (!info.top || info.top.h > 44 || (nav && Math.abs(info.top.w - nav.w) > 1)) p.push(`키 낮은 창: 앱 머리 띠 ${JSON.stringify(info.top)}(사이드바 폭 · 44px 기대)`);
      if (!info.head || info.head.h > 46 || info.head.y > 1) p.push(`키 낮은 창: 대화 머리가 맨 위 한 줄이 아님 ${JSON.stringify(info.head)}`);
      if (!info.tMore) p.push('키 낮은 창: ⋯ 단추가 안 보임');
      if (info.headBtns.length) p.push(`키 낮은 창: 머리 단추가 접히지 않음 ${info.headBtns.join(',')}`);
      if (!info.composer || info.composer.h > 170) p.push(`키 낮은 창: 작성 칸 ${info.composer?.h}px(≤170 기대)`);
      if (info.tagRows > 34) p.push(`키 낮은 창: 태그가 한 줄이 아님(${info.tagRows}px)`);
      const floor = h < 500 ? 0.5 : 0.6; // 가로 폰(390)은 고정 영역 몫이 커서 절반
      if (!info.messages || info.messages.h < h * floor) p.push(`키 낮은 창: 글 목록 ${info.messages?.h}px(창 ${h}의 ${floor * 100}% 미만)`);
      if (!info.logout || (nav && info.logout.r > nav.r + 1)) p.push('키 낮은 창: 메뉴에 로그아웃이 없음');
      if (sheet && !(info.sheetItems?.length && (!info.faceBtn || info.sheetItems.some((x) => /대면/.test(x))))) p.push(`키 낮은 창: ⋯ 시트에 모듈 단추가 없음 ${JSON.stringify(info.sheetItems)}`);
    } else if (w > 760) {
      if (info.top && info.top.h !== 56) p.push(`넓은 창인데 앱 머리 ${info.top.h}px(56 그대로 기대)`);
      if (info.tMore) p.push('넓은 창인데 ⋯ 단추가 보임');
    }
  }
  results.push({ name, w, h, collapsed, mode, scheme, drawer, info, problems: p });
  if (p.length) problems.push(`${name}: ${p.join(' · ')}`);
  await bctx.close();
}

const W = [1440, 1100, 900, 390];
for (const w of W) {
  const h = w === 390 ? 844 : 900;
  for (const mode of ['convo', 'runs']) {
    if (w > 999) {
      for (const collapsed of [false, true]) await shot({ w, h, collapsed, mode, name: `${w}-${mode}-${collapsed ? 'collapsed' : 'open'}` });
    } else {
      await shot({ w, h, collapsed: null, mode, name: `${w}-${mode}-closed` });
      await shot({ w, h, collapsed: null, mode, drawer: true, name: `${w}-${mode}-drawer` });
    }
  }
}
// 태그 방 · 다크 · 키 낮은 창 · 보조 패널
const tags = (await ctx.master('GET', '/api/tags')).json.tags;
await shot({ w: 1440, h: 900, collapsed: false, mode: `tag/${tags[0].id}`, name: '1440-tag-open' });
await shot({ w: 1440, h: 900, collapsed: false, mode: 'convo', scheme: 'dark', name: '1440-convo-open-dark' });
await shot({ w: 1440, h: 900, collapsed: true, mode: 'runs', scheme: 'dark', name: '1440-runs-collapsed-dark' });
await shot({ w: 390, h: 844, collapsed: null, mode: 'convo', scheme: 'dark', drawer: true, name: '390-convo-drawer-dark' });
await shot({ w: 900, h: 900, collapsed: null, mode: 'runs', scheme: 'dark', drawer: true, name: '900-runs-drawer-dark' });
await shot({ w: 1440, h: 900, collapsed: false, mode: 'convo', aux: true, name: '1440-convo-open-aux' });
await shot({ w: 1440, h: 620, collapsed: false, mode: 'convo', name: '1440x620-convo-open-short' });
await shot({ w: 1100, h: 900, collapsed: false, mode: 'audit', name: '1100-audit-open' });
// 키 낮은 창(마스터 #2139): 정사각에 가까운 창 · 노트북 · 761–999 · 가로 폰
await shot({ w: 1065, h: 793, collapsed: false, navW: 200, mode: 'thread', name: '1065x793-thread-open-min' });
await shot({ w: 1065, h: 793, collapsed: false, navW: 200, mode: 'thread', sheet: true, scheme: 'dark', name: '1065x793-thread-sheet-dark' });
await shot({ w: 1065, h: 793, collapsed: true, mode: 'convo', name: '1065x793-convo-collapsed' });
await shot({ w: 1366, h: 768, collapsed: false, mode: 'convo', name: '1366x768-convo-open' });
await shot({ w: 900, h: 700, collapsed: null, mode: 'thread', name: '900x700-thread-closed' });
await shot({ w: 900, h: 700, collapsed: null, mode: 'thread', drawer: true, name: '900x700-thread-drawer' });
await shot({ w: 1065, h: 793, collapsed: false, mode: 'runs', name: '1065x793-runs-open' });
await shot({ w: 844, h: 390, collapsed: null, mode: 'thread', name: '844x390-thread-closed' });

// 마스터 #3190: 1400·390(서랍) × 메뉴 묶음 모두 접힘/모두 펼침 · 탭을 바꿔도 고정 칸 그대로
await shot({ w: 1400, h: 900, collapsed: false, mode: 'convo', tabSwitch: true, name: '1400-convo-menus-closed' });
await shot({ w: 1400, h: 900, collapsed: false, mode: 'convo', menuOpen: 'work,agents,admin', tabSwitch: true, name: '1400-convo-menus-open' });
await shot({ w: 1400, h: 900, collapsed: true, mode: 'convo', menuOpen: 'agents', name: '1400-convo-rail-some-open' });
await shot({ w: 390, h: 844, collapsed: null, mode: 'convo', drawer: true, tabSwitch: true, name: '390-convo-drawer-menus-closed' });
await shot({ w: 390, h: 844, collapsed: null, mode: 'convo', drawer: true, menuOpen: 'work,agents,admin', name: '390-convo-drawer-menus-open' });
await shot({ w: 390, h: 844, collapsed: null, mode: 'convo', drawer: true, clickGroups: ['work', 'admin'], name: '390-convo-drawer-click-two' });
await shot({ w: 900, h: 900, collapsed: null, mode: 'convo', drawer: true, menuOpen: 'work', name: '900-convo-drawer-work-open' });
{
  const y = (n) => results.find((r) => r.name === n)?.info.sidebar?.y;
  for (const [a, b] of [['1400-convo-menus-closed', '1400-convo-menus-open'], ['390-convo-drawer-menus-closed', '390-convo-drawer-menus-open']])
    console.log(`메뉴 묶음 모두 접힘 → 대화 목록 위끝 y=${y(a)} (모두 펼침 y=${y(b)} · ${y(b) - y(a)}px 올라옴) — ${a.split('-')[0]}px`);
}

await browser.close();
if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'layout.json'), JSON.stringify(results, null, 1));
console.log(results.map((r) => `${r.name}\tnav=${JSON.stringify(r.info.nav)}\tside=${r.info.sidebar ? r.info.sidebar.w + 'x' + r.info.sidebar.h : '숨김'}\tlist=${r.info.threadList ? 'O' : 'X'}\tmain=${r.info.main?.[0]}@${r.info.main?.[1]?.x}\ttoBottom=${JSON.stringify(r.info.toBottom)}`).join('\n'));
await ctx.close();
if (problems.length) {
  console.error('배치 검사 실패:\n' + problems.join('\n'));
  process.exit(1);
}
console.log(`배치 검사 통과 — ${results.length}장면`);
process.exit(0);
