// 공지 모듈(notice · 커스텀 public · 마스터 #3032) — 운영자 bs 에서 쓴 공지를 손님 bs 들에 띄운다.
// 한 모듈, 역할 둘(env BRAINSTORM_NOTICE_ROLE · store.cfg.moduleEnv 에서 읽는다):
//   publish(운영자 bs · 기본): 공지 쓰기·고치기·내리기 + 피드 GET /api/notices/feed?since=<rev>(머리 X-Notice-Key = 키 파일 내용일 때만)
//   subscribe(손님 bs): BRAINSTORM_NOTICE_FEED 를 주기마다 끌어와 같은 표에 담는다 · 읽기만 · 참여자별 읽음
// 공지 표는 두 역할이 같이 쓴다 — subscribe 는 운영자 쪽 행을 id·rev 그대로 비춘다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { ApiError, now, optInt, type Principal, type Row, type Store } from '../../store.js';

export const NOTICE_LEVELS = ['info', 'important'] as const;
export type NoticeLevel = (typeof NOTICE_LEVELS)[number];
export type NoticeRole = 'publish' | 'subscribe';
export const NOTICE_MAX = { title: 120, body: 8000, author: 128 } as const;
const FEED_MAX = 500;
const ID_RE = /^NT-\d{3,9}$/;

export interface Notice {
  id: string;
  rev: number;
  created_at: number;
  updated_at: number;
  title: string;
  body: string;
  level: NoticeLevel;
  pinned: boolean;
  expires_at: number | null;
  deleted_at: number | null;
  author: string;
}

export const NOTICE_SQL = `
CREATE TABLE notices (
  id TEXT PRIMARY KEY,
  rev INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  level TEXT NOT NULL DEFAULT 'info',
  pinned INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  deleted_at INTEGER,
  author TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX notices_rev ON notices(rev);
CREATE TABLE notice_reads (
  notice_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  read_at INTEGER NOT NULL,
  PRIMARY KEY (notice_id, participant_id)
);
CREATE TABLE notice_sync (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

/** 모듈 설정 — env(store.cfg.moduleEnv)에서 */
export interface NoticeConfig {
  role: NoticeRole;
  /** subscribe: 운영자 bs 의 피드 주소(예 http://127.0.0.1:8100/api/notices/feed) */
  feed: string;
  /** 두 역할 모두: 피드 키 파일(publish 는 비교 · subscribe 는 보냄) — 없으면 publish 의 피드는 꺼짐(404) */
  keyFile: string;
  /** subscribe: 끌어오는 주기(ms · 기본 60000 · 1000 아래는 1000) */
  pollMs: number;
}

export function noticeConfig(env: Record<string, string | undefined>): NoticeConfig {
  const role = (env.BRAINSTORM_NOTICE_ROLE ?? '').trim() || 'publish';
  if (role !== 'publish' && role !== 'subscribe') throw new Error(`BRAINSTORM_NOTICE_ROLE: publish | subscribe (받은 값 ${role})`);
  const poll = Number(env.BRAINSTORM_NOTICE_POLL_MS ?? '');
  return {
    role,
    feed: (env.BRAINSTORM_NOTICE_FEED ?? '').trim(),
    keyFile: (env.BRAINSTORM_NOTICE_KEY_FILE ?? '').trim(),
    pollMs: Number.isFinite(poll) && poll > 0 ? Math.max(1000, poll) : 60_000,
  };
}

/** 키 파일 내용(앞뒤 공백 뺌) — 없거나 비면 null */
export function readKey(file: string): string | null {
  if (!file) return null;
  try {
    const k = fs.readFileSync(file, 'utf8').trim();
    return k || null;
  } catch {
    return null;
  }
}

/** 상수 시간 비교 — 길이가 달라도 같은 시간(해시를 비교) */
export function sameKey(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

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

function level(v: unknown): NoticeLevel {
  if (typeof v !== 'string' || !(NOTICE_LEVELS as readonly string[]).includes(v)) throw new ApiError(400, 'bad_request', `level: ${NOTICE_LEVELS.join(' | ')}`);
  return v as NoticeLevel;
}

function bool(v: unknown, name: string): boolean {
  if (typeof v !== 'boolean') throw new ApiError(400, 'bad_request', `${name} must be a boolean`);
  return v;
}

/** 만료 — null(없음) 또는 ms */
function expires(v: unknown): number | null {
  if (v === null) return null;
  const n = optInt(v, 'expires_at');
  if (n !== null && n <= 0) throw new ApiError(400, 'bad_request', 'expires_at must be ms since epoch or null');
  return n;
}

export function toNotice(r: Row): Notice {
  return {
    id: r.id,
    rev: r.rev,
    created_at: r.created_at,
    updated_at: r.updated_at,
    title: r.title,
    body: r.body,
    level: r.level,
    pinned: !!r.pinned,
    expires_at: r.expires_at ?? null,
    deleted_at: r.deleted_at ?? null,
    author: r.author,
  };
}

const live = (n: Notice, t: number) => n.deleted_at === null && (n.expires_at === null || n.expires_at > t);

export class NoticeStore {
  readonly cfg: NoticeConfig;
  private timer: NodeJS.Timeout | null = null;
  private first: NodeJS.Timeout | null = null;
  private abort: AbortController | null = null;
  private failing = false;
  private stopped = false;
  /** 마지막 끌어오기 결과(시험·상태용) */
  lastPull: { at: number; ok: boolean; got: number; error?: string } | null = null;

  constructor(readonly s: Store) {
    this.cfg = noticeConfig(s.cfg.moduleEnv ?? process.env);
  }

  // ── 권한 ──
  /** 쓰기(만들기·고치기) = publish 의 마스터(쿠키)·에이전트(토큰) · 내리기 = publish 의 마스터만 · subscribe 는 모두 403 notice_readonly */
  private gateWrite(pr: Principal, action: 'create' | 'update' | 'delete', id?: string) {
    const target = { action: `notice.${action}`, target_type: 'notice', target_id: id ?? null };
    if (this.cfg.role !== 'publish') this.s.deny(pr, new ApiError(403, 'notice_readonly', 'this instance only subscribes to notices'), { ...target, reason: 'subscribe_role' });
    const p = pr.participant;
    const master = !!p.is_master && pr.via === 'cookie';
    const agent = p.kind === 'agent' && pr.via === 'token';
    if (action === 'delete' ? !master : !master && !agent) this.s.deny(pr, new ApiError(403, 'forbidden'), { ...target, reason: action === 'delete' ? 'master_only' : 'master_or_agent_only' });
  }

  private row(id: string): Row {
    const r = this.s.db.prepare('SELECT * FROM notices WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw new ApiError(404, 'no_notice');
    return r;
  }

  private nextRev(): number {
    return ((this.s.db.prepare('SELECT MAX(rev) AS n FROM notices').get() as { n: number | null }).n ?? 0) + 1;
  }

  private nextId(): string {
    const r = this.s.db.prepare("SELECT MAX(CAST(substr(id, 4) AS INTEGER)) AS n FROM notices WHERE id GLOB 'NT-[0-9]*'").get() as { n: number | null };
    return `NT-${String((r.n ?? 0) + 1).padStart(3, '0')}`;
  }

  private changed(id?: string) {
    this.s.emit({ notice: { t: 'notices', ...(id ? { id } : {}) }, threadId: null });
  }

  // ── 읽기 ──
  /** 목록 — publish 는 내리지 않은 것 전부(만료 표시) · subscribe 는 살아 있는 것만. 고정 먼저 · 최근 순 · 내 읽음 */
  list(pr: Principal) {
    const t = now();
    const me = pr.participant.id;
    const reads = new Set((this.s.db.prepare('SELECT notice_id FROM notice_reads WHERE participant_id = ?').all(me) as Row[]).map((r) => r.notice_id as string));
    const all = (this.s.db.prepare('SELECT * FROM notices WHERE deleted_at IS NULL ORDER BY pinned DESC, created_at DESC, id DESC').all() as Row[]).map(toNotice);
    const shown = this.cfg.role === 'publish' ? all : all.filter((n) => live(n, t));
    const notices = shown.map((n) => ({ ...n, expired: !live(n, t), read: reads.has(n.id) }));
    const unread = notices.filter((n) => !n.read && !n.expired);
    return {
      role: this.cfg.role,
      notices,
      unread: unread.length,
      /** 화면 위 띠에 띄울 것 — 안 읽은 중요·고정 */
      banner: unread.filter((n) => n.level === 'important' || n.pinned).map((n) => n.id),
      ...(this.cfg.role === 'subscribe' ? { sync: this.lastPull } : { feed: !!readKey(this.cfg.keyFile) }),
    };
  }

  /** 읽음 — 이 참여자만. 이미 읽었으면 그대로 */
  read(pr: Principal, id: string) {
    this.row(id);
    this.s.db.prepare('INSERT OR IGNORE INTO notice_reads (notice_id, participant_id, read_at) VALUES (?, ?, ?)').run(id, pr.participant.id, now());
    return this.list(pr);
  }

  readAll(pr: Principal) {
    const t = now();
    const ins = this.s.db.prepare('INSERT OR IGNORE INTO notice_reads (notice_id, participant_id, read_at) VALUES (?, ?, ?)');
    this.s.db.transaction(() => {
      for (const r of this.s.db.prepare('SELECT id FROM notices WHERE deleted_at IS NULL').all() as Row[]) ins.run(r.id, pr.participant.id, t);
    })();
    return this.list(pr);
  }

  // ── 쓰기(publish) ──
  create(pr: Principal, body: Record<string, unknown>): { notice: Notice } {
    this.gateWrite(pr, 'create');
    const title = str(body.title, 'title', NOTICE_MAX.title);
    const text = str(body.body, 'body', NOTICE_MAX.body, '');
    const lv = body.level === undefined ? 'info' : level(body.level);
    const pinned = body.pinned === undefined ? false : bool(body.pinned, 'pinned');
    const exp = body.expires_at === undefined ? null : expires(body.expires_at);
    const t = now();
    const author = pr.participant.name || pr.participant.id;
    const id = this.s.db.transaction(() => {
      const nid = this.nextId();
      this.s.db
        .prepare('INSERT INTO notices (id, rev, created_at, updated_at, title, body, level, pinned, expires_at, author) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(nid, this.nextRev(), t, t, title, text, lv, pinned ? 1 : 0, exp, author);
      this.s.audit({ actor: this.s.actorOf(pr), action: 'notice.create', target_type: 'notice', target_id: nid, result: 'ok', after: { title, level: lv, pinned, expires_at: exp } });
      return nid;
    })();
    this.changed(id);
    return { notice: toNotice(this.row(id)) };
  }

  update(pr: Principal, id: string, body: Record<string, unknown>): { notice: Notice } {
    this.gateWrite(pr, 'update', id);
    const cur = toNotice(this.row(id));
    if (cur.deleted_at !== null) throw new ApiError(409, 'notice_deleted');
    const next = {
      title: body.title === undefined ? cur.title : str(body.title, 'title', NOTICE_MAX.title),
      body: body.body === undefined ? cur.body : str(body.body, 'body', NOTICE_MAX.body, ''),
      level: body.level === undefined ? cur.level : level(body.level),
      pinned: body.pinned === undefined ? cur.pinned : bool(body.pinned, 'pinned'),
      expires_at: body.expires_at === undefined ? cur.expires_at : expires(body.expires_at),
    };
    this.s.db.transaction(() => {
      this.s.db
        .prepare('UPDATE notices SET rev = ?, updated_at = ?, title = ?, body = ?, level = ?, pinned = ?, expires_at = ? WHERE id = ?')
        .run(this.nextRev(), now(), next.title, next.body, next.level, next.pinned ? 1 : 0, next.expires_at, id);
      // 고치면 다시 알린다 — 읽음을 지워 띠·배지에 다시 뜬다(제목·본문이 바뀐 때만)
      if (next.title !== cur.title || next.body !== cur.body) this.s.db.prepare('DELETE FROM notice_reads WHERE notice_id = ?').run(id);
      this.s.audit({
        actor: this.s.actorOf(pr),
        action: 'notice.update',
        target_type: 'notice',
        target_id: id,
        result: 'ok',
        before: { title: cur.title, level: cur.level, pinned: cur.pinned, expires_at: cur.expires_at },
        after: { title: next.title, level: next.level, pinned: next.pinned, expires_at: next.expires_at },
      });
    })();
    this.changed(id);
    return { notice: toNotice(this.row(id)) };
  }

  /** 내리기 — 행은 남기고 deleted_at(피드로 손님 쪽에서도 내려간다) */
  remove(pr: Principal, id: string): { notice: Notice } {
    this.gateWrite(pr, 'delete', id);
    const cur = toNotice(this.row(id));
    if (cur.deleted_at === null) {
      const t = now();
      this.s.db.transaction(() => {
        this.s.db.prepare('UPDATE notices SET rev = ?, updated_at = ?, deleted_at = ? WHERE id = ?').run(this.nextRev(), t, t, id);
        this.s.audit({ actor: this.s.actorOf(pr), action: 'notice.delete', target_type: 'notice', target_id: id, result: 'ok', before: { title: cur.title } });
      })();
      this.changed(id);
    }
    return { notice: toNotice(this.row(id)) };
  }

  // ── 피드(publish) ──
  /** 키가 맞으면 rev > since 인 행(내린 것 포함 · rev 순 · 500) — 손님 쪽은 마지막 rev 를 다음 since 로 */
  feed(key: string | undefined, sinceRaw: string | undefined) {
    if (this.cfg.role !== 'publish') throw new ApiError(404, 'notice_feed_off');
    const want = readKey(this.cfg.keyFile);
    if (!want) throw new ApiError(404, 'notice_feed_off');
    if (typeof key !== 'string' || !key || !sameKey(key.trim(), want)) throw new ApiError(403, 'bad_notice_key');
    const since = sinceRaw === undefined || sinceRaw === '' ? 0 : Number(sinceRaw);
    if (!Number.isInteger(since) || since < 0) throw new ApiError(400, 'bad_request', 'since must be a non-negative integer');
    const rows = (this.s.db.prepare(`SELECT * FROM notices WHERE rev > ? ORDER BY rev LIMIT ${FEED_MAX}`).all(since) as Row[]).map(toNotice);
    const top = (this.s.db.prepare('SELECT MAX(rev) AS n FROM notices').get() as { n: number | null }).n ?? 0;
    return { notices: rows, rev: rows.length ? rows[rows.length - 1].rev : Math.max(since, top), more: rows.length === FEED_MAX };
  }

  // ── 끌어오기(subscribe) ──
  private cursor(): number {
    const r = this.s.db.prepare("SELECT v FROM notice_sync WHERE k = 'rev'").get() as { v: string } | undefined;
    return r ? Number(r.v) || 0 : 0;
  }

  /** 받은 행을 담는다 — 운영자 쪽 id·rev 그대로(없으면 넣고 있으면 덮음) · 읽음은 따로라 남는다(고친 공지는 운영자 쪽 rev 만 바뀜) */
  ingest(rows: unknown[], rev: number): number {
    const up = this.s.db.prepare(
      `INSERT INTO notices (id, rev, created_at, updated_at, title, body, level, pinned, expires_at, deleted_at, author)
       VALUES (@id, @rev, @created_at, @updated_at, @title, @body, @level, @pinned, @expires_at, @deleted_at, @author)
       ON CONFLICT(id) DO UPDATE SET rev = excluded.rev, created_at = excluded.created_at, updated_at = excluded.updated_at, title = excluded.title,
         body = excluded.body, level = excluded.level, pinned = excluded.pinned, expires_at = excluded.expires_at, deleted_at = excluded.deleted_at, author = excluded.author`,
    );
    const clearReads = this.s.db.prepare('DELETE FROM notice_reads WHERE notice_id = ?');
    let n = 0;
    this.s.db.transaction(() => {
      for (const x of rows) {
        const r = x as Record<string, unknown>;
        if (typeof r?.id !== 'string' || !ID_RE.test(r.id) || !Number.isInteger(r.rev)) continue;
        const prev = this.s.db.prepare('SELECT title, body FROM notices WHERE id = ?').get(r.id) as Row | undefined;
        const title = String(r.title ?? '').slice(0, NOTICE_MAX.title);
        const body = String(r.body ?? '').slice(0, NOTICE_MAX.body);
        // 같은 rev 가 다른 id 에 남아 있으면(운영자 쪽 DB 를 바꿔 끼운 경우) 걷어 낸다 — rev 는 유일
        this.s.db.prepare('DELETE FROM notices WHERE rev = ? AND id <> ?').run(r.rev, r.id);
        up.run({
          id: r.id,
          rev: r.rev,
          created_at: Number.isInteger(r.created_at) ? r.created_at : now(),
          updated_at: Number.isInteger(r.updated_at) ? r.updated_at : now(),
          title,
          body,
          level: (NOTICE_LEVELS as readonly unknown[]).includes(r.level) ? r.level : 'info',
          pinned: r.pinned ? 1 : 0,
          expires_at: Number.isInteger(r.expires_at) ? r.expires_at : null,
          deleted_at: Number.isInteger(r.deleted_at) ? r.deleted_at : null,
          author: String(r.author ?? '').slice(0, NOTICE_MAX.author),
        });
        if (prev && (prev.title !== title || prev.body !== body)) clearReads.run(r.id);
        n++;
      }
      this.s.db.prepare("INSERT INTO notice_sync (k, v) VALUES ('rev', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(String(rev));
    })();
    return n;
  }

  /** 한 번 끌어온다 — 실패는 조용히(연속 실패의 첫 번만 로그 한 줄) · 더 있으면(more) 이어서 */
  async pull(): Promise<number> {
    const c = this.cfg;
    let got = 0;
    try {
      if (!c.feed) throw new Error('BRAINSTORM_NOTICE_FEED 가 비었음');
      const key = readKey(c.keyFile);
      if (!key) throw new Error(`키 파일을 못 읽음(${c.keyFile || 'BRAINSTORM_NOTICE_KEY_FILE 비었음'})`);
      for (let i = 0; i < 20 && !this.stopped; i++) {
        this.abort = new AbortController();
        const u = new URL(c.feed);
        u.searchParams.set('since', String(this.cursor()));
        const res = await fetch(u, { headers: { 'X-Notice-Key': key, Accept: 'application/json' }, signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(10_000)]) });
        if (res.status !== 200) throw new Error(`피드 HTTP ${res.status}`);
        const j = (await res.json()) as { notices?: unknown[]; rev?: unknown; more?: unknown };
        if (!Array.isArray(j.notices) || !Number.isInteger(j.rev)) throw new Error('피드 응답 꼴이 다름');
        if (this.stopped) break;
        got += this.ingest(j.notices, j.rev as number);
        if (!j.more) break;
      }
      if (this.failing) console.error(`[notice] 피드 다시 됨 (${c.feed})`);
      this.failing = false;
      this.lastPull = { at: now(), ok: true, got };
      if (got) this.changed();
    } catch (e) {
      const msg = (e as Error).message;
      if (!this.failing && !this.stopped) console.error(`[notice] 피드 끌어오기 실패 — 다음 주기에 다시 (${msg})`);
      this.failing = true;
      this.lastPull = { at: now(), ok: false, got, error: msg };
    } finally {
      this.abort = null;
    }
    return got;
  }

  /** 설치될 때 — subscribe 면 바로 한 번 + 주기마다 */
  start() {
    if (this.cfg.role !== 'subscribe') return;
    this.stopped = false;
    this.first = setTimeout(() => void this.pull(), 0);
    this.timer = setInterval(() => void this.pull(), this.cfg.pollMs);
    this.first.unref();
    this.timer.unref();
  }

  stop() {
    this.stopped = true;
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = this.timer = null;
    this.abort?.abort();
  }
}
