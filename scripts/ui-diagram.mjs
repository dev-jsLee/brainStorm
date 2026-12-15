// 다이어그램 검사(v0.60.0 · 마스터 #2924 · 비전 #2923 시험 목록) — 실제 chromium 으로 ```mermaid·```flowchart 글을 열어
//   그림이 되는지, 잘못된 문법·큰 그래프는 코드로 남는지, 악성 입력(HTML·스크립트·click·외부 그림)이 아무것도 못 하는지, CSP 위반이 없는지 본다.
// 실행: npm run build && node scripts/ui-diagram.mjs [--shots 폴더]    — playwright 는 ui-layout.mjs 와 같이 gridbase 것을 빌린다(없으면 건너뜀)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup } from '../dist/test/helpers.js';
const argv = process.argv.slice(2);
const SHOTS = argv.includes('--shots') ? path.resolve(argv[argv.indexOf('--shots') + 1]) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const PW = process.env.PLAYWRIGHT_MODULE ?? path.join(os.homedir(), 'workspace/gridbase/node_modules/playwright/index.mjs');
if (!fs.existsSync(PW)) {
  console.log(`다이어그램 검사 건너뜀 — playwright 없음(${PW})`);
  process.exit(0);
}
const { chromium } = await import(PW);
const root = process.env.GRIDBASE_BROWSER_LIBS ?? path.join(os.homedir(), '.cache/gridbase-browser-libs/root');
const env = { ...process.env, LC_ALL: 'C.UTF-8' };
const lib = [path.join(root, 'usr/lib/x86_64-linux-gnu'), path.join(root, 'lib/x86_64-linux-gnu')].filter((p) => fs.existsSync(p)).join(':');
if (lib) env.LD_LIBRARY_PATH = lib;
if (fs.existsSync(path.join(root, '..', 'fonts.conf'))) env.FONTCONFIG_FILE = path.join(root, '..', 'fonts.conf');

const ctx = await setup();
const roomId = (await ctx.master('GET', '/api/threads')).json.threads.find((t) => t.kind === 'room').id;
let k = 0;
const post = async (body) => {
  const r = await ctx.master('POST', `/api/threads/${roomId}/messages`, { client_key: `d${k++}`, body });
  if (r.status !== 201) throw new Error('post ' + r.status);
  return r.json.message.seq;
};
const F = '```';
const big = Array.from({ length: 400 }, (_, i) => `  n${i} --> n${i + 1}`).join('\n');
const cases = {
  ok: await post(`흐름\n\n${F}mermaid\nflowchart TD\n  A[요청<br>접수] --> B{승인 여부}\n  E <--> A\n  B -->|승인| C[실행]\n  B -->|거절| D[보류]\n${F}\n\n끝`),
  short: await post(`${F}flowchart\nA[시작] --> B[끝]\n${F}`),
  two: await post(`${F}mermaid\nsequenceDiagram\n  마스터->>백구: 지시\n  백구-->>마스터: 보고\n${F}\n\n${F}mermaid\ngraph LR\n  X --> Y\n${F}`),
  bad: await post(`${F}mermaid\nflowchart TD\n  A[[[ --> ??? }}\n${F}`),
  big: await post(`${F}mermaid\nflowchart TD\n${big}\n${F}`),
  evil: await post(
    `${F}mermaid\n%%{init: {"securityLevel":"loose","flowchart":{"htmlLabels":true}}}%%\nflowchart TD\n  A["<img src=x onerror=window.__pwn=1>"] --> B["<script>window.__pwn=2</script>"]\n  B --> C[<a href='javascript:window.__pwn=3'>x</a>]\n  click A call window.__pwnf()\n  click B "javascript:window.__pwn=4"\n  style C fill:url(https://example.invalid/x.png)\n${F}`,
  ),
  evil2: await post(`${F}mermaid\nflowchart TD\n  A["<img src=x onerror=window.__pwn=1> 이름"] --> B["<b onmouseover=window.__pwn=5>굵게</b>"]\n  click A call __pwnf()\n  click B "javascript:window.__pwn=4"\n${F}`),
  code: await post(`${F}js\nconst a = 1;\n${F}`),
};

const browser = await chromium.launch({ env });
const problems = [];
const u = new URL(ctx.base);
const [cn, cv] = ctx.cookie.split('=');
for (const scheme of ['light', 'dark']) {
  for (const [w, h] of [[1400, 1000], [390, 800]]) {
    const bctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: scheme });
    await bctx.addCookies([{ name: cn, value: cv, domain: u.hostname, path: '/' }]);
    await bctx.addInitScript(() => {
      localStorage.setItem('bs.lang', 'ko');
      window.__pwnf = () => (window.__pwn = 9);
    });
    const page = await bctx.newPage();
    const errs = [];
    const csp = [];
    const ext = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    page.on('console', (m) => /Content Security Policy|Refused to/i.test(m.text()) && csp.push(m.text().slice(0, 60)));
    page.on('request', (r) => !r.url().startsWith(ctx.origin) && !r.url().startsWith('data:') && ext.push(r.url()));
    await page.goto(`${ctx.base}/#${roomId}`);
    await page.waitForSelector('#messages .msg', { timeout: 20000 });
    const tag = `${scheme}-${w}`;
    const st = async (seq) => {
      const m = page.locator(`#m${seq}`);
      await m.scrollIntoViewIfNeeded();
      await page.waitForFunction((s) => {
        const e = document.getElementById('m' + s);
        return e && ![...e.querySelectorAll('figure.diagram')].some((f) => f.getAttribute('aria-busy') || (f.querySelector('img') && !f.querySelector('img').complete));
      }, seq, { timeout: 30000 });
      return page.evaluate((s) => {
        const e = document.getElementById('m' + s);
        const figs = [...e.querySelectorAll('figure.diagram')];
        return figs.map((f) => {
          const img = f.querySelector('img.diagram-img');
          const pre = f.nextElementSibling;
          return { ok: !!img && img.complete && img.naturalWidth > 20, failed: f.classList.contains('failed'), note: f.textContent.trim().slice(0, 60), preHidden: pre?.hidden, w: img?.naturalWidth, src: img?.src ?? '' };
        });
      }, seq);
    };
    const expect = (c, cond, what) => cond || problems.push(`[${tag}] ${c}: ${what}`);
    const ok = await st(cases.ok);
    expect('ok', ok.length === 1 && ok[0].ok && ok[0].preHidden, JSON.stringify(ok).slice(0, 200));
    const sh = await st(cases.short);
    expect('short', sh.length === 1 && sh[0].ok, JSON.stringify(sh).slice(0, 200));
    const two = await st(cases.two);
    expect('two', two.length === 2 && two.every((x) => x.ok), JSON.stringify(two).slice(0, 200));
    const bad = await st(cases.bad);
    expect('bad', bad.length === 1 && bad[0].failed && bad[0].preHidden === false, JSON.stringify(bad).slice(0, 200));
    const bg = await st(cases.big);
    expect('big', bg.length === 1 && bg[0].failed && bg[0].preHidden === false, JSON.stringify(bg).slice(0, 200));
    const ev = await st(cases.evil);
    const evSvg = ev[0]?.src ? decodeURIComponent(ev[0].src.replace(/^data:image\/svg\+xml;charset=utf-8,/, '')) : '';
    expect('evil', ev.length === 1 && (ev[0].ok || ev[0].failed), JSON.stringify(ev).slice(0, 200));
    const BAD = /<(script|foreignObject|img|iframe|object)\b|<[^>]*\s(on\w+\s*=|(xlink:)?href\s*=\s*["']?(?!#))/i; // 스크립트·HTML·이벤트·밖으로 가는 링크(문서 안 #표지 뺌)
    expect('evil-svg', !BAD.test(evSvg), evSvg.match(BAD)?.[0] ?? '');
    const ev2 = await st(cases.evil2);
    const ev2Svg = ev2[0]?.src ? decodeURIComponent(ev2[0].src.replace(/^data:image\/svg\+xml;charset=utf-8,/, '')) : '';
    expect('evil2', ev2.length === 1 && ev2[0].ok, JSON.stringify(ev2).slice(0, 200));
    expect('evil2-svg', !BAD.test(ev2Svg), ev2Svg.match(BAD)?.[0] ?? '');
    expect('evil2-text', /&lt;img/.test(ev2Svg), 'label html not kept as text');
    if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${tag}-evil2.svg`), ev2Svg);
    await page.locator(`#m${cases.evil2} img.diagram-img`).click({ force: true }).catch(() => {});
    await page.locator(`#m${cases.evil2} img.diagram-img`).hover({ force: true }).catch(() => {});
    // 클릭해도 아무 일 없음
    await page.locator(`#m${cases.evil} figure.diagram`).click({ force: true }).catch(() => {});
    const pwn = await page.evaluate(() => window.__pwn ?? null);
    expect('evil-run', pwn === null, `__pwn=${pwn}`);
    const code = await page.evaluate((s) => document.getElementById('m' + s).querySelectorAll('figure.diagram').length, cases.code);
    expect('code', code === 0, `figures=${code}`);
    // 원문 ↔ 그림 · 크게 보기
    const fig = page.locator(`#m${cases.ok} figure.diagram`);
    await fig.locator('.diagram-btn').first().click();
    const srcShown = await page.evaluate((s) => !document.querySelector(`#m${s} pre.diagram-src`).hidden && document.querySelector(`#m${s} .diagram-view`).hidden, cases.ok);
    expect('toggle', srcShown, 'source not shown');
    await fig.locator('.diagram-btn').first().click();
    await fig.locator('.diagram-btn').nth(1).click();
    const zoomed = await page.locator('.diagram-zoom img').count();
    expect('zoom', zoomed === 1, `zoom=${zoomed}`);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${tag}-zoom.png`) });
    await page.keyboard.press('Escape');
    expect('zoom-close', (await page.locator('.diagram-zoom').count()) === 0, 'zoom not closed');
    // 가로 넘침 없음(대화 칸)
    const over = await page.evaluate(() => {
      const m = document.getElementById('messages');
      return m.scrollWidth - m.clientWidth;
    });
    expect('overflow', over <= 1, `messages overflow ${over}px`);
    if (SHOTS) {
      await page.locator(`#m${cases.ok}`).scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOTS, `${tag}.png`) });
    }
    expect('errors', !errs.length, errs.join(' | ').slice(0, 300));
    expect('external', !ext.length, ext.join(' ').slice(0, 300));
    console.log(`${tag}: ok=${ok[0]?.w}px two=${two.length} bad=${bad[0]?.note} big=${bg[0]?.note} evil=${ev[0]?.ok ? '그림' : ev[0]?.note} evil2=${ev2[0]?.ok ? '그림' : ev2[0]?.note} csp경고=${csp.length} ${JSON.stringify(Object.entries(csp.reduce((a, x) => ((a[x] = (a[x] ?? 0) + 1), a), {})))}`);
    await bctx.close();
  }
}
await browser.close();
await ctx.close();
if (problems.length) {
  console.log('문제:\n' + problems.join('\n'));
  process.exit(1);
}
console.log('다이어그램 검사 통과');
