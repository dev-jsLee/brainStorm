// 스케쥴 모듈(schedule · 공식 · 마스터 #3064·#3066) — 반복 계산(순수) · 권한(마스터만 쓰기 · 에이전트 읽기 · 비멤버 안 보임) ·
//   쏘기(작성자 = 받는 이 = 에이전트 · 출처 observation · 배달 하나) · 자기 깨우기는 API·에이전트 토큰으로 못 탐 · busy · 놓친 회차 하나만 ·
//   invoke_paused · 지금 실행 · 모듈 끔/켬(경로 404 · 타이머 멈춤 · 데이터 남음) · 가짜 시계(tick(t))
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { scheduleOf } from '../src/modules/schedule/index.js';
import { catchUp, nextAfter, parseRepeat, RepeatError, validTz, wall, zonedToUtc } from '../src/modules/schedule/rules.js';
import { fmtAt, scheduleConfig } from '../src/modules/schedule/store.js';
import { buildPrompt } from '../adapter/openclaw-channel/src/mapping.js';
import { buildChatMessages } from '../adapter/openai/mapping.js';
import { key, newThread, openWs, post, setup, waitFor, type Ctx } from './helpers.js';

const KST = 'Asia/Seoul';
/** 서울 벽시계 → ms (KST = UTC+9 · DST 없음) */
const kst = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h - 9, mi);

describe('스케쥴 — 반복 계산(rules.ts · 순수)', () => {
  test('parseRepeat — 네 꼴 · 틀린 값은 RepeatError', () => {
    assert.deepEqual(parseRepeat({ kind: 'daily', time: '09:00' }), { kind: 'daily', time: '09:00' });
    assert.deepEqual(parseRepeat({ kind: 'weekly', days: [5, 1, 1], time: '23:59' }), { kind: 'weekly', days: [1, 5], time: '23:59' });
    assert.deepEqual(parseRepeat({ kind: 'interval', minutes: 15 }), { kind: 'interval', minutes: 15 });
    for (const bad of [
      null,
      [],
      { kind: 'daily', time: '24:00' },
      { kind: 'daily', time: '9:00' },
      { kind: 'weekdays' },
      { kind: 'weekly', days: [], time: '09:00' },
      { kind: 'weekly', days: [7], time: '09:00' },
      { kind: 'interval', minutes: 14 },
      { kind: 'interval', minutes: 30.5 },
      { kind: 'interval', minutes: 7 * 24 * 60 + 1 },
      { kind: 'cron', expr: '* * * * *' },
    ])
      assert.throws(() => parseRepeat(bad), RepeatError, JSON.stringify(bad));
  });

  test('validTz · wall · zonedToUtc — 서울 고정 오프셋 · IANA 이름', () => {
    assert.equal(validTz('Asia/Seoul'), true);
    assert.equal(validTz('Mars/Olympus'), false);
    assert.equal(validTz(''), false);
    assert.equal(zonedToUtc(2026, 12, 14, 9, 0, KST), kst(2026, 12, 14, 9));
    const w = wall(kst(2026, 12, 14, 23, 59), KST);
    assert.deepEqual([w.y, w.mo, w.d, w.h, w.mi, w.wd], [2026, 12, 14, 23, 59, 1]); // 2026-12-14 은 월요일
    // DST 있는 곳도 Intl 로 — 뉴욕 2026-03-08 02:30 은 없는 시각 → 뒤로 밀림(03:30 EDT = 07:30Z) · 11-01 01:30 은 두 번 → 앞의 것(EDT 05:30Z)
    assert.equal(new Date(zonedToUtc(2026, 3, 8, 2, 30, 'America/New_York')).toISOString(), '2026-03-08T07:30:00.000Z');
    assert.equal(new Date(zonedToUtc(2026, 11, 1, 1, 30, 'America/New_York')).toISOString(), '2026-11-01T05:30:00.000Z');
  });

  test('nextAfter — 매일: 같은 날 그 시각 전이면 오늘 · 정각이면 내일(엄밀히 뒤) · 자정 넘김', () => {
    const r = parseRepeat({ kind: 'daily', time: '09:00' });
    assert.equal(nextAfter(r, KST, kst(2026, 12, 14, 8, 59)), kst(2026, 12, 14, 9));
    assert.equal(nextAfter(r, KST, kst(2026, 12, 14, 9)), kst(2026, 12, 15, 9));
    const mid = parseRepeat({ kind: 'daily', time: '00:00' });
    assert.equal(nextAfter(mid, KST, kst(2026, 12, 14, 23, 59)), kst(2026, 12, 15, 0));
    assert.equal(nextAfter(mid, KST, kst(2026, 12, 31, 0, 0)), kst(2027, 1, 1, 0)); // 해 넘김
    // UTC 로는 전날인 시각(서울 08:00 = 전날 23:00Z)에도 서울 날짜로 센다
    assert.equal(nextAfter(r, KST, kst(2026, 12, 14, 7)), kst(2026, 12, 14, 9));
  });

  test('nextAfter — 평일: 금 저녁 → 월 · 토·일 건너뜀 · 요일 골라', () => {
    const r = parseRepeat({ kind: 'weekdays', time: '09:00' });
    assert.equal(nextAfter(r, KST, kst(2026, 12, 18, 10)), kst(2026, 12, 21, 9)); // 금 10시 → 월
    assert.equal(nextAfter(r, KST, kst(2026, 12, 19, 8)), kst(2026, 12, 21, 9)); // 토 → 월
    assert.equal(nextAfter(r, KST, kst(2026, 12, 21, 8)), kst(2026, 12, 21, 9)); // 월 8시 → 그날
    const w = parseRepeat({ kind: 'weekly', days: [0, 3], time: '18:30' });
    assert.equal(nextAfter(w, KST, kst(2026, 12, 14, 12)), kst(2026, 12, 16, 18, 30)); // 월 → 수
    assert.equal(nextAfter(w, KST, kst(2026, 12, 16, 18, 30)), kst(2026, 12, 20, 18, 30)); // 수 정각 → 일
    const one = parseRepeat({ kind: 'weekly', days: [1], time: '09:00' });
    assert.equal(nextAfter(one, KST, kst(2026, 12, 14, 9)), kst(2026, 12, 21, 9)); // 한 요일 · 꼭 일주일 뒤
  });

  test('nextAfter — N분마다: 기준 + N분', () => {
    const r = parseRepeat({ kind: 'interval', minutes: 15 });
    assert.equal(nextAfter(r, KST, kst(2026, 12, 14, 23, 50)), kst(2026, 12, 15, 0, 5));
  });

  test('catchUp — 놓친 회차는 마지막 하나만 쏘고 나머지는 missed 로 센다', () => {
    const r = parseRepeat({ kind: 'daily', time: '09:00' });
    // 제때(밀림 없음)
    assert.deepEqual(catchUp(r, KST, kst(2026, 12, 14, 9), kst(2026, 12, 14, 9, 0)), { at: kst(2026, 12, 14, 9), missed: 0, next: kst(2026, 12, 15, 9) });
    // 사흘 꺼져 있다 17일 10시에 깸 → 14·15·16·17 중 17 하나만 · missed 3
    assert.deepEqual(catchUp(r, KST, kst(2026, 12, 14, 9), kst(2026, 12, 17, 10)), { at: kst(2026, 12, 17, 9), missed: 3, next: kst(2026, 12, 18, 9) });
    const iv = parseRepeat({ kind: 'interval', minutes: 15 });
    const c = catchUp(iv, KST, kst(2026, 12, 14, 0), kst(2026, 12, 14, 1, 7));
    assert.deepEqual(c, { at: kst(2026, 12, 14, 1), missed: 4, next: kst(2026, 12, 14, 1, 15) });
  });

  test('fmtAt · scheduleConfig', () => {
    assert.equal(fmtAt(kst(2026, 1, 2, 3, 4), KST), '2026-01-02 03:04');
    assert.deepEqual(scheduleConfig({}), { tickMs: 30_000 });
    assert.deepEqual(scheduleConfig({ BRAINSTORM_SCHEDULE_TICK_MS: 'off' }), { tickMs: 0 });
    assert.deepEqual(scheduleConfig({ BRAINSTORM_SCHEDULE_TICK_MS: '10' }), { tickMs: 1000 });
  });
});

const on = { modules: ['schedule'], moduleEnv: { BRAINSTORM_SCHEDULE_TICK_MS: 'off' } };
const daily9 = { kind: 'daily', time: '09:00' };

describe('스케쥴 — API · 쏘기', () => {
  let ctx: Ctx;
  let th: string;
  let other: string;
  const ss = () => scheduleOf(ctx.app.store)!;
  const db = () => ctx.app.store.db;
  /** 배달·실행을 끝까지 돌린다(busy 를 풀려고) */
  async function drain(who: string) {
    const cl = (await ctx.agent(who, 'POST', '/api/adapter/claim', { worker: 't' })).json.claim;
    if (!cl) return null;
    await ctx.agent(who, 'POST', `/api/adapter/deliveries/${cl.delivery.id}/ack`, { lease_token: cl.delivery.lease_token });
    await ctx.agent(who, 'POST', `/api/adapter/runs/${cl.run.id}/start`, { run_token: cl.run.run_token });
    await ctx.agent(who, 'POST', `/api/adapter/runs/${cl.run.id}/complete`, { run_token: cl.run.run_token, body: '브리핑 끝' });
    return cl;
  }
  before(async () => {
    ctx = await setup(on);
    th = await newThread(ctx, '아침 브리핑', null, ['alpha']);
    other = await newThread(ctx, '베타 방', null, ['beta']);
  });
  after(() => ctx.close());

  test('만들기 — 마스터만 · SC-001 · 다음 시각 · 감사 · WS 알림 · 에이전트·토큰은 403', async () => {
    const ws = await openWs(ctx, { Cookie: ctx.cookie, Origin: ctx.origin });
    try {
      const r = await ctx.master('POST', '/api/schedules', { title: '일일 브리핑', thread_id: th, agent_id: 'alpha', body: '오늘 일정 정리', repeat: daily9 });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      const s = r.json.schedule;
      assert.deepEqual([s.id, s.title, s.agent_id, s.agent_name, s.thread_title, s.tz, s.enabled, s.created_by], ['SC-001', '일일 브리핑', 'alpha', 'ALPHA', '아침 브리핑', KST, true, 'master']);
      assert.ok(s.next_at > Date.now() && s.next_at <= Date.now() + 86_400_000);
      assert.equal(wall(s.next_at, KST).h, 9);
      await waitFor(async () => ws.notices.some((n) => n.t === 'schedules' && n.id === 'SC-001'));
      const a = db().prepare("SELECT actor_id, result FROM audit_log WHERE action = 'schedule.create' AND target_id = 'SC-001'").get() as any;
      assert.deepEqual([a.actor_id, a.result], ['master', 'ok']);
    } finally {
      ws.ws.close();
    }
    const ag = await ctx.agent('alpha', 'POST', '/api/schedules', { title: 'x', thread_id: th, agent_id: 'alpha', body: 'y', repeat: daily9 });
    assert.equal(ag.status, 403);
    assert.equal((await ctx.agent('alpha', 'PATCH', '/api/schedules/SC-001', { enabled: false })).status, 403);
    assert.equal((await ctx.agent('alpha', 'DELETE', '/api/schedules/SC-001')).status, 403);
    assert.equal((await ctx.agent('alpha', 'POST', '/api/schedules/SC-001/run')).status, 403);
  });

  test('검사 — 대상 에이전트는 그 스레드 멤버 · 스레드는 열려 있어야 · 반복·시간대·길이', async () => {
    const mk = (b: Record<string, unknown>) => ctx.master('POST', '/api/schedules', { title: 't', thread_id: th, agent_id: 'alpha', body: 'b', repeat: daily9, ...b });
    assert.equal((await mk({ agent_id: 'beta' })).json.error, 'bad_agent'); // 비멤버
    assert.equal((await mk({ agent_id: 'master' })).json.error, 'bad_agent'); // 사람
    assert.equal((await mk({ thread_id: 'th_nope' })).json.error, 'bad_thread');
    assert.equal((await mk({ repeat: { kind: 'interval', minutes: 5 } })).json.error, 'bad_repeat');
    assert.equal((await mk({ tz: 'Mars/Olympus' })).json.error, 'bad_tz');
    assert.equal((await mk({ title: '' })).status, 400);
    assert.equal((await mk({ title: 'x'.repeat(121) })).status, 413);
    const closed = await newThread(ctx, '닫을 방', null, ['alpha']);
    assert.equal((await ctx.master('POST', `/api/threads/${closed}/state`, { action: 'archive' })).status, 200);
    const r = await mk({ thread_id: closed });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'bad_thread');
    assert.equal((await ctx.master('PATCH', '/api/schedules/SC-999', { title: 'x' })).status, 404);
  });

  test('목록 — 마스터: 전부 + 고르개 · 에이전트: 읽는 스레드 것만 · 읽기 전용 · 회차 기록도 같은 범위', async () => {
    const m = (await ctx.master('GET', '/api/schedules')).json;
    assert.equal(m.can_write, true);
    assert.deepEqual(m.schedules.map((s: any) => s.id), ['SC-001']);
    const ch = m.choices.threads.find((x: any) => x.id === th);
    assert.deepEqual(ch.agents, [{ id: 'alpha', name: 'ALPHA' }]);
    const a = (await ctx.agent('alpha', 'GET', '/api/schedules')).json;
    assert.equal(a.can_write, false);
    assert.equal(a.choices, undefined);
    assert.deepEqual(a.schedules.map((s: any) => s.id), ['SC-001']);
    const b = (await ctx.agent('beta', 'GET', '/api/schedules')).json;
    assert.deepEqual(b.schedules, []); // 비멤버에겐 안 보인다
    assert.equal((await ctx.agent('beta', 'GET', '/api/schedules/SC-001/runs')).status, 404);
    assert.equal((await ctx.agent('alpha', 'GET', '/api/schedules/SC-001/runs')).status, 200);
  });

  test('쏘기(가짜 시계) — 작성자 = 받는 이 = alpha · 출처 observation · 머리 [스케쥴 «제목» · 마스터 등록 · 시각] · 배달 하나 · 회차 fired', async () => {
    const s0 = (await ctx.master('GET', '/api/schedules')).json.schedules[0];
    assert.deepEqual(ss().tick(s0.next_at - 1), []); // 아직
    const runs = ss().tick(s0.next_at + 5_000);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'fired');
    const m = db().prepare('SELECT * FROM messages WHERE seq = ?').get(runs[0].message_seq) as any;
    assert.equal(m.author_id, 'alpha');
    assert.equal(m.source_kind, 'observation');
    assert.deepEqual(JSON.parse(m.recipients), ['alpha']);
    assert.equal(m.thread_id, th);
    assert.equal(m.body, `[스케쥴 «일일 브리핑» · 마스터 등록 · ${fmtAt(s0.next_at, KST)}]\n오늘 일정 정리`);
    const ds = db().prepare('SELECT recipient_id, status FROM deliveries WHERE message_seq = ?').all(m.seq) as any[];
    assert.deepEqual(ds, [{ recipient_id: 'alpha', status: 'pending' }]);
    const s1 = (await ctx.master('GET', '/api/schedules')).json.schedules[0];
    assert.equal(s1.next_at, s0.next_at + 86_400_000);
    assert.deepEqual([s1.last_status, s1.last_seq], ['fired', m.seq]);
    const fire = db().prepare("SELECT actor_id, result FROM audit_log WHERE action = 'schedule.fire' AND target_id = 'SC-001'").get() as any;
    assert.deepEqual([fire.actor_id, fire.result], ['module:schedule', 'ok']);
    // 어댑터가 받는다 — 원인 글 = 자기 글
    const cl = (await ctx.agent('alpha', 'POST', '/api/adapter/claim', { worker: 't' })).json.claim;
    assert.equal(cl.trigger.seq, m.seq);
    assert.equal(cl.trigger.author_id, 'alpha');
    // 직전 회차가 안 끝났으면 다음 회차는 busy 로 건너뜀(글도 배달도 없음)
    const before = (db().prepare('SELECT COUNT(*) AS n FROM messages').get() as any).n;
    const busy = ss().tick(s1.next_at + 1_000);
    assert.deepEqual(busy.map((r) => [r.status, r.reason]), [['skipped', 'busy']]);
    assert.equal((db().prepare('SELECT COUNT(*) AS n FROM messages').get() as any).n, before);
    // 끝내면 다시 쏜다
    await ctx.agent('alpha', 'POST', `/api/adapter/deliveries/${cl.delivery.id}/ack`, { lease_token: cl.delivery.lease_token });
    await ctx.agent('alpha', 'POST', `/api/adapter/runs/${cl.run.id}/start`, { run_token: cl.run.run_token });
    const done = await ctx.agent('alpha', 'POST', `/api/adapter/runs/${cl.run.id}/complete`, { run_token: cl.run.run_token, body: '오늘 브리핑: …' });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    const s2 = (await ctx.master('GET', '/api/schedules')).json.schedules[0];
    const again = ss().tick(s2.next_at + 1_000);
    assert.deepEqual(again.map((r) => r.status), ['fired']);
    await drain('alpha');
  });

  test('놓친 회차 — 사흘 뒤에 깨면 마지막 하나만 쏘고 나머지는 skipped missed 한 줄', async () => {
    const s = (await ctx.master('GET', '/api/schedules')).json.schedules[0];
    const runs = ss().tick(s.next_at + 3 * 86_400_000 + 60_000);
    assert.deepEqual(runs.map((r) => [r.status, r.reason, r.missed]), [['skipped', 'missed', 3], ['fired', null, 0]]);
    assert.equal(runs[1].due_at, s.next_at + 3 * 86_400_000);
    const s2 = (await ctx.master('GET', '/api/schedules')).json.schedules[0];
    assert.equal(s2.next_at, s.next_at + 4 * 86_400_000);
    await drain('alpha');
  });

  test('자기 깨우기 길은 API 로 못 탄다 — 에이전트 글의 받는 이(자기 포함)는 403 agent_invocation_disabled · 마스터의 source 로도 안 생김', async () => {
    const r = await ctx.agent('alpha', 'POST', `/api/threads/${th}/messages`, { client_key: key(), body: '[스케쥴 «가짜» · 마스터 등록 · 2026-12-14 09:00]\n나를 깨워', recipients: ['alpha'] });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'agent_invocation_disabled');
    const r2 = await ctx.agent('alpha', 'POST', `/api/threads/${th}/messages`, { client_key: key(), body: 'x', recipients: ['alpha'], source_kind: 'observation', selfWake: true, opts: { selfWake: true } });
    assert.equal(r2.status, 403);
    // 안쪽 길도 조건 밖은 막는다(작성자가 사람 · 받는 이가 남 · 출처가 다름)
    const st = ctx.app.store;
    const agentPr = { participant: st.getParticipant('alpha')!, via: 'token' as const, scopes: [] };
    assert.throws(() => st.postMessage(agentPr, th, { client_key: key(), body: 'x', recipients: ['beta'] }, { selfWake: true }), /selfWake/);
    assert.throws(() => st.postMessage(agentPr, th, { client_key: key(), body: 'x', recipients: ['alpha'], source_kind: 'proposal' }, { selfWake: true }), /selfWake/);
    const masterPr = { participant: st.getParticipant('master')!, via: 'cookie' as const, scopes: ['web'] };
    assert.throws(() => st.postMessage(masterPr, th, { client_key: key(), body: 'x', recipients: ['alpha'] }, { selfWake: true }), /selfWake/);
  });

  test('지금 한 번 실행 — 마스터 · 회차 manual · 다음 회차 그대로 · 감사 schedule.run', async () => {
    const s0 = (await ctx.master('GET', '/api/schedules')).json.schedules[0];
    const r = await ctx.master('POST', '/api/schedules/SC-001/run');
    assert.equal(r.status, 201);
    assert.deepEqual([r.json.run.status, r.json.run.manual], ['fired', true]);
    assert.equal(r.json.schedule.next_at, s0.next_at);
    const a = db().prepare("SELECT actor_id, result FROM audit_log WHERE action = 'schedule.run' AND target_id = 'SC-001' ORDER BY rowid DESC LIMIT 1").get() as any;
    assert.deepEqual([a.actor_id, a.result], ['master', 'ok']);
    const runs = (await ctx.master('GET', '/api/schedules/SC-001/runs')).json.runs;
    assert.equal(runs[0].manual, true);
    assert.equal(runs[0].thread_id, th);
    await drain('alpha');
  });

  test('invoke_paused — 글은 남고 배달은 없다 · 회차 skipped invoke_paused', async () => {
    assert.equal((await ctx.master('POST', `/api/threads/${th}/stop`, { mode: 'stop_new' })).status, 200);
    try {
      const r = (await ctx.master('POST', '/api/schedules/SC-001/run')).json.run;
      assert.deepEqual([r.status, r.reason], ['skipped', 'invoke_paused']);
      assert.ok(r.message_seq);
      assert.equal((db().prepare('SELECT COUNT(*) AS n FROM deliveries WHERE message_seq = ?').get(r.message_seq) as any).n, 0);
    } finally {
      await ctx.master('POST', `/api/threads/${th}/resume`);
    }
  });

  test('고치기·끄기·지우기 — 끄면 next_at 비고 tick 이 안 쏨 · 켜면 지금부터 다시 · 지우면 목록에서 빠지고 기록은 남음', async () => {
    const off = await ctx.master('PATCH', '/api/schedules/SC-001', { enabled: false });
    assert.equal(off.status, 200);
    assert.equal(off.json.schedule.next_at, null);
    assert.deepEqual(ss().tick(Date.now() + 30 * 86_400_000), []);
    const back = await ctx.master('PATCH', '/api/schedules/SC-001', { enabled: true, repeat: { kind: 'weekdays', time: '07:30' } });
    assert.equal(back.json.schedule.repeat.kind, 'weekdays');
    const w = wall(back.json.schedule.next_at, KST);
    assert.deepEqual([w.h, w.mi], [7, 30]);
    assert.ok(w.wd >= 1 && w.wd <= 5);
    // 에이전트를 비멤버로 바꾸면 400
    assert.equal((await ctx.master('PATCH', '/api/schedules/SC-001', { agent_id: 'beta' })).json.error, 'bad_agent');
    assert.equal((await ctx.master('PATCH', '/api/schedules/SC-001', { thread_id: other, agent_id: 'beta' })).status, 200);
    assert.equal((await ctx.master('DELETE', '/api/schedules/SC-001')).status, 200);
    assert.deepEqual((await ctx.master('GET', '/api/schedules')).json.schedules, []);
    assert.ok((db().prepare("SELECT COUNT(*) AS n FROM schedule_runs WHERE schedule_id = 'SC-001'").get() as any).n > 0);
    assert.equal((await ctx.master('GET', '/api/schedules/SC-001/runs')).status, 404);
  });

  test('에이전트가 꺼졌거나 스레드에서 빠지면 그 회차는 failed(사유) — 서버는 멈추지 않는다', async () => {
    const r = await ctx.master('POST', '/api/schedules', { title: '베타 일', thread_id: other, agent_id: 'beta', body: 'b', repeat: { kind: 'interval', minutes: 15 } });
    const id = r.json.schedule.id;
    await ctx.master('POST', `/api/threads/${other}/members`, { participant_id: 'beta', remove: true });
    const run = ss().tick(r.json.schedule.next_at + 1);
    assert.deepEqual(run.map((x) => [x.schedule_id, x.status, x.reason]), [[id, 'failed', 'no_thread']]);
    const s = (await ctx.master('GET', '/api/schedules')).json.schedules.find((x: any) => x.id === id);
    assert.equal(s.last_status, 'failed');
    assert.ok(s.next_at > r.json.schedule.next_at); // 다음 회차로 넘어감(같은 회차를 되풀이하지 않음)
    await ctx.master('DELETE', `/api/schedules/${id}`);
  });
});

describe('스케쥴 — 어댑터 프롬프트(자기 글이 원인인 턴 = 스케쥴 턴)', () => {
  const participants = new Map([
    ['master', { id: 'master', name: '마스터', kind: 'human', is_master: true }],
    ['alpha', { id: 'alpha', name: 'ALPHA', kind: 'agent', is_master: false }],
  ]) as any;
  const msg = (seq: number, author: string, body: string, source = 'observation') =>
    ({ seq, author_id: author, body, source_kind: source, thread_id: 'th', created_at: 0, recipients: [], attachments: [] }) as any;

  test('openclaw·claude·codex·herdr(buildPrompt) — ▶ 로 싣고 «너(스케쥴 · 마스터 등록)» · 머리 안내가 스케쥴', () => {
    const p = buildPrompt({ threadTitle: '아침', generation: 1, newMessages: [msg(1, 'master', '안녕', 'instruction'), msg(2, 'alpha', '[스케쥴 «브리핑» · 마스터 등록 · 2026-12-14 09:00]\n정리해')], triggerSeq: 2, participants, selfId: 'alpha' });
    assert.match(p, /▶ #2 너\(스케쥴 · 마스터 등록\) · 관찰/);
    assert.match(p, /마스터가 스케쥴로 등록해 둔 정기 일감/);
    // 보통 턴(원인이 남의 글)은 그대로
    const q = buildPrompt({ threadTitle: '아침', generation: 1, newMessages: [msg(1, 'alpha', '앞 답', 'proposal'), msg(2, 'master', '다음', 'instruction')], triggerSeq: 2, participants, selfId: 'alpha' });
    assert.match(q, /#1 너\(이전 답\)/);
    assert.doesNotMatch(q, /스케쥴/);
    // 자기 글이라도 출처가 관찰이 아니면(에이전트 답은 기본 제안) 스케쥴 턴이 아니다
    const r = buildPrompt({ threadTitle: '아침', generation: 1, newMessages: [msg(1, 'alpha', '내 답', 'proposal')], triggerSeq: 1, participants, selfId: 'alpha' });
    assert.doesNotMatch(r, /스케쥴/);
  });

  test('openai — 원인 자기 글은 assistant 가 아니라 user + 스케쥴 표시 · 다른 자기 글은 assistant 그대로', () => {
    const r = buildChatMessages({ system: 's', messages: [msg(1, 'alpha', '앞 답', 'proposal'), msg(2, 'alpha', '[스케쥴 «브리핑» · 마스터 등록 · x]\n정리해')], triggerSeq: 2, selfId: 'alpha', participants, contextTokens: 8000, maxTokens: 500 } as any);
    const last = r.messages[r.messages.length - 1] as any;
    assert.equal(last.role, 'user');
    assert.match(String(last.content), /\[스케쥴 — 마스터가 등록한 정기 일감[^\n]*\] \[스케쥴 «브리핑»/);
    // 자기 글이 원인이 아닌 턴은 assistant 그대로
    const q = buildChatMessages({ system: 's', messages: [msg(1, 'master', '해', 'instruction'), msg(2, 'alpha', '앞 답', 'proposal'), msg(3, 'master', '다음', 'instruction')], triggerSeq: 3, selfId: 'alpha', participants, contextTokens: 8000, maxTokens: 500 } as any);
    assert.deepEqual(q.messages.map((m: any) => m.role), ['system', 'user', 'assistant', 'user']);
  });
});

describe('스케쥴 — 모듈 끔/켬', () => {
  test('끄면 경로 404 module_off · 타이머 멈춤 · 데이터 남음 · 켜면 그대로(놓친 회차는 하나만)', async () => {
    const c = await setup({ modules: ['schedule'], moduleEnv: { BRAINSTORM_SCHEDULE_TICK_MS: '1000' } });
    try {
      const th = await newThread(c, '끔켬', null, ['alpha']);
      const r = await c.master('POST', '/api/schedules', { title: '끔켬', thread_id: th, agent_id: 'alpha', body: 'b', repeat: { kind: 'interval', minutes: 15 } });
      assert.equal(r.status, 201);
      const ss = scheduleOf(c.app.store)!;
      assert.equal(ss.running, true);
      await c.master('POST', '/api/modules/schedule/uninstall');
      assert.equal(scheduleOf(c.app.store), undefined);
      assert.equal(ss.running, false);
      const off = await c.master('GET', '/api/schedules');
      assert.equal(off.status, 404);
      assert.equal(off.json.error, 'module_off');
      assert.equal((await fetch(c.base + '/modules/schedule/')).status, 404);
      assert.equal((c.app.store.db.prepare('SELECT COUNT(*) AS n FROM schedules').get() as any).n, 1);
      await c.master('POST', '/api/modules/schedule/install');
      assert.equal((await c.master('GET', '/api/schedules')).json.schedules.length, 1);
      assert.equal(scheduleOf(c.app.store)!.running, true);
      const man = (await (await fetch(c.base + '/modules/schedule/')).json()) as any;
      assert.match(man.html, /data-slot="menu-work"[\s\S]*id="sc-menu"/);
      assert.equal(man.i18n.ko['schedule.title'], '스케쥴');
      // 진짜 타이머 — next_at 을 과거로 당기면 1초 주기 안에 쏜다(놓친 회차는 하나만)
      c.app.store.db.prepare("UPDATE schedules SET next_at = ? WHERE id = 'SC-001'").run(Date.now() - 60 * 60_000);
      await waitFor(async () => (c.app.store.db.prepare("SELECT COUNT(*) AS n FROM schedule_runs WHERE status = 'fired'").get() as any).n === 1, 5000);
      const runs = (await c.master('GET', '/api/schedules/SC-001/runs')).json.runs;
      assert.deepEqual(runs.map((x: any) => [x.status, x.reason]), [['fired', null], ['skipped', 'missed']]);
    } finally {
      await c.close();
    }
  });

  test('core 만(모듈 꺼짐) — 경로 404 · 표 없음', async () => {
    const c = await setup();
    try {
      assert.equal((await c.master('GET', '/api/schedules')).json.error, 'module_off');
      assert.equal(c.app.store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'schedules'").get(), undefined);
    } finally {
      await c.close();
    }
  });
});

void post;
