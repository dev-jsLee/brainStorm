// 스케쥴 모듈(schedule · 공식 · 마스터 #3062~#3064·#3066) — 정한 시각에 스레드에 정기 일감 글을 올려 에이전트를 깨운다.
// 모듈이 하는 일은 일정 저장·관리·쏘기(글 + 배달)·결과 기록까지다. 실제 일은 깨어난 에이전트가 기존 어댑터·자기 도구로 한다 — LLM 을 직접 돌리지 않는다.
// 글은 core postMessage 의 안쪽 길(opts.selfWake)로 올린다 — 작성자 = 받는 이 = 일정의 에이전트 · 출처 observation(관찰) · 새 출처는 없다(#3066:
// «마스터/사용자 명의로 스레드를 올리면 자가답변 구조가 되어버려서 복잡해져»). 본문 머리 `[스케쥴 «제목» · 마스터 등록 · 회차 시각]` 이 마스터가 맡긴 일임을 드러내고,
// 어댑터는 «원인 글이 자기 글»인 턴을 스케쥴 턴으로 읽는다(adapter/openclaw-channel/src/mapping.ts buildPrompt · adapter/openai/mapping.ts).
// 쏘기 규칙: 밀린 회차는 마지막 하나만(나머지는 skipped missed 한 줄) · 직전 회차의 배달·실행이 안 끝났으면 skipped busy ·
// 스레드가 «새 호출 금지»면 글은 남고 배달은 없다(skipped invoke_paused) · 글이 안 올라가면 failed(사유 = 오류 코드).
import { newId } from '../../crypto.js';
import { t as tr } from '../../i18n.js';
import { ApiError, now, type AuditActor, type Principal, type Row, type Store } from '../../store.js';
import { catchUp, DEFAULT_TZ, describeRepeat, nextAfter, parseRepeat, RepeatError, validTz, wall, type Repeat } from './rules.js';

export const SCHEDULE_MAX = { title: 120, body: 8000 } as const;
export const RUNS_DEFAULT = 20;
export const RUNS_MAX = 100;
/** 쏘기 감사·거절의 작업자 — 에이전트 이름으로 올리지만 누른 것은 서버의 타이머다 */
export const SCHEDULE_ACTOR: AuditActor = { id: 'module:schedule', kind: 'server' };
const ID_RE = /^SC-\d{3,9}$/;

export const SCHEDULE_SQL = `
CREATE TABLE schedules (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  thread_id   TEXT NOT NULL,
  agent_id    TEXT NOT NULL,
  body        TEXT NOT NULL,
  repeat      TEXT NOT NULL,              -- JSON(rules.ts Repeat)
  tz          TEXT NOT NULL DEFAULT 'Asia/Seoul',
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  next_at     INTEGER,                    -- 다음 회차(꺼짐·지움 = NULL)
  last_at     INTEGER,
  last_seq    INTEGER,                    -- 마지막으로 올린 글(busy 판정)
  last_status TEXT,
  last_reason TEXT,
  created_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
CREATE INDEX schedules_due ON schedules(next_at) WHERE enabled = 1 AND deleted_at IS NULL;
CREATE TABLE schedule_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id TEXT NOT NULL,
  fired_at    INTEGER NOT NULL,           -- 처리한 시각
  due_at      INTEGER,                    -- 예정 시각(지금 실행 = NULL)
  message_seq INTEGER,
  status      TEXT NOT NULL CHECK (status IN ('fired','skipped','failed')),
  reason      TEXT,                       -- busy · missed · invoke_paused · 오류 코드
  missed      INTEGER NOT NULL DEFAULT 0, -- reason missed 일 때 건너뛴 회차 수
  manual      INTEGER NOT NULL DEFAULT 0  -- 1 = «지금 한 번 실행»
);
CREATE INDEX schedule_runs_sched ON schedule_runs(schedule_id, id);
`;

export type RunStatus = 'fired' | 'skipped' | 'failed';

export interface ScheduleConfig {
  /** 타이머 주기(ms · 기본 30000 · 1000 아래는 1000) · 0 = 타이머 없음(시험이 tick 을 직접 부른다) */
  tickMs: number;
}

export function scheduleConfig(env: Record<string, string | undefined>): ScheduleConfig {
  const raw = (env.BRAINSTORM_SCHEDULE_TICK_MS ?? '').trim();
  if (raw === 'off' || raw === '0') return { tickMs: 0 };
  const n = Number(raw);
  return { tickMs: raw && Number.isFinite(n) && n > 0 ? Math.max(1000, n) : 30_000 };
}

export interface Schedule {
  id: string;
  title: string;
  thread_id: string;
  thread_title: string | null;
  agent_id: string;
  agent_name: string | null;
  body: string;
  repeat: Repeat | null;
  tz: string;
  enabled: boolean;
  next_at: number | null;
  last_at: number | null;
  last_seq: number | null;
  last_status: RunStatus | null;
  last_reason: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export interface ScheduleRun {
  id: number;
  schedule_id: string;
  fired_at: number;
  due_at: number | null;
  message_seq: number | null;
  thread_id: string | null;
  status: RunStatus;
  reason: string | null;
  missed: number;
  manual: boolean;
}

function str(v: unknown, name: string, max: number): string {
  if (typeof v !== 'string') throw new ApiError(400, 'bad_request', `${name} must be a string`);
  const s = v.trim();
  if (!s) throw new ApiError(400, 'bad_request', `${name} required`);
  if (s.length > max) throw new ApiError(413, 'too_large', `${name} exceeds ${max} chars`);
  return s;
}

function repeatOf(v: unknown): Repeat {
  try {
    return parseRepeat(v);
  } catch (e) {
    if (e instanceof RepeatError) throw new ApiError(400, 'bad_repeat', e.message);
    throw e;
  }
}

function tzOf(v: unknown): string {
  if (v === undefined || v === null || v === '') return DEFAULT_TZ;
  if (!validTz(v)) throw new ApiError(400, 'bad_tz', 'tz must be an IANA time zone name (e.g. Asia/Seoul)');
  return v;
}

function safeRepeat(s: string): Repeat | null {
  try {
    return parseRepeat(JSON.parse(s));
  } catch {
    return null;
  }
}

/** 머리의 회차 시각 — 일정의 시간대 벽시계 `YYYY-MM-DD HH:MM` */
export function fmtAt(t: number, tz: string): string {
  const w = wall(t, tz);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${w.y}-${p(w.mo)}-${p(w.d)} ${p(w.h)}:${p(w.mi)}`;
}

export class ScheduleStore {
  readonly cfg: ScheduleConfig;
  private timer: NodeJS.Timeout | null = null;

  constructor(readonly s: Store) {
    this.cfg = scheduleConfig(s.cfg.moduleEnv ?? process.env);
  }

  // ── 타이머 ──
  /** 설치될 때 — 주기마다 tick(지금). 끄면(detach) stop */
  start() {
    this.stop();
    if (!this.cfg.tickMs) return;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (e) {
        console.error(`[schedule] tick 실패 — 다음 주기에 다시 (${(e as Error).message})`);
      }
    }, this.cfg.tickMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get running(): boolean {
    return this.timer !== null;
  }

  // ── 읽기 ──
  private row(id: string): Row {
    const r = ID_RE.test(id) ? (this.s.db.prepare('SELECT * FROM schedules WHERE id = ? AND deleted_at IS NULL').get(id) as Row | undefined) : undefined;
    if (!r) throw new ApiError(404, 'no_schedule');
    return r;
  }

  private toSchedule(r: Row): Schedule {
    const th = this.s.db.prepare('SELECT title FROM threads WHERE id = ?').get(r.thread_id) as Row | undefined;
    const ag = this.s.db.prepare('SELECT name FROM participants WHERE id = ?').get(r.agent_id) as Row | undefined;
    return {
      id: r.id,
      title: r.title,
      thread_id: r.thread_id,
      thread_title: th?.title ?? null,
      agent_id: r.agent_id,
      agent_name: ag?.name ?? null,
      body: r.body,
      repeat: safeRepeat(r.repeat),
      tz: r.tz,
      enabled: !!r.enabled,
      next_at: r.next_at ?? null,
      last_at: r.last_at ?? null,
      last_seq: r.last_seq ?? null,
      last_status: r.last_status ?? null,
      last_reason: r.last_reason ?? null,
      created_by: r.created_by,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  private isMaster(pr: Principal) {
    return !!pr.participant.is_master && pr.via === 'cookie';
  }

  /** 볼 수 있나 — 마스터(쿠키)는 전부 · 그 밖은 그 스레드를 읽을 수 있는 멤버만 */
  private canSee(pr: Principal, r: Row) {
    return this.isMaster(pr) || !!this.s.membership(r.thread_id, pr.participant.id)?.can_read;
  }

  /** 목록 — 마스터는 전부 + 고르개(열린 스레드와 그 에이전트 멤버) · 에이전트·다른 사람은 자기가 읽는 스레드의 일정만(읽기 전용) */
  list(pr: Principal) {
    const rows = (this.s.db.prepare('SELECT * FROM schedules WHERE deleted_at IS NULL ORDER BY created_at, id').all() as Row[]).filter((r) => this.canSee(pr, r));
    const master = this.isMaster(pr);
    return {
      schedules: rows.map((r) => this.toSchedule(r)),
      can_write: master,
      ...(master ? { choices: this.choices() } : {}),
    };
  }

  /** 만들기 칸의 고르개 — 열린 스레드(지우지 않은 것)마다 읽기 멤버인 켜진 에이전트 */
  private choices() {
    const threads = this.s.db.prepare("SELECT id, title FROM threads WHERE status = 'open' AND deleted_at IS NULL ORDER BY updated_at DESC").all() as Row[];
    const ag = this.s.db.prepare(
      "SELECT p.id, p.name FROM thread_members m JOIN participants p ON p.id = m.participant_id WHERE m.thread_id = ? AND m.can_read = 1 AND p.kind = 'agent' AND p.disabled_at IS NULL ORDER BY p.id",
    );
    return {
      threads: threads.map((t) => ({ id: t.id as string, title: t.title as string, agents: (ag.all(t.id) as Row[]).map((a) => ({ id: a.id as string, name: a.name as string })) })),
    };
  }

  runs(pr: Principal, id: string, limitRaw?: unknown) {
    const r = this.row(id);
    if (!this.canSee(pr, r)) throw new ApiError(404, 'no_schedule');
    const n = limitRaw === undefined || limitRaw === '' ? RUNS_DEFAULT : Number(limitRaw);
    if (!Number.isInteger(n) || n < 1) throw new ApiError(400, 'bad_request', 'limit must be a positive integer');
    const rows = this.s.db.prepare('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY id DESC LIMIT ?').all(id, Math.min(n, RUNS_MAX)) as Row[];
    return {
      schedule: this.toSchedule(r),
      runs: rows.map(
        (x): ScheduleRun => ({
          id: x.id,
          schedule_id: x.schedule_id,
          fired_at: x.fired_at,
          due_at: x.due_at ?? null,
          message_seq: x.message_seq ?? null,
          thread_id: x.message_seq != null ? r.thread_id : null,
          status: x.status,
          reason: x.reason ?? null,
          missed: x.missed,
          manual: !!x.manual,
        }),
      ),
    };
  }

  // ── 쓰기(마스터만) ──
  /** 대상 검사 — 스레드는 있고 열려 있어야 · 에이전트는 켜진 agent 이고 그 스레드의 읽기 멤버여야(아니면 400) */
  private checkTarget(threadId: unknown, agentId: unknown): { thread: string; agent: string } {
    if (typeof threadId !== 'string' || !threadId) throw new ApiError(400, 'bad_thread', 'thread_id required');
    if (typeof agentId !== 'string' || !agentId) throw new ApiError(400, 'bad_agent', 'agent_id required');
    const th = this.s.db.prepare('SELECT status, deleted_at FROM threads WHERE id = ?').get(threadId) as Row | undefined;
    if (!th || th.deleted_at) throw new ApiError(400, 'bad_thread', 'no such thread');
    if (th.status !== 'open') throw new ApiError(400, 'bad_thread', 'thread is not open');
    const p = this.s.getParticipant(agentId);
    if (!p || p.kind !== 'agent') throw new ApiError(400, 'bad_agent', `${agentId} is not an active agent`);
    if (!this.s.membership(threadId, agentId)?.can_read) throw new ApiError(400, 'bad_agent', `${agentId} is not a member of the thread`);
    return { thread: threadId, agent: agentId };
  }

  private bodyMax() {
    return Math.min(SCHEDULE_MAX.body, Math.max(1, this.s.cfg.bodyMaxChars - 200));
  }

  private nextId(): string {
    const r = this.s.db.prepare("SELECT MAX(CAST(substr(id, 4) AS INTEGER)) AS n FROM schedules WHERE id GLOB 'SC-[0-9]*'").get() as { n: number | null };
    return `SC-${String((r.n ?? 0) + 1).padStart(3, '0')}`;
  }

  private changed(id: string) {
    this.s.emit({ notice: { t: 'schedules', id }, threadId: null });
  }

  create(pr: Principal, body: Record<string, unknown>, t = now()): { schedule: Schedule } {
    this.s.requireMaster(pr, 'schedule.create', { target_type: 'schedule' });
    const title = str(body.title, 'title', SCHEDULE_MAX.title);
    const text = str(body.body, 'body', this.bodyMax());
    const rule = repeatOf(body.repeat);
    const tz = tzOf(body.tz);
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new ApiError(400, 'bad_request', 'enabled must be a boolean');
    const enabled = body.enabled !== false;
    const { thread, agent } = this.checkTarget(body.thread_id, body.agent_id);
    const next = enabled ? nextAfter(rule, tz, t) : null;
    const id = this.s.db.transaction(() => {
      const sid = this.nextId();
      this.s.db
        .prepare(
          'INSERT INTO schedules (id, title, thread_id, agent_id, body, repeat, tz, enabled, next_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(sid, title, thread, agent, text, JSON.stringify(rule), tz, enabled ? 1 : 0, next, pr.participant.id, t, t);
      this.s.audit({
        actor: this.s.actorOf(pr),
        action: 'schedule.create',
        target_type: 'schedule',
        target_id: sid,
        thread_id: thread,
        result: 'ok',
        after: { title, agent_id: agent, repeat: describeRepeat(rule), tz, enabled, next_at: next },
      });
      return sid;
    })();
    this.changed(id);
    return { schedule: this.toSchedule(this.row(id)) };
  }

  update(pr: Principal, id: string, body: Record<string, unknown>, t = now()): { schedule: Schedule } {
    this.s.requireMaster(pr, 'schedule.update', { target_type: 'schedule', target_id: id });
    const cur = this.row(id);
    const curRule = safeRepeat(cur.repeat);
    const rule = body.repeat === undefined ? curRule : repeatOf(body.repeat);
    if (!rule) throw new ApiError(400, 'bad_repeat', 'stored repeat is broken — send a new repeat');
    const tz = body.tz === undefined ? (cur.tz as string) : tzOf(body.tz);
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new ApiError(400, 'bad_request', 'enabled must be a boolean');
    const enabled = body.enabled === undefined ? !!cur.enabled : (body.enabled as boolean);
    const next = {
      title: body.title === undefined ? (cur.title as string) : str(body.title, 'title', SCHEDULE_MAX.title),
      body: body.body === undefined ? (cur.body as string) : str(body.body, 'body', this.bodyMax()),
      ...(body.thread_id !== undefined || body.agent_id !== undefined
        ? this.checkTarget(body.thread_id ?? cur.thread_id, body.agent_id ?? cur.agent_id)
        : { thread: cur.thread_id as string, agent: cur.agent_id as string }),
    };
    // 다음 회차 — 켜짐 + (규칙·시간대가 바뀌었거나 방금 켰거나 비어 있으면) 지금부터 다시 · 꺼지면 비움 · 그 밖은 그대로
    const ruleChanged = JSON.stringify(rule) !== cur.repeat || tz !== cur.tz;
    const nextAt = !enabled ? null : ruleChanged || !cur.enabled || cur.next_at == null ? nextAfter(rule, tz, t) : (cur.next_at as number);
    this.s.db.transaction(() => {
      this.s.db
        .prepare('UPDATE schedules SET title = ?, body = ?, thread_id = ?, agent_id = ?, repeat = ?, tz = ?, enabled = ?, next_at = ?, updated_at = ? WHERE id = ?')
        .run(next.title, next.body, next.thread, next.agent, JSON.stringify(rule), tz, enabled ? 1 : 0, nextAt, t, id);
      this.s.audit({
        actor: this.s.actorOf(pr),
        action: 'schedule.update',
        target_type: 'schedule',
        target_id: id,
        thread_id: next.thread,
        result: 'ok',
        before: { title: cur.title, thread_id: cur.thread_id, agent_id: cur.agent_id, repeat: curRule ? describeRepeat(curRule) : null, tz: cur.tz, enabled: !!cur.enabled },
        after: { title: next.title, thread_id: next.thread, agent_id: next.agent, repeat: describeRepeat(rule), tz, enabled, next_at: nextAt },
      });
    })();
    this.changed(id);
    return { schedule: this.toSchedule(this.row(id)) };
  }

  /** 지우기 — 소프트(deleted_at · 회차 기록은 남음) */
  remove(pr: Principal, id: string, t = now()): { ok: true; id: string } {
    this.s.requireMaster(pr, 'schedule.delete', { target_type: 'schedule', target_id: id });
    const cur = this.row(id);
    this.s.db.transaction(() => {
      this.s.db.prepare('UPDATE schedules SET deleted_at = ?, enabled = 0, next_at = NULL, updated_at = ? WHERE id = ?').run(t, t, id);
      this.s.audit({ actor: this.s.actorOf(pr), action: 'schedule.delete', target_type: 'schedule', target_id: id, thread_id: cur.thread_id, result: 'ok', before: { title: cur.title } });
    })();
    this.changed(id);
    return { ok: true, id };
  }

  /** 지금 한 번 실행(마스터) — 다음 회차는 안 바꾼다 · busy 규칙은 같다 · 회차 기록 manual */
  runNow(pr: Principal, id: string, t = now()): { run: ScheduleRun; schedule: Schedule } {
    this.s.requireMaster(pr, 'schedule.run', { target_type: 'schedule', target_id: id });
    const r = this.row(id);
    const run = this.fire(r, { due: null, manual: true, t });
    this.s.audit({
      actor: this.s.actorOf(pr),
      action: 'schedule.run',
      target_type: 'schedule',
      target_id: id,
      thread_id: r.thread_id,
      result: run.status === 'failed' ? 'failed' : 'ok',
      reason: run.reason,
      after: { status: run.status, message_seq: run.message_seq },
    });
    return { run, schedule: this.toSchedule(this.row(id)) };
  }

  // ── 쏘기 ──
  /** 직전 회차가 안 끝났나 — 그 글의 이 에이전트 배달이 대기·임대 중이거나 그 글이 부른 실행이 대기·도는 중 */
  private busy(r: Row): boolean {
    if (r.last_seq == null) return false;
    const d = this.s.db.prepare("SELECT 1 FROM deliveries WHERE message_seq = ? AND recipient_id = ? AND status IN ('pending','leased') LIMIT 1").get(r.last_seq, r.agent_id);
    if (d) return true;
    const run = this.s.db.prepare("SELECT 1 FROM runs WHERE trigger_seq = ? AND agent_id = ? AND state IN ('queued','running') LIMIT 1").get(r.last_seq, r.agent_id);
    return !!run;
  }

  private record(r: Row, x: { t: number; due: number | null; status: RunStatus; reason: string | null; seq: number | null; missed?: number; manual: boolean }): ScheduleRun {
    const info = this.s.db
      .prepare('INSERT INTO schedule_runs (schedule_id, fired_at, due_at, message_seq, status, reason, missed, manual) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.id, x.t, x.due, x.seq, x.status, x.reason, x.missed ?? 0, x.manual ? 1 : 0);
    return {
      id: Number(info.lastInsertRowid),
      schedule_id: r.id,
      fired_at: x.t,
      due_at: x.due,
      message_seq: x.seq,
      thread_id: x.seq != null ? r.thread_id : null,
      status: x.status,
      reason: x.reason,
      missed: x.missed ?? 0,
      manual: x.manual,
    };
  }

  /** 한 회차 — 글을 올리고(배달은 core 가 만든다) 기록한다. 예외를 밖으로 내지 않는다 */
  private fire(r: Row, o: { due: number | null; manual: boolean; t: number }): ScheduleRun {
    let status: RunStatus = 'fired';
    let reason: string | null = null;
    let seq: number | null = null;
    if (this.busy(r)) {
      status = 'skipped';
      reason = 'busy';
    } else {
      const agent = this.s.getParticipant(r.agent_id);
      if (!agent || agent.kind !== 'agent') {
        status = 'failed';
        reason = 'agent_unavailable';
      } else {
        // 에이전트 명의 — 토큰 길과 같은 권한 꼴이지만 scopes 가 비어 어댑터 경로는 못 탄다 · 감사의 작업자는 모듈
        const pr: Principal = { participant: agent, via: 'token', scopes: [], actor: SCHEDULE_ACTOR };
        const head = tr(this.s.lang(), 'srv.schedule.head', { title: r.title, at: fmtAt(o.due ?? o.t, r.tz) });
        try {
          const res = this.s.postMessage(
            pr,
            r.thread_id,
            { client_key: `schedule:${r.id}:${newId('f')}`, body: `${head}\n${r.body}`, source_kind: 'observation', recipients: [r.agent_id] },
            { selfWake: true },
          );
          seq = res.message.seq;
          if (res.invoke_paused) {
            status = 'skipped';
            reason = 'invoke_paused';
          }
        } catch (e) {
          status = 'failed';
          reason = e instanceof ApiError ? e.code : 'error';
          if (!(e instanceof ApiError)) console.error(`[schedule] ${r.id} 쏘기 오류 (${(e as Error).message})`);
        }
      }
    }
    const run = this.s.db.transaction(() => {
      const x = this.record(r, { t: o.t, due: o.due, status, reason, seq, manual: o.manual });
      this.s.db
        .prepare(`UPDATE schedules SET last_at = ?, last_status = ?, last_reason = ?${seq != null ? ', last_seq = ?' : ''} WHERE id = ?`)
        .run(...(seq != null ? [o.t, status, reason, seq, r.id] : [o.t, status, reason, r.id]));
      if (!o.manual)
        this.s.audit({
          actor: SCHEDULE_ACTOR,
          action: 'schedule.fire',
          target_type: 'schedule',
          target_id: r.id,
          thread_id: r.thread_id,
          result: status === 'failed' ? 'failed' : 'ok',
          reason,
          after: { status, message_seq: seq, due_at: o.due },
        });
      return x;
    })();
    this.changed(r.id);
    return run;
  }

  /**
   * 때가 된 일정을 쏜다 — 타이머가 주기마다 부르고, 시험은 시각을 넣어 직접 부른다(가짜 시계).
   * 일정마다: 밀린 회차를 정리해(마지막 하나만 쏨 · 앞의 것은 skipped missed 한 줄) 다음 회차를 먼저 적고 쏜다(쏘기가 실패해도 같은 회차를 다시 쏘지 않게).
   */
  tick(t = now()): ScheduleRun[] {
    const due = this.s.db.prepare('SELECT * FROM schedules WHERE enabled = 1 AND deleted_at IS NULL AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at, id').all(t) as Row[];
    const out: ScheduleRun[] = [];
    for (const r of due) {
      try {
        const rule = safeRepeat(r.repeat);
        if (!rule) {
          this.s.db.prepare("UPDATE schedules SET next_at = NULL, last_at = ?, last_status = 'failed', last_reason = 'bad_repeat' WHERE id = ?").run(t, r.id);
          out.push(this.s.db.transaction(() => this.record(r, { t, due: r.next_at, status: 'failed', reason: 'bad_repeat', seq: null, manual: false }))());
          this.changed(r.id);
          continue;
        }
        const c = catchUp(rule, r.tz, r.next_at, t);
        this.s.db.prepare('UPDATE schedules SET next_at = ? WHERE id = ?').run(c.next, r.id);
        if (c.missed > 0) out.push(this.record(r, { t, due: r.next_at, status: 'skipped', reason: 'missed', seq: null, missed: c.missed, manual: false }));
        out.push(this.fire(r, { due: c.at, manual: false, t }));
      } catch (e) {
        console.error(`[schedule] ${r.id} 처리 실패 (${(e as Error).message})`);
      }
    }
    return out;
  }
}
