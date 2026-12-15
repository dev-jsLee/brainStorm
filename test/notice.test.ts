// 공지 모듈(notice · 커스텀 public · 마스터 #3032) — 운영자 bs(publish)에서 쓴 공지를 손님 bs(subscribe)가 피드로 끌어와 띄운다.
//   쓰기 권한(마스터·에이전트 · 내리기는 마스터만 · 손님 쪽 쓰기 403) · 피드 키(파일 없음 404 · 머리 없음/틀림 403) · since 증분 ·
//   내림·만료 반영 · 끌어오기(진짜 운영자 bs + 가짜 피드 서버) · 읽음(참여자별) · WS 알림 · 감사
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { sameKey } from '../src/custom/notice/store.js';
import { openWs, setup, waitFor, type Ctx } from './helpers.js';

const KEY = 'notice-key-0123456789abcdef';
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-notice-key-'));
const keyFile = path.join(keyDir, 'notice.key');
fs.writeFileSync(keyFile, KEY + '\n');
const on = { customModules: ['notice'], modules: ['notice'] };
const pubEnv = { BRAINSTORM_NOTICE_KEY_FILE: keyFile };

async function feed(ctx: Ctx, since: number | string | null, key: string | null) {
  const r = await fetch(`${ctx.base}/api/notices/feed${since === null ? '' : `?since=${since}`}`, { headers: key === null ? {} : { 'X-Notice-Key': key } });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
}

describe('공지 — 운영자 bs(publish)', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await setup({ ...on, moduleEnv: pubEnv });
  });
  after(() => ctx.close());

  test('마스터가 쓰면 NT-001 · rev 1 · 작성자 · 기본 info/고정 아님/만료 없음 · 감사 notice.create · WS 알림', async () => {
    const ws = await openWs(ctx, { Cookie: ctx.cookie, Origin: ctx.origin });
    try {
      const r = await ctx.master('POST', '/api/notices', { title: '점검 안내', body: '**오늘 밤** 10시 점검' });
      assert.equal(r.status, 201);
      assert.deepEqual(
        [r.json.notice.id, r.json.notice.rev, r.json.notice.author, r.json.notice.level, r.json.notice.pinned, r.json.notice.expires_at],
        ['NT-001', 1, '마스터', 'info', false, null],
      );
      await waitFor(async () => ws.notices.some((n) => n.t === 'notices' && n.id === 'NT-001'));
      const a = ctx.app.store.db.prepare("SELECT actor_id, result FROM audit_log WHERE action = 'notice.create' AND target_id = 'NT-001'").get() as any;
      assert.deepEqual([a.actor_id, a.result], ['master', 'ok']);
    } finally {
      ws.ws.close();
    }
  });

  test('에이전트도 쓰고 고친다 · 내리기는 마스터만(에이전트 403)', async () => {
    const r = await ctx.agent('alpha', 'POST', '/api/notices', { title: '백업 끝', level: 'important', pinned: true });
    assert.equal(r.status, 201);
    assert.equal(r.json.notice.id, 'NT-002');
    assert.equal(r.json.notice.author, 'ALPHA');
    const p = await ctx.agent('alpha', 'PATCH', '/api/notices/NT-002', { body: '백업 다 끝남' });
    assert.equal(p.status, 200);
    assert.equal(p.json.notice.body, '백업 다 끝남');
    assert.equal(p.json.notice.rev, 3);
    assert.equal((await ctx.agent('alpha', 'DELETE', '/api/notices/NT-002')).status, 403);
    assert.equal((await ctx.agent('alpha', 'DELETE', '/api/notices/NT-002')).json.error, 'forbidden');
  });

  test('검사 — 제목 없음 400 · 길이 413 · level 400 · expires_at 400 · 없는 id 404', async () => {
    assert.equal((await ctx.master('POST', '/api/notices', { body: 'x' })).status, 400);
    assert.equal((await ctx.master('POST', '/api/notices', { title: 'x'.repeat(121) })).status, 413);
    assert.equal((await ctx.master('POST', '/api/notices', { title: 'x', body: 'y'.repeat(8001) })).status, 413);
    assert.equal((await ctx.master('POST', '/api/notices', { title: 'x', level: 'urgent' })).status, 400);
    assert.equal((await ctx.master('POST', '/api/notices', { title: 'x', expires_at: -5 })).status, 400);
    assert.equal((await ctx.master('POST', '/api/notices', { title: 'x', pinned: 'yes' })).status, 400);
    assert.equal((await ctx.master('PATCH', '/api/notices/NT-404', { title: 'x' })).status, 404);
  });

  test('목록 — 고정 먼저 · 안 읽은 수 · 띠(중요·고정) · 읽음은 참여자별 · 고치면 읽음이 풀린다', async () => {
    const l = (await ctx.master('GET', '/api/notices')).json;
    assert.equal(l.role, 'publish');
    assert.equal(l.feed, true);
    assert.deepEqual(l.notices.map((n: any) => n.id), ['NT-002', 'NT-001']);
    assert.equal(l.unread, 2);
    assert.deepEqual(l.banner, ['NT-002']);
    const r = (await ctx.master('POST', '/api/notices/NT-002/read')).json;
    assert.equal(r.unread, 1);
    assert.deepEqual(r.banner, []);
    assert.equal((await ctx.agent('beta', 'GET', '/api/notices')).json.unread, 2, '베타는 아직 안 읽음');
    await ctx.master('PATCH', '/api/notices/NT-002', { title: '백업 끝(고침)' });
    assert.deepEqual((await ctx.master('GET', '/api/notices')).json.banner, ['NT-002'], '제목을 고치면 다시 뜬다');
    await ctx.master('PATCH', '/api/notices/NT-002', { pinned: true });
    await ctx.master('POST', '/api/notices/read-all');
    assert.equal((await ctx.master('GET', '/api/notices')).json.unread, 0);
    assert.equal((await ctx.master('POST', '/api/notices/NT-999/read')).status, 404);
  });

  test('피드 — 키 머리 없음/틀림 403 · 맞으면 rev 순 · since 증분 · 내림(deleted_at)·만료도 실림', async () => {
    assert.equal((await feed(ctx, 0, null)).status, 403);
    assert.equal((await feed(ctx, 0, 'wrong')).json.error, 'bad_notice_key');
    assert.equal((await feed(ctx, 0, KEY + 'x')).status, 403);
    assert.equal((await feed(ctx, 'abc', KEY)).status, 400);
    const all = await feed(ctx, null, KEY);
    assert.equal(all.status, 200);
    const revs = all.json.notices.map((n: any) => n.rev);
    assert.deepEqual(revs, [...revs].sort((a, b) => a - b));
    assert.equal(all.json.rev, revs.at(-1));
    assert.equal(new Set(all.json.notices.map((n: any) => n.id)).size, 2, '한 공지는 마지막 rev 한 줄');
    const top = all.json.rev;
    assert.deepEqual((await feed(ctx, top, KEY)).json, { notices: [], rev: top, more: false });
    const past = Date.now() - 60_000;
    await ctx.master('POST', '/api/notices', { title: '지난 행사', expires_at: past });
    assert.equal((await ctx.master('DELETE', '/api/notices/NT-001')).status, 200);
    const inc = await feed(ctx, top, KEY);
    assert.deepEqual(inc.json.notices.map((n: any) => [n.id, n.deleted_at !== null, n.expires_at]), [['NT-003', false, past], ['NT-001', true, null]]);
    // 운영자 목록: 내린 것 빠짐 · 만료는 표시해서 남김
    const l = (await ctx.master('GET', '/api/notices')).json.notices;
    assert.deepEqual(l.map((n: any) => [n.id, n.expired]), [['NT-002', false], ['NT-003', true]]);
    assert.equal((await ctx.master('PATCH', '/api/notices/NT-001', { title: 'x' })).json.error, 'notice_deleted');
    const d = ctx.app.store.db.prepare("SELECT actor_id FROM audit_log WHERE action = 'notice.delete' AND target_id = 'NT-001'").get() as any;
    assert.equal(d.actor_id, 'master');
  });

  test('키 비교는 상수 시간 함수 — 길이 달라도 false', () => {
    assert.equal(sameKey('abc', 'abc'), true);
    assert.equal(sameKey('abc', 'abcd'), false);
    assert.equal(sameKey('', 'a'), false);
  });
});

describe('공지 — 피드가 꺼진 경우', () => {
  test('키 파일이 없으면 피드 404 notice_feed_off · 목록 feed:false', async () => {
    const c = await setup({ ...on, moduleEnv: { BRAINSTORM_NOTICE_KEY_FILE: path.join(keyDir, 'none.key') } });
    try {
      const f = await feed(c, 0, KEY);
      assert.equal(f.status, 404);
      assert.equal(f.json.error, 'notice_feed_off');
      assert.equal((await c.master('GET', '/api/notices')).json.feed, false);
    } finally {
      await c.close();
    }
  });

  test('모듈이 꺼지면 경로 404 module_off · 다시 켜면 공지가 그대로', async () => {
    const c = await setup({ ...on, moduleEnv: pubEnv });
    try {
      await c.master('POST', '/api/notices', { title: '남는다' });
      assert.equal((await c.master('POST', '/api/modules/notice/uninstall')).status, 200);
      assert.equal((await c.master('GET', '/api/notices')).json.error, 'module_off');
      assert.equal((await feed(c, 0, KEY)).status, 404);
      assert.equal((await fetch(c.base + '/modules/notice/notice.js')).status, 404);
      assert.equal((await c.master('POST', '/api/modules/notice/install')).status, 200);
      assert.equal((await c.master('GET', '/api/notices')).json.notices[0].title, '남는다');
    } finally {
      await c.close();
    }
  });
});

describe('공지 — 손님 bs(subscribe)', () => {
  let pub: Ctx;
  let sub: Ctx;
  before(async () => {
    pub = await setup({ ...on, moduleEnv: pubEnv });
    await pub.master('POST', '/api/notices', { title: '환영합니다', body: '손님 bs 안내', pinned: true });
    sub = await setup({
      ...on,
      moduleEnv: { BRAINSTORM_NOTICE_ROLE: 'subscribe', BRAINSTORM_NOTICE_FEED: `${pub.base}/api/notices/feed`, BRAINSTORM_NOTICE_KEY_FILE: keyFile, BRAINSTORM_NOTICE_POLL_MS: '1000' },
    });
  });
  after(async () => {
    await sub.close();
    await pub.close();
  });

  test('설치되면 바로 끌어온다 · 고정 공지는 띠 · role subscribe · sync ok', async () => {
    const l = await waitFor(async () => {
      const j = (await sub.master('GET', '/api/notices')).json;
      return j.notices.length === 1 && j;
    });
    assert.equal(l.role, 'subscribe');
    assert.deepEqual([l.notices[0].id, l.notices[0].title, l.notices[0].pinned, l.notices[0].author], ['NT-001', '환영합니다', true, '마스터']);
    assert.deepEqual(l.banner, ['NT-001']);
    assert.equal(l.sync.ok, true);
  });

  test('손님 쪽 쓰기·고치기·내리기는 403 notice_readonly(마스터·에이전트 모두) · 피드도 404', async () => {
    for (const [m, p] of [['POST', '/api/notices'], ['PATCH', '/api/notices/NT-001'], ['DELETE', '/api/notices/NT-001']] as const) {
      const r = await sub.master(m, p, m === 'DELETE' ? undefined : { title: 'x' });
      assert.equal(r.status, 403, `${m} ${p}`);
      assert.equal(r.json.error, 'notice_readonly');
    }
    assert.equal((await sub.agent('alpha', 'POST', '/api/notices', { title: 'x' })).json.error, 'notice_readonly');
    assert.equal((await feed(sub, 0, KEY)).status, 404);
  });

  test('운영자가 새로 쓰면·고치면·내리면 다음 주기에 반영 · 읽음은 손님 쪽 참여자별 · WS 알림', async () => {
    const ws = await openWs(sub, { Cookie: sub.cookie, Origin: sub.origin });
    try {
      assert.equal((await sub.master('POST', '/api/notices/NT-001/read')).json.unread, 0);
      await pub.master('POST', '/api/notices', { title: '중요 공지', level: 'important' });
      await waitFor(async () => (await sub.master('GET', '/api/notices')).json.notices.length === 2, 6000);
      await waitFor(async () => ws.notices.some((n) => n.t === 'notices'));
      let l = (await sub.master('GET', '/api/notices')).json;
      assert.deepEqual(l.banner, ['NT-002']);
      assert.equal((await sub.agent('alpha', 'GET', '/api/notices')).json.unread, 2, '에이전트는 따로 셈');
      await pub.master('PATCH', '/api/notices/NT-001', { body: '손님 bs 안내 — 고침' });
      await pub.master('DELETE', '/api/notices/NT-002');
      l = await waitFor(async () => {
        const j = (await sub.master('GET', '/api/notices')).json;
        return j.notices.length === 1 && j.notices[0].body.endsWith('고침') && j;
      }, 6000);
      assert.equal(l.notices[0].read, false, '본문이 바뀌면 다시 안 읽음');
      assert.deepEqual(l.banner, ['NT-001']);
    } finally {
      ws.ws.close();
    }
  });
});

describe('공지 — 가짜 피드 서버로 끌어오기', () => {
  test('since 를 보내고 · more 면 이어 받고 · 만료는 숨기고 · 꼴이 틀린 응답·키 틀림은 조용히 실패(sync.ok false)', async () => {
    const seen: { since: string | null; key: string | undefined }[] = [];
    const t0 = Date.now();
    const row = (id: string, rev: number, extra: Record<string, unknown> = {}) => ({
      id, rev, created_at: t0 - 1000 * rev, updated_at: t0, title: `제목 ${id}`, body: '<script>x</script>', level: 'info', pinned: false, expires_at: null, deleted_at: null, author: '운영자', ...extra,
    });
    let mode: 'ok' | 'bad' = 'ok';
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url!, 'http://x');
      seen.push({ since: u.searchParams.get('since'), key: req.headers['x-notice-key'] as string | undefined });
      if (req.headers['x-notice-key'] !== KEY) return void res.writeHead(403).end('{}');
      res.setHeader('Content-Type', 'application/json');
      if (mode === 'bad') return void res.end('{"nope":1}');
      const since = Number(u.searchParams.get('since'));
      if (since === 0) return void res.end(JSON.stringify({ notices: [row('NT-010', 1), row('NT-011', 2, { expires_at: t0 - 1 })], rev: 2, more: true }));
      if (since === 2) return void res.end(JSON.stringify({ notices: [row('NT-012', 3, { level: 'important' }), { id: 'evil', rev: 4 }], rev: 4, more: false }));
      res.end(JSON.stringify({ notices: [], rev: since, more: false }));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as import('node:net').AddressInfo).port;
    const badKey = path.join(keyDir, 'bad.key');
    fs.writeFileSync(badKey, 'nope');
    const env: Record<string, string> = { BRAINSTORM_NOTICE_ROLE: 'subscribe', BRAINSTORM_NOTICE_FEED: `http://127.0.0.1:${port}/feed`, BRAINSTORM_NOTICE_KEY_FILE: keyFile, BRAINSTORM_NOTICE_POLL_MS: '1000' };
    const c = await setup({ ...on, moduleEnv: env });
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errs.push(a.join(' '));
    try {
      const l = await waitFor(async () => {
        const j = (await c.master('GET', '/api/notices')).json;
        return j.notices.length === 2 && j;
      });
      assert.deepEqual(l.notices.map((n: any) => n.id), ['NT-010', 'NT-012'], '만료(NT-011)는 숨기고 꼴이 틀린 줄(evil)은 버림');
      assert.equal(l.notices[1].body, '<script>x</script>', '본문은 글 그대로 담는다(화면이 안전하게 그림)');
      assert.deepEqual(l.banner, ['NT-012']);
      assert.deepEqual(seen.slice(0, 2).map((s) => s.since), ['0', '2'], 'more 면 바로 이어 받음');
      assert.ok(seen.every((s) => s.key === KEY));
      await waitFor(async () => seen.some((s) => s.since === '4'), 4000);
      mode = 'bad';
      const bad = await waitFor(async () => {
        const j = (await c.master('GET', '/api/notices')).json;
        return j.sync && !j.sync.ok && j;
      }, 4000);
      assert.match(bad.sync.error, /꼴이 다름/);
      assert.equal(bad.notices.length, 2, '실패해도 담아 둔 것은 그대로');
      const n = errs.filter((e) => e.includes('[notice]')).length;
      await new Promise((r) => setTimeout(r, 1300));
      assert.equal(errs.filter((e) => e.includes('[notice]')).length, n, '연속 실패는 로그 한 줄');
      assert.equal(n, 1);
    } finally {
      console.error = orig;
      await c.close();
      srv.close();
    }
    // 키가 틀리면 403 → 실패로 남는다
    await new Promise<void>((r) => srv.listen(port, '127.0.0.1', r));
    console.error = () => {};
    const c2 = await setup({ ...on, moduleEnv: { ...env, BRAINSTORM_NOTICE_KEY_FILE: badKey } });
    try {
      const j = await waitFor(async () => {
        const x = (await c2.master('GET', '/api/notices')).json;
        return x.sync && x;
      });
      assert.equal(j.sync.ok, false);
      assert.match(j.sync.error, /HTTP 403/);
    } finally {
      console.error = orig;
      await c2.close();
      srv.close();
    }
  });
});
