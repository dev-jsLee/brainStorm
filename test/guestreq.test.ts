// 손님 요청함 모듈(guestreq · 마스터 #3030) — 손님 bs 의 request_host 요청을 운영자 bs 에 모아 마스터가 보고 답한다.
//   올리기·알림 번호는 에이전트만 · 읽기는 마스터·에이전트 · 답은 마스터·에이전트 · 자동 번호 GR-001 · 같은 id 409 ·
//   길이 제한 · 거르기 · WS 알림 · 감사 · 모듈 꺼짐 404 · 커스텀(public · 마스터 #3032) — 허용 목록이 있어야 보이고 all 에 안 들어감
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { CUSTOM_REGISTRY, KNOWN_MODULES, parseModules } from '../src/modules.js';
import { openWs, setup, waitFor, type Ctx } from './helpers.js';

const base = { guest: 'zfoto12', agent: 'zfoto12-nabi', kind: 'permission', title: '서브도메인 요청', detail: '<b>jp</b> 서브도메인', owner_request: '쇼핑몰 만들고 싶어' };

describe('손님 요청함', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await setup({ modules: ['guestreq'], customModules: ['guestreq'] });
  });
  after(() => ctx.close());

  test('에이전트가 올리면 자동 번호 GR-001 · 기본 상태 접수 · 마스터 POST 는 403 agents_only', async () => {
    const m = await ctx.master('POST', '/api/guest-requests', base);
    assert.equal(m.status, 403);
    assert.equal(m.json.error, 'agents_only');
    const r = await ctx.agent('alpha', 'POST', '/api/guest-requests', base);
    assert.equal(r.status, 201);
    assert.equal(r.json.request.id, 'GR-001');
    assert.equal(r.json.request.status, '접수');
    assert.equal(r.json.request.detail, '<b>jp</b> 서브도메인'); // 그대로 저장 — 화면이 textContent 로 넣는다
    assert.equal(r.json.request.notify_seq, null);
    const r2 = await ctx.agent('alpha', 'POST', '/api/guest-requests', { ...base, guest: 'minstepha93', kind: 'feature', title: '둘째' });
    assert.equal(r2.json.request.id, 'GR-002');
  });

  test('가져오기: id·created_at·status·answer·알림 번호를 받고 · 같은 id 는 409 · 다음 자동 번호는 그 뒤', async () => {
    const imp = { ...base, id: 'GR-010', created_at: Date.parse('2026-12-13T15:38:50+09:00'), status: '완료', answer: '승인', notify_thread_id: 'th_x', notify_seq: 3021 };
    const r = await ctx.agent('beta', 'POST', '/api/guest-requests', imp);
    assert.equal(r.status, 201);
    assert.equal(r.json.request.created_at, imp.created_at);
    assert.equal(r.json.request.status, '완료');
    assert.equal(r.json.request.notify_seq, 3021);
    const dup = await ctx.agent('beta', 'POST', '/api/guest-requests', imp);
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error, 'duplicate');
    assert.equal((await ctx.agent('alpha', 'POST', '/api/guest-requests', { ...base, title: '셋째' })).json.request.id, 'GR-011');
  });

  test('검사: 길이 제한 413 · 빠진 칸·모르는 종류·상태·id 꼴 400', async () => {
    const bad = async (b: object) => (await ctx.agent('alpha', 'POST', '/api/guest-requests', b)).status;
    assert.equal(await bad({ ...base, title: 'x'.repeat(121) }), 413);
    assert.equal(await bad({ ...base, detail: 'x'.repeat(4001) }), 413);
    assert.equal(await bad({ ...base, owner_request: 'x'.repeat(1001) }), 413);
    assert.equal(await bad({ ...base, title: 'x'.repeat(120) }), 201);
    assert.equal(await bad({ ...base, guest: undefined }), 400);
    assert.equal(await bad({ ...base, detail: '  ' }), 400);
    assert.equal(await bad({ ...base, kind: 'wish' }), 400);
    assert.equal(await bad({ ...base, status: 'open' }), 400);
    assert.equal(await bad({ ...base, id: 'X-1' }), 400);
  });

  test('목록·거르기·하나 읽기 — 마스터와 에이전트 모두 · 접수/보류 수', async () => {
    const all = await ctx.master('GET', '/api/guest-requests');
    assert.equal(all.status, 200);
    assert.ok(all.json.requests.length >= 4);
    assert.equal(all.json.requests[0].id === 'GR-010', false); // 최근 것부터(가져온 GR-010 은 옛 시각)
    assert.deepEqual(all.json.guests, ['minstepha93', 'zfoto12']);
    const open = await ctx.agent('alpha', 'GET', '/api/guest-requests?status=open');
    assert.ok(open.json.requests.every((r: any) => r.status === '접수' || r.status === '보류'));
    assert.equal(open.json.open, open.json.requests.length);
    const g = await ctx.master('GET', '/api/guest-requests?guest=minstepha93');
    assert.deepEqual(g.json.requests.map((r: any) => r.id), ['GR-002']);
    const done = await ctx.master('GET', '/api/guest-requests?status=%EC%99%84%EB%A3%8C');
    assert.deepEqual(done.json.requests.map((r: any) => r.id), ['GR-010']);
    assert.equal((await ctx.master('GET', '/api/guest-requests?status=nope')).status, 400);
    assert.equal((await ctx.master('GET', '/api/guest-requests/GR-001')).json.request.title, '서브도메인 요청');
    assert.equal((await ctx.agent('beta', 'GET', '/api/guest-requests/GR-404')).status, 404);
  });

  test('답 — 마스터·에이전트 · answered_at/by · 감사 guestreq.answer · WS 알림', async () => {
    const ws = await openWs(ctx, { Cookie: ctx.cookie, Origin: ctx.origin });
    try {
      const r = await ctx.master('POST', '/api/guest-requests/GR-001/answer', { status: '승인', answer: 'jp 할당함' });
      assert.equal(r.status, 200);
      assert.equal(r.json.request.status, '승인');
      assert.equal(r.json.request.answer, 'jp 할당함');
      assert.equal(r.json.request.answered_by, 'master');
      assert.ok(r.json.request.answered_at > 0);
      await waitFor(async () => ws.notices.some((n) => n.t === 'guestreq' && n.id === 'GR-001' && n.status === '승인'));
      const a = await ctx.agent('alpha', 'POST', '/api/guest-requests/GR-001/answer', { status: '완료' });
      assert.equal(a.json.request.status, '완료');
      assert.equal(a.json.request.answer, 'jp 할당함'); // answer 를 안 주면 앞 답을 둔다
      assert.equal(a.json.request.answered_by, 'alpha');
      assert.equal((await ctx.master('POST', '/api/guest-requests/GR-001/answer', { status: '없음' })).status, 400);
      assert.equal((await ctx.master('POST', '/api/guest-requests/GR-999/answer', { status: '승인' })).status, 404);
      const rows = ctx.app.store.db.prepare("SELECT actor_id, result FROM audit_log WHERE action = 'guestreq.answer' AND target_id = 'GR-001' ORDER BY id").all() as any[];
      assert.deepEqual(rows.map((x) => [x.actor_id, x.result]), [['master', 'ok'], ['alpha', 'ok']]);
    } finally {
      ws.ws.close();
    }
  });

  test('알림 글 번호 — PATCH /notify 는 에이전트만', async () => {
    assert.equal((await ctx.master('PATCH', '/api/guest-requests/GR-002/notify', { thread_id: 'th_room', seq: 42 })).status, 403);
    const r = await ctx.agent('alpha', 'PATCH', '/api/guest-requests/GR-002/notify', { thread_id: 'th_room', seq: 42 });
    assert.equal(r.status, 200);
    assert.equal(r.json.request.notify_seq, 42);
    assert.equal(r.json.request.notify_thread_id, 'th_room');
    assert.equal((await ctx.agent('alpha', 'PATCH', '/api/guest-requests/GR-002/notify', {})).status, 400);
  });

  test('꺼지면 404 module_off · 데이터는 남고 다시 켜면 그대로 · 화면 조각도 따라감', async () => {
    assert.equal((await fetch(ctx.base + '/modules/guestreq/')).status, 200);
    assert.equal((await ctx.master('POST', '/api/modules/guestreq/uninstall')).status, 200);
    const off = await ctx.master('GET', '/api/guest-requests');
    assert.equal(off.status, 404);
    assert.equal(off.json.error, 'module_off');
    assert.equal((await ctx.agent('alpha', 'POST', '/api/guest-requests', base)).status, 404);
    assert.equal((await fetch(ctx.base + '/modules/guestreq/guestreq.js')).status, 404);
    assert.equal((await ctx.master('POST', '/api/modules/guestreq/install')).status, 200);
    assert.equal((await ctx.master('GET', '/api/guest-requests/GR-010')).json.request.status, '완료');
  });
});

describe('손님 요청함 — 설치 범위', () => {
  test('커스텀(public) · BRAINSTORM_MODULES=all 에 안 들어간다 · 이름을 적으면 들어간다', () => {
    assert.ok(!(KNOWN_MODULES as readonly string[]).includes('guestreq'));
    const m = CUSTOM_REGISTRY.find((x) => x.id === 'guestreq')!;
    assert.equal(m.manifest.kind, 'custom');
    assert.equal(m.manifest.visibility, 'public');
    assert.ok(!parseModules('all').includes('guestreq'));
    assert.deepEqual(parseModules('all'), [...KNOWN_MODULES]);
    assert.deepEqual(parseModules('all,guestreq'), [...KNOWN_MODULES, 'guestreq']);
    assert.deepEqual(parseModules('guestreq'), ['guestreq']);
    assert.throws(() => parseModules('all,nope'), /모르는 모듈 nope/);
  });

  test('허용 목록이 비면 경로도 카드도 없다(404) · 허용하면 꺼진 채 보이고 관리 화면 설치로 붙는다', async () => {
    const hidden = await setup({ modules: ['guestreq'] });
    try {
      assert.equal((await hidden.master('GET', '/api/guest-requests')).status, 404);
      assert.ok(!(await hidden.master('GET', '/api/modules')).json.modules.some((m: any) => m.id === 'guestreq'));
      assert.equal((await hidden.master('POST', '/api/modules/guestreq/install')).json.error, 'unknown_module');
    } finally {
      await hidden.close();
    }
    const c = await setup({ customModules: ['guestreq'] });
    try {
      assert.equal((await c.master('GET', '/api/guest-requests')).json.error, 'module_off');
      const card = (await c.master('GET', '/api/modules')).json.modules.find((m: any) => m.id === 'guestreq');
      assert.equal(card.installed, false);
      assert.equal(card.name, 'mod.guestreq.name');
      assert.equal(card.kind, 'custom');
      assert.equal(card.visibility, 'public');
      assert.equal(card.labels.ko.name, '손님 요청함');
      assert.equal((await c.master('POST', '/api/modules/guestreq/install')).status, 200);
      assert.equal((await c.agent('alpha', 'POST', '/api/guest-requests', base)).json.request.id, 'GR-001');
    } finally {
      await c.close();
    }
  });
});
