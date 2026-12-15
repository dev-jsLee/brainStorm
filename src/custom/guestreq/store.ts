// 손님 요청함 모듈(guestreq · 마스터 #3030) — 손님 bs(계정별 인스턴스)의 에이전트가 request_host 로 올린 기능·권한 요청을
// 운영자 bs 한곳에 모아 마스터가 보고 답한다. 올리기는 에이전트(백구의 MCP 중계 · 가져오기 스크립트)만, 답은 마스터와 에이전트.
// 운영자 bs 전용 커스텀 모듈 — BRAINSTORM_CUSTOM_MODULES 가 허용해야 보이고 all 에 안 들어간다(docs/MODULES.md 8절).
import { ApiError, now, optInt, type Principal, type Row, type Store } from '../../store.js';

export const GUESTREQ_KINDS = ['feature', 'permission', 'bug', 'other'] as const;
export const GUESTREQ_STATUSES = ['접수', '승인', '반려', '완료', '보류'] as const;
/** 아직 운영자 손이 필요한 상태 — 화면 배지 수 */
export const GUESTREQ_OPEN = ['접수', '보류'] as const;
export type GuestReqKind = (typeof GUESTREQ_KINDS)[number];
export type GuestReqStatus = (typeof GUESTREQ_STATUSES)[number];

export const GUESTREQ_MAX = { guest: 64, agent: 128, title: 120, detail: 4000, owner_request: 1000, answer: 2000, thread_id: 64 } as const;
const ID_RE = /^GR-\d{3,9}$/;
const LIST_MAX = 500;

export interface GuestRequest {
  id: string;
  created_at: number;
  guest: string;
  agent: string;
  kind: GuestReqKind;
  title: string;
  detail: string;
  owner_request: string;
  status: GuestReqStatus;
  answer: string;
  answered_at: number | null;
  answered_by: string | null;
  notify_thread_id: string | null;
  notify_seq: number | null;
}

export const GUESTREQ_SQL = `
CREATE TABLE guest_requests (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  guest TEXT NOT NULL,
  agent TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  owner_request TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '접수',
  answer TEXT NOT NULL DEFAULT '',
  answered_at INTEGER,
  answered_by TEXT,
  notify_thread_id TEXT,
  notify_seq INTEGER
);
CREATE INDEX guest_requests_status ON guest_requests(status);
CREATE INDEX guest_requests_guest ON guest_requests(guest);
`;

/** 문자열 칸 — 없으면 dflt(undefined 면 필수) · 길이 넘으면 413 too_large(core reqString 과 같은 꼴) */
function str(v: unknown, name: string, max: number, dflt?: string): string {
  if (v === undefined || v === null) {
    if (dflt === undefined) throw new ApiError(400, 'bad_request', `${name} required`);
    return dflt;
  }
  if (typeof v !== 'string') throw new ApiError(400, 'bad_request', `${name} must be a string`);
  const s = v.trim();
  if (!s && dflt === undefined) throw new ApiError(400, 'bad_request', `${name} required`);
  if (s.length > max) throw new ApiError(413, 'too_large', `${name} exceeds ${max} chars`);
  return s;
}

function oneOf<T extends string>(v: unknown, name: string, all: readonly T[]): T {
  if (typeof v !== 'string' || !(all as readonly string[]).includes(v)) throw new ApiError(400, 'bad_request', `${name}: ${all.join(' | ')}`);
  return v as T;
}

/** 감사 칸에는 답 앞머리만 */
const clip = (s: string) => (s.length > 200 ? s.slice(0, 200) + '…' : s);

function toReq(r: Row): GuestRequest {
  return {
    id: r.id,
    created_at: r.created_at,
    guest: r.guest,
    agent: r.agent,
    kind: r.kind,
    title: r.title,
    detail: r.detail,
    owner_request: r.owner_request,
    status: r.status,
    answer: r.answer,
    answered_at: r.answered_at ?? null,
    answered_by: r.answered_by ?? null,
    notify_thread_id: r.notify_thread_id ?? null,
    notify_seq: r.notify_seq ?? null,
  };
}

export class GuestReqStore {
  constructor(readonly s: Store) {}

  /**
   * 권한 — 여기 한곳뿐이다.
   *   view   : 마스터(쿠키) · 에이전트(토큰)
   *   create · notify : 에이전트만(마스터 쿠키는 403 agents_only) — 손님 요청은 백구의 중계·가져오기로만 들어온다
   *   answer : 마스터 · 에이전트(백구가 처리하고 답할 때)
   */
  gate(pr: Principal, action: 'view' | 'create' | 'notify' | 'answer', id?: string) {
    const p = pr.participant;
    const master = !!p.is_master && pr.via === 'cookie';
    const agent = p.kind === 'agent' && pr.via === 'token';
    const target = { action: `guestreq.${action}`, target_type: 'guest_request', target_id: id ?? null };
    if ((action === 'create' || action === 'notify') && !agent) this.s.deny(pr, new ApiError(403, 'agents_only'), { ...target, reason: 'agents_only' });
    if (!master && !agent) this.s.deny(pr, new ApiError(403, 'forbidden'), { ...target, reason: 'master_or_agent_only' });
  }

  private row(id: string): Row {
    const r = this.s.db.prepare('SELECT * FROM guest_requests WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw new ApiError(404, 'no_guest_request');
    return r;
  }

  private notice(id: string, status: string) {
    this.s.emit({ notice: { t: 'guestreq', id, status }, threadId: null });
  }

  /** 다음 번호 — GR-001 꼴(세 자리 이상) · 가져온 번호 뒤로 */
  private nextId(): string {
    const r = this.s.db
      .prepare("SELECT MAX(CAST(substr(id, 4) AS INTEGER)) AS n FROM guest_requests WHERE id GLOB 'GR-[0-9]*'")
      .get() as { n: number | null };
    return `GR-${String((r.n ?? 0) + 1).padStart(3, '0')}`;
  }

  create(pr: Principal, body: Record<string, unknown>): { request: GuestRequest } {
    this.gate(pr, 'create');
    const guest = str(body.guest, 'guest', GUESTREQ_MAX.guest);
    const agent = str(body.agent, 'agent', GUESTREQ_MAX.agent, '');
    const kind = oneOf(body.kind ?? 'other', 'kind', GUESTREQ_KINDS);
    const title = str(body.title, 'title', GUESTREQ_MAX.title);
    const detail = str(body.detail, 'detail', GUESTREQ_MAX.detail);
    const owner = str(body.owner_request, 'owner_request', GUESTREQ_MAX.owner_request, '');
    const status = body.status === undefined ? '접수' : oneOf(body.status, 'status', GUESTREQ_STATUSES);
    const answer = str(body.answer, 'answer', GUESTREQ_MAX.answer, '');
    const nThread = body.notify_thread_id == null ? null : str(body.notify_thread_id, 'notify_thread_id', GUESTREQ_MAX.thread_id);
    const nSeq = optInt(body.notify_seq, 'notify_seq');
    const created = optInt(body.created_at, 'created_at') ?? now();
    if (created <= 0) throw new ApiError(400, 'bad_request', 'created_at must be ms since epoch');
    let id: string | null = null;
    if (body.id !== undefined && body.id !== null) {
      if (typeof body.id !== 'string' || !ID_RE.test(body.id)) throw new ApiError(400, 'bad_request', 'id: GR-<number> (e.g. GR-001)');
      id = body.id;
    }
    const out = this.s.db.transaction(() => {
      if (id && this.s.db.prepare('SELECT 1 FROM guest_requests WHERE id = ?').get(id)) {
        this.s.audit({ actor: this.s.actorOf(pr), action: 'guestreq.create', target_type: 'guest_request', target_id: id, result: 'noop', reason: 'duplicate' });
        return null;
      }
      const rid = id ?? this.nextId();
      this.s.db
        .prepare(
          `INSERT INTO guest_requests (id, created_at, guest, agent, kind, title, detail, owner_request, status, answer, notify_thread_id, notify_seq)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(rid, created, guest, agent, kind, title, detail, owner, status, answer, nThread, nSeq);
      this.s.audit({
        actor: this.s.actorOf(pr),
        action: 'guestreq.create',
        target_type: 'guest_request',
        target_id: rid,
        result: 'ok',
        after: { guest, agent, kind, status, imported: !!id },
      });
      return rid;
    })();
    if (!out) throw new ApiError(409, 'duplicate', `${id} already exists`);
    this.notice(out, status);
    return { request: toReq(this.row(out)) };
  }

  /** 알림 글 번호를 나중에 적는다 — 중계가 운영자 bs 에 알림 글을 올린 뒤 */
  setNotify(pr: Principal, id: string, body: Record<string, unknown>): { request: GuestRequest } {
    this.gate(pr, 'notify', id);
    const cur = this.row(id);
    const seq = optInt(body.seq, 'seq');
    if (seq === null || seq <= 0) throw new ApiError(400, 'bad_request', 'seq required');
    const th = body.thread_id == null ? null : str(body.thread_id, 'thread_id', GUESTREQ_MAX.thread_id);
    this.s.db.transaction(() => {
      this.s.db.prepare('UPDATE guest_requests SET notify_thread_id = ?, notify_seq = ? WHERE id = ?').run(th, seq, id);
      this.s.audit({
        actor: this.s.actorOf(pr),
        action: 'guestreq.notify',
        target_type: 'guest_request',
        target_id: id,
        thread_id: th,
        result: 'ok',
        before: { thread_id: cur.notify_thread_id ?? null, seq: cur.notify_seq ?? null },
        after: { thread_id: th, seq },
      });
    })();
    this.notice(id, cur.status);
    return { request: toReq(this.row(id)) };
  }

  list(pr: Principal, q: { status?: string; guest?: string }) {
    this.gate(pr, 'view');
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.status) {
      if (q.status === 'open') where.push(`status IN (${GUESTREQ_OPEN.map(() => '?').join(',')})`), args.push(...GUESTREQ_OPEN);
      else where.push('status = ?'), args.push(oneOf(q.status, 'status', [...GUESTREQ_STATUSES, 'open'] as const));
    }
    if (q.guest) where.push('guest = ?'), args.push(str(q.guest, 'guest', GUESTREQ_MAX.guest));
    const rows = this.s.db
      .prepare(`SELECT * FROM guest_requests ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, id DESC LIMIT ${LIST_MAX}`)
      .all(...args) as Row[];
    const counts = Object.fromEntries(GUESTREQ_STATUSES.map((s) => [s, 0])) as Record<string, number>;
    for (const r of this.s.db.prepare('SELECT status, COUNT(*) AS n FROM guest_requests GROUP BY status').all() as Row[]) counts[r.status] = r.n;
    const guests = (this.s.db.prepare('SELECT DISTINCT guest FROM guest_requests ORDER BY guest').all() as Row[]).map((r) => r.guest as string);
    return { requests: rows.map(toReq), counts, open: GUESTREQ_OPEN.reduce((n, s) => n + (counts[s] ?? 0), 0), guests };
  }

  get(pr: Principal, id: string): { request: GuestRequest } {
    this.gate(pr, 'view', id);
    return { request: toReq(this.row(id)) };
  }

  /** 답 — 상태와 답 한 줄. answer 를 안 주면 앞 답을 둔다 */
  answer(pr: Principal, id: string, body: Record<string, unknown>): { request: GuestRequest } {
    this.gate(pr, 'answer', id);
    const cur = this.row(id);
    const status = oneOf(body.status, 'status', GUESTREQ_STATUSES);
    const answer = body.answer === undefined ? (cur.answer as string) : str(body.answer, 'answer', GUESTREQ_MAX.answer, '');
    const t = now();
    this.s.db.transaction(() => {
      this.s.db.prepare('UPDATE guest_requests SET status = ?, answer = ?, answered_at = ?, answered_by = ? WHERE id = ?').run(status, answer, t, pr.participant.id, id);
      this.s.audit({
        actor: this.s.actorOf(pr),
        action: 'guestreq.answer',
        target_type: 'guest_request',
        target_id: id,
        result: 'ok',
        before: { status: cur.status, answer: clip(cur.answer) },
        after: { status, answer: clip(answer) },
      });
    })();
    this.notice(id, status);
    return { request: toReq(this.row(id)) };
  }
}
