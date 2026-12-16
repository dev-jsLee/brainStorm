// 기준 경로(계정별 인스턴스 · 마스터 #2900 · bs.jslee7518.com/<계정>) — 접두 안에서만 돈다 · 미설정이면 지금과 똑같다 ·
// 인스턴스끼리 쿠키·서비스 워커 캐시·브라우저 저장소 키가 안 섞인다 · 앞단 신원 머리 로그인은 주인·믿는 출처에서만.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { stripBase } from '../src/app.js';
import { normBasePath, parseProxyAuth } from '../src/config.js';
import { newThread, openWs, post, setup, type Ctx } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.resolve(here, '..', '..', 'public');

const cookieOf = (r: Response) => r.headers.get('set-cookie') ?? '';

describe('기준 경로 — 설정', () => {
  test('normBasePath: 빈 값·/ 는 끔, 끝 / 는 뗌, 안전 글자 밖·. ·.. 마디는 거절', () => {
    assert.equal(normBasePath(undefined), '');
    assert.equal(normBasePath(''), '');
    assert.equal(normBasePath('/'), '');
    assert.equal(normBasePath('/alice'), '/alice');
    assert.equal(normBasePath('/alice/'), '/alice');
    assert.equal(normBasePath('/a/b-c_d.e~'), '/a/b-c_d.e~');
    for (const bad of ['alice', '/al ice', '/al%20ice', '//', '/a//b', '/..', '/a/./b', '/a?b', '/a#b', '/한글', '/"x'])
      assert.throws(() => normBasePath(bad), /BRAINSTORM_BASE_PATH/, bad);
  });
  test('parseProxyAuth: 둘 다 없으면 끔 · 하나만이면 오류 · 머리 이름은 x-…', () => {
    assert.equal(parseProxyAuth({}), null);
    assert.deepEqual(parseProxyAuth({ BRAINSTORM_PROXY_AUTH_HEADER: 'X-BS-User', BRAINSTORM_PROXY_AUTH_USER: 'u1' }), { header: 'x-bs-user', user: 'u1' });
    assert.throws(() => parseProxyAuth({ BRAINSTORM_PROXY_AUTH_HEADER: 'x-bs-user' }));
    assert.throws(() => parseProxyAuth({ BRAINSTORM_PROXY_AUTH_USER: 'u1' }));
    assert.throws(() => parseProxyAuth({ BRAINSTORM_PROXY_AUTH_HEADER: 'authorization', BRAINSTORM_PROXY_AUTH_USER: 'u1' }));
  });
  test('stripBase: 접두 안은 걷고, 접두 그 자체는 / 로 보내고, 밖(비슷한 이름·다른 계정·.. 꼴)은 밖으로', () => {
    assert.equal(stripBase('', '/api/me'), '/api/me');
    assert.equal(stripBase('/alice', '/alice/api/me?x=1'), '/api/me?x=1');
    assert.equal(stripBase('/alice', '/alice/'), '/');
    assert.match(stripBase('/alice', '/alice'), /^\/__bs_to_base__$/);
    assert.match(stripBase('/alice', '/alice?a=1'), /^\/__bs_to_base__\?a=1$/);
    for (const out of ['/', '/api/me', '/alicex/api/me', '/bob/api/me', '/ALICE/api/me', '/al%69ce/api/me', '/bob/../alice/api/me', '/__bs_to_base__'])
      assert.equal(stripBase('/alice', out), '/__bs_outside__', out);
  });
});

describe('기준 경로 — 미설정이면 지금과 똑같다', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await setup();
  });
  after(async () => ctx.close());
  test('index.html·manifest·fonts.css 는 파일 바이트 그대로 · 쿠키 Path=/ · /ws', async () => {
    for (const [p, f] of [['/', 'index.html'], ['/manifest.webmanifest', 'manifest.webmanifest'], ['/fonts.css', 'fonts.css'], ['/sw.js', 'sw.js']]) {
      const got = Buffer.from(await (await fetch(ctx.base + p)).arrayBuffer());
      assert.ok(got.equals(fs.readFileSync(path.join(PUBLIC, f))), f);
    }
    assert.match(ctx.cookie, /^bs_session=/);
    const r = await fetch(`${ctx.base}/api/auth/logout`, { method: 'POST', headers: { Origin: ctx.origin } });
    assert.match(cookieOf(r), /Path=\/(;|$)/);
    const { ws } = await openWs(ctx, { Cookie: ctx.cookie, Origin: ctx.origin });
    ws.close();
    // 앞단 로그인은 꺼져 있다
    const pr = await fetch(`${ctx.base}/api/auth/proxy`, { method: 'POST', headers: { Origin: ctx.origin, 'x-bs-user': 'x' } });
    assert.equal(pr.status, 404);
    assert.equal((await pr.json()).error, 'proxy_auth_off');
  });
});

describe('기준 경로 — /alice · /bob 두 인스턴스', () => {
  let alice: Ctx;
  let bob: Ctx;
  before(async () => {
    alice = await setup({ basePath: '/alice' });
    bob = await setup({ basePath: '/bob' });
  });
  after(async () => {
    await alice.close();
    await bob.close();
  });

  test('접두 안만 돈다 — 밖은 404 · /alice → /alice/ (308, 질의 유지)', async () => {
    assert.equal(alice.base, `${alice.origin}/alice`);
    assert.equal((await fetch(`${alice.base}/healthz`)).status, 200);
    for (const p of ['/', '/healthz', '/api/me', '/index.html', '/sw.js', '/bob/healthz', '/alicex/healthz', '/__bs_outside__', '/__bs_to_base__'])
      assert.equal((await fetch(alice.origin + p, { redirect: 'manual' })).status, 404, p);
    const r = await fetch(`${alice.origin}/alice`, { redirect: 'manual' });
    assert.equal(r.status, 308);
    assert.equal(r.headers.get('location'), '/alice/');
    const q = await fetch(`${alice.origin}/alice?thread=th_1`, { redirect: 'manual' });
    assert.equal(q.headers.get('location'), '/alice/?thread=th_1');
    // 밖에서 POST 도 404(로그인 길이 접두 밖에 안 열린다)
    assert.equal((await fetch(`${alice.origin}/api/auth/login`, { method: 'POST', headers: { Origin: alice.origin, 'Content-Type': 'application/json' }, body: '{}' })).status, 404);
  });

  test('index.html — meta bs-base · 모든 href/src 가 접두 안 · 앞단 로그인 표시 없음', async () => {
    const html = await (await fetch(`${alice.base}/`)).text();
    assert.match(html, /<meta name="bs-base" content="\/alice">/);
    assert.doesNotMatch(html, /bs-proxy-auth/);
    const refs = [...html.matchAll(/\b(?:href|src)="([^"#][^"]*)"/g)].map((m) => m[1]);
    assert.ok(refs.length >= 10, `참조 ${refs.length}`);
    for (const u of refs) assert.ok(u.startsWith('/alice/'), u);
    // 참조한 것은 모두 접두 안에서 실제로 받아진다
    for (const u of refs) assert.equal((await fetch(alice.origin + u)).status, 200, u);
  });

  test('manifest·fonts.css·모듈 화면 조각도 접두 안', async () => {
    const m = await (await fetch(`${alice.base}/manifest.webmanifest`)).json();
    assert.equal(m.start_url, '/alice/');
    assert.equal(m.scope, '/alice/');
    assert.equal(m.id, '/alice/');
    for (const ic of m.icons) assert.ok(ic.src.startsWith('/alice/'), ic.src);
    const css = await (await fetch(`${alice.base}/fonts.css`)).text();
    const urls = [...css.matchAll(/url\(([^)]+)\)/g)].map((x) => x[1]);
    assert.ok(urls.length > 0);
    for (const u of urls) assert.ok(u.startsWith('/alice/fonts/'), u);
    assert.equal((await fetch(alice.origin + urls[0])).status, 200);
    // 모듈 목록 길도 접두 안(화면이 BS_BASE 를 붙여 받는다)
    assert.equal((await fetch(`${alice.base}/modules/`)).status, 200);
    assert.equal((await fetch(`${alice.origin}/modules/`)).status, 404);
  });

  test('쿠키는 Path=/alice — /bob 쿠키로는 /alice 가 401 · 로그아웃도 같은 Path', async () => {
    const login = await fetch(`${alice.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: alice.origin },
      body: JSON.stringify({ passphrase: 'test-passphrase-0123456789' }),
    });
    assert.equal(login.status, 200);
    assert.match(cookieOf(login), /Path=\/alice(;|$)/);
    assert.doesNotMatch(cookieOf(login), /Path=\/(;|$)/);
    assert.equal((await fetch(`${alice.base}/api/me`, { headers: { Cookie: alice.cookie } })).status, 200);
    assert.equal((await fetch(`${alice.base}/api/me`, { headers: { Cookie: bob.cookie } })).status, 401);
    assert.equal((await fetch(`${bob.base}/api/me`, { headers: { Cookie: alice.cookie } })).status, 401);
    const out = await fetch(`${alice.base}/api/auth/logout`, { method: 'POST', headers: { Origin: alice.origin } });
    assert.match(cookieOf(out), /Path=\/alice(;|$)/);
  });

  test('REST·에이전트 토큰·WS 는 접두 안 /alice/ws 로만 — /ws 는 404', async () => {
    const th = await newThread(alice, 'base', null, ['alpha']);
    await post(alice, th, '안녕');
    const r = await alice.agent('alpha', 'GET', `/api/threads/${th}/messages?after=0`);
    assert.equal(r.status, 200);
    assert.ok(r.json.messages.some((m: any) => m.body === '안녕'));
    const { ws, notices } = await openWs(alice, { Cookie: alice.cookie, Origin: alice.origin });
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(notices[0]?.t, 'hello');
    ws.close();
    const { default: WebSocket } = await import('ws');
    const code = await new Promise<number>((res) => {
      const w = new WebSocket(alice.origin.replace('http', 'ws') + '/ws', { headers: { Cookie: alice.cookie, Origin: alice.origin } });
      w.once('unexpected-response', (_q, s) => res(s.statusCode ?? 0));
      w.once('open', () => res(101));
      w.once('error', () => {});
    });
    assert.equal(code, 404);
  });
});

describe('앞단 신원 머리 로그인 — 주인만 · 믿는 출처만', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await setup({ basePath: '/carol', proxyAuth: { header: 'x-bs-user', user: 'ak-uid-carol' } });
  });
  after(async () => ctx.close());
  const call = (headers: Record<string, string>) => fetch(`${ctx.base}/api/auth/proxy`, { method: 'POST', headers });

  test('index.html 에 bs-proxy-auth 표시', async () => {
    assert.match(await (await fetch(`${ctx.base}/`)).text(), /<meta name="bs-proxy-auth" content="1">/);
  });
  test('주인 머리 + 허용 Origin → 마스터 세션(Path=/carol) · 감사 auth.proxy ok', async () => {
    const r = await call({ Origin: ctx.origin, 'x-bs-user': 'ak-uid-carol' });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).participant.id, 'master');
    const sc = cookieOf(r);
    assert.match(sc, /Path=\/carol(;|$)/);
    assert.match(sc, /HttpOnly/i);
    const me = await fetch(`${ctx.base}/api/me`, { headers: { Cookie: sc.split(';')[0] } });
    assert.equal((await me.json()).participant.id, 'master');
    const rows = ctx.app.db.prepare("SELECT result, reason FROM audit_log WHERE action = 'auth.proxy'").all() as any[];
    assert.ok(rows.some((x) => x.result === 'ok'));
  });
  test('남의 머리 · 머리 없음 · Origin 없음/남의 것 → 거절(세션 없음)', async () => {
    for (const [h, code] of [
      [{ Origin: ctx.origin, 'x-bs-user': 'ak-uid-bob' }, 403],
      [{ Origin: ctx.origin, 'x-bs-user': 'AK-UID-CAROL' }, 403],
      [{ Origin: ctx.origin }, 403],
      [{ 'x-bs-user': 'ak-uid-carol' }, 403],
      [{ Origin: 'http://evil.example', 'x-bs-user': 'ak-uid-carol' }, 403],
    ] as [Record<string, string>, number][]) {
      const r = await call(h);
      assert.equal(r.status, code, JSON.stringify(h));
      assert.equal(r.headers.get('set-cookie'), null);
    }
  });
  test('루프백·지정 프록시가 아닌 소켓 주소에서 온 머리는 안 믿는다', async (t) => {
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    if (!lan) return t.skip('루프백 밖 IPv4 없음');
    const other = await setup({ basePath: '/carol', proxyAuth: { header: 'x-bs-user', user: 'ak-uid-carol' }, listen: [{ host: lan, port: 0 }] });
    try {
      const r = await fetch(`${other.base}/api/auth/proxy`, { method: 'POST', headers: { Origin: other.origin, 'x-bs-user': 'ak-uid-carol' } });
      assert.equal(r.status, 403);
      assert.equal(r.headers.get('set-cookie'), null);
    } finally {
      await other.close();
    }
    // 그 주소를 BRAINSTORM_TRUSTED_PROXIES 에 넣으면 믿는다
    const trusted = await setup({ basePath: '/carol', proxyAuth: { header: 'x-bs-user', user: 'ak-uid-carol' }, listen: [{ host: lan, port: 0 }], trustedProxies: [lan] });
    try {
      const r = await fetch(`${trusted.base}/api/auth/proxy`, { method: 'POST', headers: { Origin: trusted.origin, 'x-bs-user': 'ak-uid-carol' } });
      assert.equal(r.status, 200);
    } finally {
      await trusted.close();
    }
  });
});

describe('서비스 워커 — 인스턴스마다 캐시 이름·셸이 따로 · 남의 캐시를 안 지운다', () => {
  function runSw(scope: string, existing: string[]) {
    const deleted: string[] = [];
    const handlers: Record<string, (e: any) => void> = {};
    const sandbox: any = {
      URL,
      self: { registration: { scope }, addEventListener: (n: string, f: any) => (handlers[n] = f), skipWaiting: () => {}, clients: { claim: () => {} } },
      caches: { keys: async () => existing, delete: async (k: string) => deleted.push(k), open: async () => ({ addAll: async () => {}, put: async () => {} }) },
      location: new URL(scope),
      fetch: async () => ({ ok: true }),
    };
    sandbox.addEventListener = sandbox.self.addEventListener;
    vm.runInNewContext(fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8') + '\n;globalThis.__x = { CACHE, SHELL };', sandbox);
    return { ...sandbox.__x, deleted, handlers };
  }
  const SW_VER = /const VER = '([^']+)'/.exec(fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8'))![1];
  test('scope /alice/ → 캐시 이름에 @/alice · 셸 주소 모두 /alice/ 아래 · 옛 /alice 캐시만 지움', async () => {
    // 지금 판 이름은 sw.js 에서 읽는다(판을 올릴 때마다 시험을 고치지 않게)
    const all = ['brainstorm-shell-v1', 'brainstorm-shell-v1@/alice', `${SW_VER}@/bob`, `${SW_VER}@/alice`, 'other-cache'];
    const a = runSw('https://bs.example/alice/', all);
    assert.equal(a.CACHE, `${SW_VER}@/alice`);
    for (const p of a.SHELL) assert.ok(p.startsWith('/alice/'), p);
    let wait: Promise<unknown> = Promise.resolve();
    a.handlers.activate({ waitUntil: (p: Promise<unknown>) => (wait = p) });
    await wait;
    assert.deepEqual(a.deleted, ['brainstorm-shell-v1@/alice']);
  });
  test('scope / (지금 운영) → 이름 그대로 brainstorm-shell-vNN · 접두 붙은 캐시는 안 지움', async () => {
    const r = runSw('https://bs.example/', ['brainstorm-shell-v1', `${SW_VER}@/alice`, SW_VER]);
    assert.match(r.CACHE, /^brainstorm-shell-v\d+$/);
    assert.equal(r.SHELL[0], '/');
    let wait: Promise<unknown> = Promise.resolve();
    r.handlers.activate({ waitUntil: (p: Promise<unknown>) => (wait = p) });
    await wait;
    assert.deepEqual(r.deleted, ['brainstorm-shell-v1']);
  });
});

describe('화면 — 브라우저 저장소 키·주소가 인스턴스마다 따로', () => {
  let alice: Ctx;
  let root: Ctx;
  before(async () => {
    alice = await setup({ basePath: '/alice' });
    root = await setup();
  });
  after(async () => {
    await alice.close();
    await root.close();
  });
  async function boot(ctx: Ctx) {
    const jsdomName = 'jsdom'; // 형 선언이 없는 개발 의존성 — 이름을 값으로 넘겨 tsc 가 따지지 않게
    const { JSDOM } = (await import(jsdomName)) as any;
    const html = (await (await fetch(`${ctx.base}/`)).text()).replace(/<script[^>]*><\/script>/g, '');
    const dom = new JSDOM(html, { url: `${ctx.base}/`, runScripts: 'outside-only' });
    const w = dom.window;
    w.eval((await (await fetch(`${ctx.base}/i18n-dict.js`)).text()) + '\n' + fs.readFileSync(path.join(PUBLIC, 'i18n.js'), 'utf8') + '\nwindow.__b = { BS_BASE, k: bsKey("bs.lang") };');
    return w;
  }
  test('/alice: BS_BASE=/alice · 키 /alice|bs.lang — 접두 없는 인스턴스는 키 그대로', async () => {
    const a = await boot(alice);
    assert.equal(a.__b.BS_BASE, '/alice');
    assert.equal(a.__b.k, '/alice|bs.lang');
    const r = await boot(root);
    assert.equal(r.__b.BS_BASE, '');
    assert.equal(r.__b.k, 'bs.lang');
  });
  test('화면 코드에 접두 없이 나가는 주소가 없다(fetch·WebSocket·첨부·모듈·서비스 워커는 BS_BASE 를 거친다)', () => {
    for (const f of ['app.js', 'runs.js', 'admin.js', 'claims.js', 'questions.js', 'i18n.js']) {
      const s = fs.readFileSync(path.join(PUBLIC, f), 'utf8');
      // fetch 는 api() 한 곳뿐
      assert.equal((s.match(/\bfetch\(/g) ?? []).length, f === 'app.js' ? 1 : 0, `${f} fetch`);
      assert.doesNotMatch(s, /(?<!BS_BASE\}|\$\{BS_BASE\})['"`]\/api\/attachments/, `${f} 첨부`);
      // localStorage·sessionStorage 를 직접 부르는 곳은 bsKey 를 거친다
      for (const m of s.matchAll(/(?:local|session)Storage\.(?:get|set|remove)Item\(([^,)]+)/g)) assert.match(m[1], /^bsKey\(|^key$/, `${f}: ${m[0]}`);
    }
  });
});
