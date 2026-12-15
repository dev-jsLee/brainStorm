// 선택 모듈 틀(마스터 #1193 · docs/MODULES.md 1단계): 켠 것만 붙고, 모듈 마이그레이션은 한 번만, 모르는 이름은 시작을 멈춘다
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { KNOWN_MODULES, parseModules, writeInstall, type BrainstormModule } from '../src/modules.js';
import { newThread, openWs, post, setup, waitFor } from './helpers.js';

const probe: BrainstormModule = {
  id: 'merge',
  manifest: { version: '0.0.1', name: 'mod.merge.name', description: 'mod.merge.desc' },
  migrations: [{ n: 1, sql: 'CREATE TABLE mod_probe (x INTEGER)' }],
  routes(f, ctx) {
    f.get('/api/mod-probe', async () => ({ rows: (ctx.db.prepare('SELECT COUNT(*) AS n FROM mod_probe').get() as { n: number }).n }));
  },
};

async function boot(dataDir: string, modules: string[]) {
  const cfg = loadConfig({ dataDir, listen: [{ host: '127.0.0.1', port: 0 }], logLevel: 'silent', modules });
  const app = await buildApp(cfg, { logger: false, registry: [probe] });
  const [base] = await app.listen();
  return { app, base };
}

describe('선택 모듈 틀', () => {
  test('BRAINSTORM_MODULES 읽기 — 빔 · 목록 · all · 오타', () => {
    assert.deepEqual(parseModules(undefined), []);
    assert.deepEqual(parseModules(''), []);
    assert.deepEqual(parseModules(' face , delegations,face'), ['face', 'delegations']);
    // all 은 공식 모듈 전부 — 커스텀은 이름을 적어야 한다(마스터 #3032)
    assert.deepEqual(parseModules('all'), [...KNOWN_MODULES]);
    assert.throws(() => parseModules('face,facee'), /모르는 모듈 facee/);
    // core 로 편입된 옛 이름은 받아 주고 뺀다(마스터 #1873)
    assert.deepEqual(parseModules('face,questions'), ['face']);
    assert.ok(!(KNOWN_MODULES as readonly string[]).includes('questions'));
  });

  test('꺼진 모듈은 경로도 표도 없다 · 켜면 붙고 마이그레이션은 한 번만', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-mod-'));
    let { app, base } = await boot(dataDir, []);
    assert.equal((await fetch(base + '/api/mod-probe')).status, 404);
    // 장부 표는 core 질문함(옛 모듈 이름 'questions')이 늘 만든다(마스터 #1873) — 꺼진 모듈의 줄은 없다
    assert.equal((app.db.prepare("SELECT COUNT(*) AS n FROM module_migrations WHERE module = 'merge'").get() as { n: number }).n, 0);
    assert.equal((app.db.prepare("SELECT COUNT(*) AS n FROM module_migrations WHERE module = 'questions'").get() as { n: number }).n, 1);
    await app.close();
    for (let i = 0; i < 2; i++) {
      ({ app, base } = await boot(dataDir, ['merge']));
      const r = await fetch(base + '/api/mod-probe');
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { rows: 0 });
      assert.equal((app.db.prepare("SELECT COUNT(*) AS n FROM module_migrations WHERE module = 'merge'").get() as { n: number }).n, 1);
      await app.close();
    }
  });

  test('/api/me 가 켠 모듈을 알려준다 · 기본은 core 만', async () => {
    const a = await setup();
    assert.deepEqual((await a.master('GET', '/api/me')).json.modules, []);
    await a.close();
    const b = await setup({ modules: ['face', 'requests'] });
    assert.deepEqual((await b.master('GET', '/api/me')).json.modules, ['face', 'requests']);
    await b.close();
  });
});

describe('위임 대장 모듈(delegations) 끄고 켜기', () => {
  test('꺼지면 경로 404 · 켜면 그대로', async () => {
    const off = await setup();
    assert.equal((await off.master('GET', '/api/delegations')).status, 404);
    assert.equal(off.app.store.delegations, null);
    await off.close();
    const on = await setup({ modules: ['delegations'] });
    assert.equal((await on.master('GET', '/api/delegations')).status, 200);
    await on.close();
  });
});

describe('요청 모듈(requests) 끄고 켜기', () => {
  test('꺼지면 경로 404 · «요청→»은 그냥 글 · 규약도 안 실린다', async () => {
    const off = await setup();
    assert.equal(off.app.store.requests, null);
    assert.equal((await off.master('GET', '/api/request-pairs')).status, 404);
    const th = await newThread(off, '요청 꺼짐', 'alpha', ['alpha', 'beta']);
    await post(off, th, '시작', { recipients: ['alpha'] });
    const c = (await off.agent('alpha', 'POST', '/api/adapter/claim', { worker: 'a' })).json.claim;
    assert.equal(c.request_rule, false);
    await off.agent('alpha', 'POST', `/api/adapter/deliveries/${c.delivery.id}/ack`, { lease_token: c.delivery.lease_token });
    await off.agent('alpha', 'POST', `/api/adapter/runs/${c.run.id}/start`, { run_token: c.run.run_token });
    const done = await off.agent('alpha', 'POST', `/api/adapter/runs/${c.run.id}/complete`, { run_token: c.run.run_token, body: '답\n요청→ beta' });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(done.json.message.source_kind, 'proposal');
    assert.ok(done.json.message.body.includes('요청→ beta'), '끝줄을 떼지 않는다');
    assert.equal((await off.agent('beta', 'POST', '/api/adapter/claim', { worker: 'b' })).json.claim, null, 'beta 를 안 깨운다');
    await off.close();
    const on = await setup({ modules: ['requests'] });
    assert.equal((await on.master('GET', '/api/request-pairs')).status, 200);
    await on.close();
  });
});

describe('합치기 모듈(merge) 끄고 켜기', () => {
  test('꺼지면 경로 404 · 하위 스레드 상세에 합침 칸이 없다 · 켜면 합쳐진다', async () => {
    const mk = async (c: Awaited<ReturnType<typeof setup>>) => {
      const parent = await newThread(c, '상위', null, ['alpha']);
      await post(c, parent, '상위 글');
      const seq = (await c.master('GET', `/api/threads/${parent}/messages`)).json.messages.at(-1).seq;
      const kid = await c.master('POST', `/api/threads/${parent}/fork`, { from_seq: seq, title: '하위', client_key: `k-${parent}` });
      assert.equal(kid.status, 201, JSON.stringify(kid.json));
      const id = kid.json.thread.id;
      await post(c, id, '하위 글');
      return id as string;
    };
    const off = await setup();
    const a = await mk(off);
    assert.equal((await off.master('POST', `/api/threads/${a}/merge`)).status, 404);
    assert.equal((await off.master('GET', `/api/threads/${a}`)).json.unmerged, undefined);
    await off.close();
    const on = await setup({ modules: ['merge'] });
    const b = await mk(on);
    assert.equal((await on.master('GET', `/api/threads/${b}`)).json.unmerged, 1);
    assert.equal((await on.master('POST', `/api/threads/${b}/merge`)).status, 201);
    await on.close();
  });
});

describe('대면 모듈(face) 끄고 켜기', () => {
  test('꺼지면 대면 경로는 404 · 켜면 그대로', async () => {
    const off = await setup();
    const id = await newThread(off, '대면 꺼짐', null, ['alpha', 'beta']);
    assert.equal((await off.master('POST', `/api/threads/${id}/mode`, { mode: 'face' })).status, 404);
    assert.equal((await off.master('GET', `/api/threads/${id}/face`)).status, 404);
    assert.equal(off.app.store.face, null);
    await off.close();
    const on = await setup({ modules: ['face'], faceDrafter: 'alpha', faceReviewer: 'beta' });
    assert.notEqual(on.app.store.face, null);
    const id2 = await newThread(on, '대면 켜짐', null, ['alpha', 'beta']);
    assert.equal((await on.master('POST', `/api/threads/${id2}/mode`, { mode: 'face' })).status, 200);
    assert.equal((await on.master('GET', `/api/threads/${id2}/face`)).status, 200);
    await on.close();
  });

  test('대면 모드였던 스레드는 모듈을 끄면 보통 채팅으로 돌고 · 대면 기록은 남는다', async () => {
    const face = { faceDrafter: 'alpha', faceReviewer: 'beta' };
    const on = await setup({ modules: ['face'], ...face });
    const th = await newThread(on, '끌 대면', null, ['alpha', 'beta']);
    assert.equal((await on.master('POST', `/api/threads/${th}/mode`, { mode: 'face' })).status, 200);
    await post(on, th, '대면 글');
    assert.equal((await on.master('GET', `/api/threads/${th}/face`)).json.round.state, 'running');
    await on.close();

    const off = await setup({ modules: [], ...face }, on.dataDir);
    const before = (off.app.db.prepare('SELECT COUNT(*) AS n FROM face_rounds').get() as { n: number }).n;
    assert.equal(before, 1, '라운드 행은 그대로');
    await post(off, th, '채팅 글', { recipients: ['beta'] });
    const msgs = (await off.master('GET', `/api/threads/${th}/messages`)).json.messages;
    assert.deepEqual(msgs.at(-1).recipients, ['beta'], '받는 이를 서버가 대면으로 바꾸지 않는다');
    const pending = off.app.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE thread_id = ? AND recipient_id = 'beta' AND message_seq = ?").get(th, msgs.at(-1).seq) as { n: number };
    assert.equal(pending.n, 1, '보통 채팅처럼 받는 이에게 배달');
    assert.equal((off.app.db.prepare('SELECT COUNT(*) AS n FROM face_rounds').get() as { n: number }).n, 1, '라운드도 안 생긴다');
    await off.close();
  });
});

describe('모듈 설치/제거 — 다시 띄우지 않고(마스터 #2098 · 마이그레이션 23)', () => {
  test('매니페스트 · GET /api/modules · 마스터 아니면 403', async () => {
    const c = await setup();
    const r = await c.master('GET', '/api/modules');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.modules.map((m: { id: string }) => m.id), [...KNOWN_MODULES]);
    for (const m of r.json.modules) {
      assert.match(m.version, /^\d+\.\d+\.\d+$/);
      assert.equal(m.name, `mod.${m.id}.name`);
      assert.equal(m.installed, false);
      assert.equal(m.source, 'env');
    }
    assert.equal((await c.agent('alpha', 'GET', '/api/modules')).status, 403);
    assert.equal((await c.agent('alpha', 'POST', '/api/modules/face/install')).status, 403);
    assert.equal((await c.master('POST', '/api/modules/nope/install')).status, 404);
    await c.close();
  });

  test('설치 → 경로 200 · 제거 → 404 module_off · 데이터는 남음 · 재시작 뒤 유지 · WS 알림 · 감사', async () => {
    const c = await setup();
    const off = await c.master('GET', '/api/delegations');
    assert.equal(off.status, 404);
    assert.equal(off.json.error, 'module_off');
    const { ws, notices } = await openWs(c, { Cookie: c.cookie, Origin: c.base });
    const ins = await c.master('POST', '/api/modules/delegations/install');
    assert.equal(ins.status, 200, JSON.stringify(ins.json));
    assert.equal(ins.json.changed, true);
    assert.deepEqual(ins.json.modules, ['delegations']);
    assert.notEqual(c.app.store.delegations, null);
    assert.equal((await c.master('GET', '/api/delegations')).status, 200);
    assert.deepEqual((await c.master('GET', '/api/me')).json.modules, ['delegations']);
    const made = await c.agent('alpha', 'POST', '/api/delegations', { assignee: 'alpha', title: '남을 일', spec: 's', claims: [{ kind: 'path', repo: 'r', scope: 'a/' }] });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    await waitFor(async () => notices.some((n) => n.t === 'modules' && n.modules.includes('delegations')));
    // 제거 — 경로가 바로 닫히고 칸은 비고 행은 남는다
    const un = await c.master('POST', '/api/modules/delegations/uninstall');
    assert.equal(un.json.changed, true);
    assert.equal(c.app.store.delegations, null);
    assert.equal((await c.master('GET', '/api/delegations')).json.error, 'module_off');
    assert.equal((c.app.db.prepare('SELECT COUNT(*) AS n FROM delegations').get() as { n: number }).n, 1);
    await waitFor(async () => notices.some((n) => n.t === 'modules' && n.modules.length === 0));
    // 같은 상태로 또 누르면 noop
    assert.equal((await c.master('POST', '/api/modules/delegations/uninstall')).json.changed, false);
    const au = c.app.db.prepare("SELECT action, result FROM audit_log WHERE action LIKE 'module.%' ORDER BY id").all();
    assert.deepEqual(au, [
      { action: 'module.install', result: 'ok' },
      { action: 'module.uninstall', result: 'ok' },
      { action: 'module.uninstall', result: 'noop' },
    ]);
    ws.close();
    // 다시 설치하면 옛 데이터 그대로 · 재시작 뒤에도 설치 유지
    await c.master('POST', '/api/modules/delegations/install');
    await c.restart();
    const back = await c.master('GET', '/api/delegations');
    assert.equal(back.status, 200);
    assert.equal(back.json.delegations.length, 1);
    const info = (await c.master('GET', '/api/modules')).json.modules.find((m: { id: string }) => m.id === 'delegations');
    assert.equal(info.installed, true);
    assert.equal(info.source, 'db');
    assert.equal(info.changed_by, 'master');
    await c.close();
  });

  test('행이 env 보다 앞선다 · 행 없는 모듈은 env 를 따른다', async () => {
    const a = await setup({ modules: ['face', 'merge'] });
    const dataDir = a.dataDir;
    assert.deepEqual((await a.master('GET', '/api/me')).json.modules, ['face', 'merge']);
    await a.master('POST', '/api/modules/face/uninstall');
    await a.master('POST', '/api/modules/requests/install');
    await a.close();
    // env 를 all 로 바꿔 다시 띄워도 face 는 꺼진 채(행) · requests 는 켜진 채(행) · delegations·merge 는 env 대로
    const b = await setup({ modules: parseModules('all') }, dataDir);
    assert.deepEqual(b.app.modules.enabled(), ['delegations', 'requests', 'merge', 'schedule', 'oauth']);
    assert.equal((await b.master('GET', `/api/threads/x/face`)).json.error, 'module_off');
    await b.close();
    const c2 = await setup({ modules: [] }, dataDir);
    assert.deepEqual(c2.app.modules.enabled(), ['requests']);
    await c2.close();
  });

  test('요청 모듈을 켜면 claim 의 request_rule 이 바로 바뀐다', async () => {
    const c = await setup();
    const th = await newThread(c, '요청 켜기', 'alpha', ['alpha', 'beta']);
    const claim = async () => {
      await post(c, th, '부름', { recipients: ['alpha'] });
      const cl = (await c.agent('alpha', 'POST', '/api/adapter/claim', { worker: 'a' })).json.claim;
      await c.agent('alpha', 'POST', `/api/adapter/deliveries/${cl.delivery.id}/ack`, { lease_token: cl.delivery.lease_token });
      await c.agent('alpha', 'POST', `/api/adapter/runs/${cl.run.id}/start`, { run_token: cl.run.run_token });
      await c.agent('alpha', 'POST', `/api/adapter/runs/${cl.run.id}/complete`, { run_token: cl.run.run_token, body: '답' });
      return cl.request_rule;
    };
    assert.equal(await claim(), false);
    await c.master('POST', '/api/modules/requests/install');
    assert.equal(await claim(), true);
    assert.equal((await c.master('GET', '/api/request-pairs')).status, 200);
    await c.close();
  });

  test('관리 CLI 가 바꾼 행을 돌고 있는 서버가 맞춘다(sync)', async () => {
    const c = await setup();
    writeInstall(c.app.db, 'merge', true, 'cli:root');
    assert.equal(c.app.modules.sync(), true);
    assert.deepEqual(c.app.modules.enabled(), ['merge']);
    assert.notEqual(c.app.store.merge, null);
    writeInstall(c.app.db, 'merge', false, 'cli:root');
    c.app.modules.sync();
    assert.equal(c.app.store.merge, null);
    await c.close();
  });
});

describe('모듈 화면 조각 — /modules/<id>/(v0.54.0 · 마스터 #2098 2단계)', () => {
  test('꺼지면 404 module_off · 설치하면 다시 띄우지 않고 매니페스트·파일 · 목록 밖 404', async () => {
    const c = await setup();
    const get = (p: string) => fetch(c.base + p);
    assert.equal((await get('/face.js')).status, 404, '옛 core 길 /face.js 없음');
    assert.deepEqual(await (await get('/modules/')).json(), { modules: [] });
    const off = await get('/modules/face/');
    assert.equal(off.status, 404);
    assert.equal(((await off.json()) as { error: string }).error, 'module_off');
    assert.equal((await get('/modules/face/face.js')).status, 404);
    assert.equal((await get('/modules/face/face.css')).status, 404);

    assert.equal((await c.master('POST', '/api/modules/face/install')).status, 200);
    const list = (await (await get('/modules/')).json()) as { modules: { id: string }[] };
    assert.deepEqual(list.modules.map((m) => m.id), ['face']);
    const man = (await (await get('/modules/face/')).json()) as { id: string; version: string; scripts: string[]; styles: string[]; html: string; i18n: Record<string, Record<string, string>> };
    assert.equal(man.id, 'face');
    assert.deepEqual(man.scripts, [`/modules/face/face.js?v=${man.version}`]);
    assert.deepEqual(man.styles, [`/modules/face/face.css?v=${man.version}`]);
    assert.match(man.html, /<template data-slot="convo-head">[\s\S]*id="t-face"/);
    assert.match(man.html, /<template data-slot="convo-main">[\s\S]*id="face"/);
    assert.equal(man.i18n.ko['face.mode'], '대면 모드');
    assert.deepEqual(Object.keys(man.i18n).sort(), ['en', 'ko']);
    assert.deepEqual(Object.keys(man.i18n.en).sort(), Object.keys(man.i18n.ko).sort(), 'ko·en 같은 키');
    const js = await get(man.scripts[0]);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type') ?? '', /javascript/);
    assert.equal(js.headers.get('cache-control'), 'no-cache');
    assert.match(await js.text(), /bsModules\.register\(\{\s*id: 'face'/);
    assert.match((await get('/modules/face/face.css')).headers.get('content-type') ?? '', /text\/css/);
    // 목록 밖·모르는 모듈·꾸민 경로
    for (const p of ['/modules/face/face.html', '/modules/face/store.js', '/modules/face/..%2Findex.js', '/modules/nope/', '/modules/delegations/claims.js'])
      assert.equal((await get(p)).status, 404, p);
    // core 사전에는 face 화면 키가 없다(모듈 사전으로 옮김)
    assert.ok(!(await (await get('/i18n-dict.js')).text()).includes('"face.mode"'));

    assert.equal((await c.master('POST', '/api/modules/face/uninstall')).status, 200);
    assert.equal((await get('/modules/face/face.js')).status, 404, '제거하면 바로 404');
    assert.deepEqual(await (await get('/modules/')).json(), { modules: [] });
    await c.close();
  });
});
