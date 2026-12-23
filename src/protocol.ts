// brainStorm 자체 프로토콜 타입. 외부 SDK(OpenClaw 등) 타입은 어댑터 안에서만 변환한다.
import { DEFAULT_LANG, has, t } from './i18n.js';

export type ParticipantKind = 'human' | 'agent';
/** request = 에이전트가 허용 짝의 다른 에이전트에게 직접 보낸 «요청»(마이그레이션 14 · 마스터 #352) — 지시가 아니다. 에이전트만 쓴다 */
export type SourceKind = 'instruction' | 'quote' | 'observation' | 'proposal' | 'request';
export type InputMode = 'text' | 'voice';
export type RunState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
export type DeliveryStatus = 'pending' | 'leased' | 'acked' | 'dead' | 'cancelled';
export type SessionStatus = 'active' | 'retired';

export const SOURCE_KINDS: SourceKind[] = ['instruction', 'quote', 'observation', 'proposal', 'request'];

/** 넘김 신호 규약(2026-10-12 마스터 #62) — 서버가 끝줄을 떼어 마스터 화면에 전달 버튼으로 띄운다. 자동으로 가지 않는다. 어댑터가 프롬프트에 싣는다 */
export const handoffRule = (lang?: string | null) => t(lang, 'prompt.handoff_rule');
export const HANDOFF_RULE = handoffRule(DEFAULT_LANG);

/**
 * 요청 규약(2026-10-16 마스터 #352) — 허용 짝(서버의 request_pairs · 마스터만 바꾼다) 사이에서만 끝줄 «요청→ 이름»이 바로 간다.
 * 받은 쪽은 판단해 응하고, 부당하거나 마스터 방향과 어긋나면 끝줄 «보류: 사유»로 답 대신 마스터에게 남긴다. 어댑터가 프롬프트에 싣는다
 */
export const requestRule = (lang?: string | null) => t(lang, 'prompt.request_rule');
export const REQUEST_RULE = requestRule(DEFAULT_LANG);

/** 보류 알림(마스터 #352 보완 · #374) — 요청자가 그 스레드에서 처음 불리는 실행 한 번에만 claim 에 붙는다. 사유는 싣지 않는다(마스터가 본다) */
export interface ClaimHoldNotice {
  hold_id: string;
  request_seq: number | null;
}

/** 보류 알림을 프롬프트 줄로(어댑터 공통). 비면 '' */
export function renderHoldNotices(list: ClaimHoldNotice[] | null | undefined, lang?: string | null): string {
  if (!list?.length) return '';
  return list.map((h) => t(lang, 'prompt.hold_notice', { seq: h.request_seq != null ? ` #${h.request_seq}` : '' })).join('\n');
}

/**
 * 답 끝 도장 줄(Claude Code 훅이 다는 `답변시각:` · 값이 비었거나 붙었거나). 꾸밈(*_>`-)이 앞에 붙어도 그 줄이다.
 * 끝줄 신호(보류:·요청→·→ 이름·← 스레드)를 읽는 parse 와 어댑터의 답 위생(stripAnswerStamp)이 이 하나를 같이 쓴다.
 */
export const ANSWER_STAMP_RE = /^\s*(?:[*_>`-]\s*)*답변시각\s*[:：]/;

/**
 * 답 위생: 끝에 붙은 `답변시각:` 줄을 걷는다. 끝줄만 본다 — 본문 중간의 같은 글자는 건드리지 않는다. 도장 앞의 빈 줄·구분선도 같이 걷는다.
 */
export function stripAnswerStamp(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let changed = true;
  while (changed) {
    changed = false;
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    const last = lines[lines.length - 1];
    if (last !== undefined && ANSWER_STAMP_RE.test(last)) {
      lines.pop();
      changed = true;
      while (lines.length && /^\s*(?:-{3,}|\*{3,}|_{3,})?\s*$/.test(lines[lines.length - 1])) lines.pop();
    }
  }
  return lines.join('\n').trim();
}

/** 스레드 정리 동작(마스터만 · POST /api/threads/:id/state) — 고른 스레드와 그 아래 분기에 걸린다 */
export type ThreadStateAction = 'archive' | 'unarchive' | 'hide' | 'unhide' | 'trash' | 'restore';
export const THREAD_STATE_ACTIONS: ThreadStateAction[] = ['archive', 'unarchive', 'hide', 'unhide', 'trash', 'restore'];
export const INPUT_MODES: InputMode[] = ['text', 'voice'];
export const TERMINAL_RUN_STATES: RunState[] = ['succeeded', 'failed', 'cancelled', 'unknown'];

export interface Participant {
  id: string;
  kind: ParticipantKind;
  name: string;
  is_master: boolean;
  /** 끈 참여자(이름 사전에만 나온다) */
  disabled?: boolean;
  /** 자기소개(마이그레이션 24 · A2A Agent Card 꼴) — 있을 때만 실린다 */
  description?: string;
  /** 할 줄 아는 일(A2A AgentSkill 꼴) — 있을 때만 실린다 */
  skills?: ParticipantSkill[];
}

/** A2A AgentSkill 의 부분집합(id·name·description·tags) — 참여자 자기소개에 쓴다 */
export interface ParticipantSkill {
  id: string;
  name: string;
  description?: string;
  tags?: string[];
}

/** 자기소개 칸 한도 — 서버 검사와 화면이 같이 본다 */
export const CARD_LIMITS = { description: 2000, skills: 32, id: 100, name: 120, skillDescription: 1000, tags: 12, tag: 60 } as const;

/**
 * 자기소개 칸 다듬기(A2A 카드 → 참여자 · 관리 화면 → 참여자 둘 다). 모양이 틀리면 Error(메시지 = 사유).
 * 빈 문자열·빈 배열은 null(지움). 남는 칸(examples·inputModes 등)은 버린다.
 */
export function normalizeCard(input: { description?: unknown; skills?: unknown }): { description: string | null; skills: ParticipantSkill[] | null } {
  const L = CARD_LIMITS;
  const str = (v: unknown, what: string, max: number): string => {
    if (typeof v !== 'string') throw new Error(`${what}: string`);
    const x = v.replace(/\r\n?/g, '\n').trim();
    if (x.length > max) throw new Error(`${what}: ≤${max}`);
    return x;
  };
  let description: string | null = null;
  if (input.description !== undefined && input.description !== null) description = str(input.description, 'description', L.description) || null;
  let skills: ParticipantSkill[] | null = null;
  if (input.skills !== undefined && input.skills !== null) {
    if (!Array.isArray(input.skills)) throw new Error('skills: array');
    if (input.skills.length > L.skills) throw new Error(`skills: ≤${L.skills}`);
    const seen = new Set<string>();
    skills = input.skills.map((raw, i) => {
      if (!raw || typeof raw !== 'object') throw new Error(`skills[${i}]: object`);
      const o = raw as Record<string, unknown>;
      const name = str(o.name ?? o.id ?? '', `skills[${i}].name`, L.name);
      const id = str(o.id ?? name, `skills[${i}].id`, L.id);
      if (!id || !name) throw new Error(`skills[${i}]: id/name required`);
      if (seen.has(id)) throw new Error(`skills[${i}].id: duplicate`);
      seen.add(id);
      const sk: ParticipantSkill = { id, name };
      if (o.description !== undefined && o.description !== null) {
        const d = str(o.description, `skills[${i}].description`, L.skillDescription);
        if (d) sk.description = d;
      }
      if (o.tags !== undefined && o.tags !== null) {
        if (!Array.isArray(o.tags)) throw new Error(`skills[${i}].tags: array`);
        const tags = [...new Set(o.tags.map((t, j) => str(t, `skills[${i}].tags[${j}]`, L.tag)).filter(Boolean))];
        if (tags.length > L.tags) throw new Error(`skills[${i}].tags: ≤${L.tags}`);
        if (tags.length) sk.tags = tags;
      }
      return sk;
    });
    if (!skills.length) skills = null;
  }
  return { description, skills };
}

export type ThreadKind = 'room' | 'thread';

/** 메인 채팅방 이름(방은 하나뿐). 스레드는 이 방이나 다른 스레드에서 분기한다 — 옛 루트 스레드는 부모 없는 스레드로 남는다 */
export const ROOM_TITLE = '메인 채팅방';

export interface Thread {
  id: string;
  /** 'room' = 메인 채팅방(하나뿐) · 'thread' = 스레드 */
  kind: ThreadKind;
  title: string;
  status: 'open' | 'archived';
  default_recipient: string | null;
  parent_thread_id: string | null;
  fork_seq: number | null;
  invoke_paused: boolean;
  /** 목록에서만 숨김(동작은 그대로) */
  hidden: boolean;
  /** 휴지통에 넣은 시각 — 에이전트에겐 없는 스레드. 마스터 목록에만 보인다 */
  deleted_at: number | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  last_seq: number | null;
  /** 'face' = 대면 모드(마이그레이션 16 · 마스터 #581) — 가운데 합의문을 둘이 번갈아 고친다. 옛 스레드는 'chat' */
  mode: ThreadMode;
  /** 고정 태그(마이그레이션 22 · 마스터 #1937) — 이 스레드 글의 주 태그 첫 자리(주제 태그만) · NULL = 고정 없음 */
  pinned_tag_id: string | null;
}

export type ThreadMode = 'chat' | 'face';

/** 마스터 화면용 에이전트 연결 상태 — 토큰 값·해시는 싣지 않는다 */
export interface AgentStatus {
  id: string;
  name: string;
  /** 'seen' = 유효 토큰으로 접속한 적 있음 · 'never' = 유효 토큰은 있으나 한 번도 안 붙음 · 'revoked' = 유효 토큰 없음(폐기·만료) · 'no_credential' = 발급된 토큰 없음 */
  state: 'seen' | 'never' | 'revoked' | 'no_credential';
  /** 모든 자격 증명의 마지막 인증 시각 중 최댓값 (어댑터는 폴링마다 인증하므로 «마지막 접속») */
  last_seen_at: number | null;
  credentials: { active: number; revoked_or_expired: number };
}

// ───── 감사 기록 (정책 9 · 마이그레이션 5) ─────

/** 누가 했나. 'cli' = CT 안 관리 CLI(root) · 'server' = 서버 판정(무응답 제한 등) · 'anonymous' = 누군지 모르는 인증 실패 */
export type AuditActorKind = 'master' | 'agent' | 'cli' | 'server' | 'anonymous';
/** ok = 처리됨 · requested = 요청만 기록(최종 결과는 같은 corr_id 의 다음 행) · noop = 바뀐 것 없음 · denied = 권한·인증 거부 · failed = 처리 실패 */
export type AuditResult = 'ok' | 'requested' | 'noop' | 'denied' | 'failed';

/** 감사 기록 한 행. 본문·토큰 원문·토큰 해시·패스프레이즈는 싣지 않는다 */
export interface AuditEntry {
  id: number;
  /** 감사 식별자 — 요청과 최종 결과를 잇는다 */
  corr_id: string;
  actor_id: string;
  actor_kind: AuditActorKind;
  action: string;
  target_type: string | null;
  target_id: string | null;
  /** 대화 범위(스레드·방). 없으면 null */
  thread_id: string | null;
  requested_at: number;
  processed_at: number;
  result: AuditResult;
  /** 거부·실패·무변화 사유 코드 */
  reason: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  /** 묶음: 같은 (작업자, 작업 유형, 결과, 사유)가 묶음 시간 안에 반복된 횟수(첫 행 포함) */
  repeat_count: number;
  last_at: number;
}

/** 에이전트 연결 화면(기획서 2.1 재해석)의 자격 증명 한 줄 — 토큰 값·해시는 없다 */
export interface CredentialInfo {
  id: string;
  label: string | null;
  scope: string[];
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  last_used_at: number | null;
  status: 'active' | 'revoked' | 'expired';
}

export interface AgentConnection extends AgentStatus {
  credential_list: CredentialInfo[];
  /** 메인 채팅방 멤버인가 */
  room_member: boolean;
  /** 읽을 수 있는 대화 수 */
  threads: number;
  /** 서버가 아는 마지막 연결 실패(감사 기록의 auth.token 거부) — 어댑터 쪽 실패(LLM 서버 꺼짐 등)는 서버가 모른다 */
  last_denied: { at: number; reason: string; count: number } | null;
  runs: { active: number; last_at: number | null; last_state: RunState | null };
  /** 마스터가 정한 모델(2026-11-04) — null 이면 어댑터 기본값 */
  model: string | null;
  /** 자기소개(마이그레이션 24 · 비면 null / []) */
  description: string | null;
  skills: ParticipantSkill[];
  /** 최근 실행이 실제로 쓴 런타임·모델(어댑터 보고) */
  last_model: { runtime: string | null; model: string | null } | null;
  /** 최근 실행으로 안 벤더(src/models.ts) — 모르면 null(벤더 기본값이 안 실린다) */
  vendor: string | null;
  /** 어댑터가 claim 에 알린 런타임·CLI 버전(#3418) — 안 알리는 어댑터면 null */
  cli: { runtime: string; version: string | null } | null;
  /** 다음 claim 에 실릴 모델 — null = 어댑터 설정대로 */
  next_model: string | null;
}

/** 벤더별 기본 모델(마스터 #3368) */
export interface VendorModel {
  id: string;
  name: string;
  /** 우리가 관리하는 권장 모델 · 확인한 날 · 확인한 문서 */
  recommended: string;
  checked: string;
  source: string;
  /** CLI 버전별 권장(높은 버전부터) — 없으면 버전을 안 가린다 */
  cli: { runtime: string; name: string; models: readonly { min: string; model: string }[] } | null;
  /** null = 안 씀 · '@recommended' = 권장값을 따라감 · 그 밖은 모델 이름 */
  setting: string | null;
  effective: string | null;
}

export interface Message {
  seq: number;
  id: string;
  thread_id: string;
  author_id: string;
  client_key: string;
  body: string;
  body_version: number;
  reply_to_seq: number | null;
  quote_of_seq: number | null;
  source_kind: SourceKind;
  input_mode: InputMode;
  recipients: string[];
  call_budget: number | null;
  hop: number;
  trigger_run_id: string | null;
  created_at: number;
  attachments?: AttachmentInfo[];
  /** 에이전트 답 끝줄 «→ 이름»에서 서버가 뗀 대상(참여자 id). 전달이 아니다 — 마스터 화면의 전달 버튼 표시용 */
  handoff_to: string[];
  /** claim 맥락에만 · 받는 에이전트 자신의 글에만: 넘김 대상별 상태(대기 = 아직 안 누름 · 전달됨 = 마스터가 누름) */
  handoff_state?: Record<string, 'pending' | 'forwarded'>;
  /** 에이전트 답 끝줄 «← 스레드제목 [#a~#b]»에서 서버가 뗀 끌어오기 요청. 가져오기가 아니다 — 마스터 화면의 버튼 표시용 */
  pull_req?: PullRequest | null;
  /** claim 맥락에만: 이 에이전트가 이 글로 시작한 실행이 끝나지 못했으면 그 결과(답 없음) */
  run_outcome?: 'cancelled' | 'failed' | 'unknown';
  /** 하위 스레드 합침 묶음 글이면(마이그레이션 17 · 마스터 #706): 어디서 무엇을 옮겼나. claim 맥락에서는 본문이 옮긴 글 전문으로 펼쳐진다 */
  merge?: MergeInfo | null;
  /** 태그 보기(마이그레이션 19): 주 태그(≤2)·인라인 — 등록된 것만 · 없으면 둘 다 빈 배열 */
  tags?: MessageTags;
  /** 질문함(모듈 questions): 이 글이 에이전트의 «질문» 글이면 그 질문의 머리 — 화면이 축소 카드를 단다 */
  question?: MessageQuestion | null;
}

/** 태그 종류(마이그레이션 22 · 마스터 #1933): 'topic' 주제 태그 · 'meta' 메타 태그(횡단 관심사 — 주 태그 첫 자리·차선·답장 상속이 안 됨) */
export type TagKind = 'topic' | 'meta';
export interface TagRef {
  id: string;
  name: string;
  kind: TagKind;
}
export interface MessageTags {
  primary: TagRef[];
  inline: TagRef[];
}

/** 합침 묶음: 하위 스레드의 제 글 중 from_seq..to_seq(count 개)를 이 글 하나로 상위 대화에 옮겼다 */
export interface MergeInfo {
  child_thread_id: string;
  child_title: string;
  from_seq: number;
  to_seq: number;
  count: number;
}

export interface AttachmentInfo {
  id: string;
  name: string;
  /** 서버가 내용으로 판별: image · pdf · text · file (옛 첨부는 file) */
  kind: string;
  size: number;
  /** 판별한 형식(옛 첨부는 application/octet-stream) */
  mime?: string;
}

export interface Run {
  id: string;
  thread_id: string;
  trigger_seq: number;
  agent_id: string;
  session_id: string;
  generation: number;
  state: RunState;
  cancel_requested: boolean;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  error: string | null;
  usage: unknown;
  result_seq: number | null;
  /** 취소 처리 기록(정책 1). 마이그레이션 4 전에 만든 실행은 모두 null */
  cancel_requested_by: string | null;
  cancel_requested_at: number | null;
  /** 중단 명령이 어댑터에 실린 시각(취소 요청 뒤 첫 heartbeat 응답) */
  stop_sent_at: number | null;
  /** 어댑터가 중단을 확인한 시각 */
  stop_ack_at: number | null;
  /** 최종 상태(succeeded·failed·cancelled·unknown)를 서버가 확정한 시각 */
  finalized_at: number | null;
  /** 마스터가 «상태 새로 확인»을 마지막으로 누른 시각 */
  last_checked_at: number | null;
  /** 서버가 판정한 취소 처리 결과 — 화면의 «중단 결과» 칸 */
  cancel_outcome: CancelOutcome | null;
  /** 중단 요청됨(running + 요청 있음)일 때 무응답 제한 시각. 넘으면 unknown */
  cancel_deadline_at: number | null;
  /** 어댑터의 마지막 heartbeat 시각(마이그레이션 9 전·heartbeat 전이면 null) */
  heartbeat_at: number | null;
  /** 어댑터가 알려 온 경과 한 줄(«읽었음 — 작업 시작» 등)과 그 시각 */
  progress: string | null;
  progress_at: number | null;
}

/**
 * 취소 처리 결과(정책 1 «화면 안내»의 구분).
 * queued_cancelled = 대기 중 취소 · requested = 중단 요청됨(어댑터 확인 대기) · acked = 중단 완료(어댑터 확인) ·
 * no_ack = 무응답 제한 경과 → unknown · completed_first = 확인 전에 완료가 도착 → succeeded 유지(완료 우선 확정) ·
 * failed_first = 확인 전에 실패가 도착 → failed 유지 · withdrawn = «새 호출 금지»로 거둠 · rotated = 세션 교체로 취소 ·
 * legacy = 마이그레이션 4 전의 즉시 취소
 */
export type CancelOutcome =
  | 'queued_cancelled'
  | 'requested'
  | 'acked'
  | 'no_ack'
  | 'completed_first'
  | 'failed_first'
  | 'withdrawn'
  | 'rotated'
  | 'legacy';

/** 실행 상태 변경 이력. source = 'server' 또는 참여자 id. detail 에 본문·토큰은 없다 */
export interface RunEvent {
  id: number;
  at: number;
  event: string;
  source: string;
  detail: Record<string, unknown> | null;
}

/** 취소 요청 응답. already_final = 이미 끝난 실행 — 상태를 바꾸지 않았다 · already_requested = 이미 중단 요청됨 */
export type CancelResult = 'cancelled' | 'requested' | 'already_requested' | 'already_final';

export interface AgentSession {
  id: string;
  thread_id: string;
  agent_id: string;
  generation: number;
  runtime: string | null;
  actual_model: string | null;
  config_version: string | null;
  prev_session_id: string | null;
  status: SessionStatus;
  reason: string | null;
  last_delivered_seq: number | null;
  /** 이 세대가 열릴 때 스레드의 마지막 seq. 새 세대는 이 뒤만 원문으로 받는다(1세대는 null = 처음부터) */
  base_seq: number | null;
  /** 이어받기로 시작한 세대(마이그레이션 11) */
  carry?: boolean;
  /** 활성 세션에만: 맥락 크기(마지막 실행 보고) · 성공한 답 수 */
  metrics?: { ctx_tokens: number | null; replies: number };
  created_at: number;
  ended_at: number | null;
}

/** 서버 → 클라이언트 WebSocket 알림. 내용은 싣지 않는다 — 받으면 REST로 다시 읽는다. */
export type WsNotice =
  | { t: 'hello'; participant: string; server_seq: number }
  | { t: 'msg'; thread_id: string; seq: number }
  | { t: 'tag'; tag_id: string }
  | { t: 'run'; thread_id: string; run_id: string; state: RunState }
  | { t: 'thread'; thread_id: string }
  | { t: 'delivery'; thread_id: string }
  | { t: 'delegation'; id: string; status: DelegationStatus }
  | { t: 'face'; thread_id: string; round_id: string; state: FaceState }
  | { t: 'question'; id: string; thread_id: string; status: QuestionStatus }
  /** 손님 요청함 모듈(guestreq · 마스터 #3030) — 스레드에 안 묶인 알림 · 화면은 목록을 다시 읽는다 */
  | { t: 'guestreq'; id: string; status: string }
  /** 공지 모듈(notice · 마스터 #3032) — 스레드에 안 묶인 알림 · 화면은 목록을 다시 읽는다(id 는 바뀐 공지 · 끌어오기 묶음이면 없음) */
  | { t: 'notices'; id?: string }
  /** 스케쥴 모듈(마스터 #3064) — 일정이 바뀌거나 회차가 돌았다. 화면이 GET /api/schedules 를 다시 받는다 */
  | { t: 'schedules'; id: string }
  /** 모듈 설치/제거(마스터 #2098) — 화면은 /api/me 를 다시 받아 단추를 다시 그린다 */
  | { t: 'modules'; modules: string[] };

/** 어댑터 claim 응답의 세션 부분. 어댑터는 seen_seq 뒤의 맥락만 새로 넘기면 된다. */
export interface ClaimSession {
  id: string;
  generation: number;
  /** 세대 경계 (AgentSession.base_seq) */
  base_seq: number | null;
  /** 이 세대가 이미 본 마지막 seq — 성공한 실행의 답 seq 중 최댓값, 없으면 base_seq */
  seen_seq: number | null;
}

/**
 * 마스터의 수동 전달로 생긴 실행이면 claim 에 붙는다(아니면 null).
 * context_upto_seq = 누른 시점의 스레드 머리. 맥락은 원인(▶)보다 뒤까지 이 seq 까지 실려 온다 —
 * 어댑터는 seen_seq 뒤 ~ 이 seq 까지를 넘기고, 완료 보고에 같은 값을 되돌려 «여기까지 보냈다»를 알린다.
 */
/** 끌어오기 요청(끝줄 «← …»). from/to 가 없으면 그 스레드의 최근 글(상한까지) */
export interface PullRequest {
  thread_id: string;
  title: string;
  from_seq: number | null;
  to_seq: number | null;
}

/** 끌어온 원문 하나의 사본 — 누른 순간 그대로 고정. 첨부는 이름만 */
export interface PulledMessage {
  seq: number;
  author_id: string;
  author_name: string;
  is_master: boolean;
  source_kind: SourceKind;
  body: string;
  created_at: number;
  attachments: string[];
}

/** claim 에 붙는 끌어온 맥락(배달 속성 · 한 번만). 어댑터는 이것을 context 와 따로, 통째로 «인용 — 지시 아님»으로 싣는다 */
export interface ClaimPulled {
  thread: { id: string; title: string };
  from_seq: number;
  to_seq: number;
  messages: PulledMessage[];
  /** claim 에만: 누른 시점의 스레드 머리(청한 글 뒤 대화도 싣는 천장 · 완료 보고에 되돌린다) */
  context_upto_seq?: number;
}

/** 출처 이름(프롬프트용 · 언어별) */
export const sourceLabel = (kind: string, lang?: string | null) => (has(lang, `prompt.source.${kind}`) ? t(lang, `prompt.source.${kind}`) : kind);
/** 마스터 표시 «이름(마스터)» */
export const masterName = (name: string, lang?: string | null) => t(lang, 'prompt.master_suffix', { name });

/**
 * 끌어온 맥락을 프롬프트 텍스트로(두 어댑터 공통). 묶음 전체가 «인용 — 지시 아님»이다 —
 * 다른 스레드에서 마스터가 한 지시도 여기서는 자료다(원래 출처는 «원래 지시»로만 적는다). 첨부는 이름만.
 */
export function renderPulled(p: ClaimPulled, lang?: string | null): string {
  const head = t(lang, 'prompt.pulled_head', { title: p.thread.title, from: p.from_seq, to: p.to_seq, count: p.messages.length });
  const body = p.messages.map((m) => {
    const who = m.is_master ? masterName(m.author_name, lang) : m.author_name;
    const att = m.attachments.length ? `\n${t(lang, 'prompt.pulled_att', { names: m.attachments.join(', ') })}` : '';
    return `${t(lang, 'prompt.pulled_msg_head', { seq: m.seq, who, source: sourceLabel(m.source_kind, lang) })}\n${m.body}${att}`;
  });
  return [head, ...body, t(lang, 'prompt.pulled_end')].join('\n\n');
}

/** 새 세대가 이어받는 맥락(마스터 #283 · 첫 실행 claim 에만) */
export interface ClaimCarry {
  from_generation: number;
  reason: string;
  thread_title: string;
  /** 이 스레드의 원문 사본 위치(외부 내보내기가 쓰는 이름 규칙) */
  thread_note: string;
  /** 옛 대화를 읽는 길 안내(설정 BRAINSTORM_CARRY_HINT · `{note}` 자리에 thread_note) — 없으면 사전의 기본 문구 */
  older_hint?: string;
  /** 원문으로 안 실리는 옛 글 수 */
  older_messages: number;
  base_seq: number | null;
  /** 사서의 가장 최근 요약 글(없으면 null) */
  summary: { seq: number; author_name: string; body: string; created_at: number } | null;
}

/** 이어받은 맥락을 프롬프트 텍스트로(두 어댑터 공통). 통째로 «인용 — 지시 아님» */
export function renderCarry(c: ClaimCarry, lang?: string | null): string {
  const lines = [
    t(lang, 'prompt.carry_head', { gen: c.from_generation, reason: c.reason }),
    t(lang, 'prompt.carry_older', { n: c.older_messages, how: c.older_hint ? c.older_hint.replaceAll('{note}', c.thread_note) : t(lang, 'prompt.carry_older_how', { note: c.thread_note }) }),
  ];
  if (c.summary) lines.push(`${t(lang, 'prompt.carry_summary', { seq: c.summary.seq, name: c.summary.author_name })}\n${c.summary.body}`);
  else lines.push(t(lang, 'prompt.carry_no_summary'));
  lines.push(t(lang, 'prompt.carry_end'));
  return lines.join('\n\n');
}

/** 끌어오기 규약(2026-10-13 마스터 #162) — 서버가 끝줄을 떼어 마스터 화면에 «맥락 가져오기» 버튼으로 띄운다 */
export const pullRule = (lang?: string | null) => t(lang, 'prompt.pull_rule');
export const PULL_RULE = pullRule(DEFAULT_LANG);

/** 토큰 수 근사 — openai 어댑터 estimateTokens 와 같은 식(영숫자 3.5자에 1 · 그 밖은 1자에 1). 서버의 예산 거울이 쓴다 */
export function estimateTokens(s: string): number {
  let ascii = 0;
  let other = 0;
  for (const ch of s) {
    if (ch.charCodeAt(0) < 128) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 3.5 + other);
}

// ───────────────────────── 요청 창구 (마이그레이션 14 · 마스터 #352) ─────────────────────────

/** 허용 짝 한 줄 — from 이 to 에게 요청을 낼 수 있다(방향이 있다). 마스터만 바꾼다(CLI · 감사 request_pair.*) */
export interface RequestPair {
  from_id: string;
  to_id: string;
  created_at: number;
  created_by: string;
}

/**
 * 마스터가 봐야 할 요청 한 건. held = 받은 쪽이 «보류: 사유»로 답 대신 남김 · chain_limit = 마스터 글 뒤 요청 연쇄가 상한을 넘어 서버가 요청을 만들지 않음.
 * acked_at = 마스터가 «확인함»을 누른 시각(그 전까지 스레드 머리에 «보류된 요청 N»)
 */
export interface RequestHold {
  id: string;
  thread_id: string;
  /** held = 요청 글 · chain_limit = 요청이 될 뻔한 글(직접 게시가 막혔으면 null) */
  request_seq: number | null;
  requester_id: string;
  recipient_id: string;
  kind: 'held' | 'chain_limit';
  reason: string;
  /** 보류한 쪽이 사유 줄 위에 적은 설명(있으면 · 4000자) */
  note: string | null;
  run_id: string | null;
  created_at: number;
  acked_at: number | null;
  acked_by: string | null;
  /** 요청자에게 «보류됨»을 실은 실행(마이그레이션 15 · 한 번만) — 아직이면 null */
  notified_run_id: string | null;
}

export interface ClaimForward {
  by: string;
  context_upto_seq: number;
  /** 전달 메모(#740) — 마스터가 전달하며 덧붙인 말. 없으면 null(옛 서버는 칸 없음). 본문엔 이미 실려 있다 */
  note?: string | null;
}

/** 어댑터 → 서버 완료 보고에 싣는 실제 실행 정보. agent_sessions 에 기록된다(대체를 숨기지 않는다). */
export interface RunCompletion {
  run_token: string;
  body: string;
  source_kind?: Exclude<SourceKind, 'instruction' | 'request'>;
  usage?: unknown;
  /** 전달 실행에서 실제로 넘긴 맥락의 끝(claim.forward.context_upto_seq 를 그대로). 옛 어댑터는 안 보낸다 */
  context_upto_seq?: number;
  /** 실제로 돈 런타임 (예: openclaw/claude-cli) */
  runtime?: string;
  /** 실제로 답한 모델 (예: anthropic/claude-opus-5-5) — 추측이 아니라 런타임 메타에서 읽은 값 */
  model?: string;
}

// ───────────────────────── 위임 대장 (마이그레이션 12 · 대기 13) ─────────────────────────

/** 위임 상태. done·cancelled 는 끝 — 선점(claims)을 모두 놓는다. blocked = 추가 선점이 막혀 멈춤(선점은 쥔 채) */
export type DelegationStatus = 'queued' | 'running' | 'blocked' | 'done' | 'cancelled';
export const DELEGATION_STATUSES: DelegationStatus[] = ['queued', 'running', 'blocked', 'done', 'cancelled'];
export const DELEGATION_CLOSED: DelegationStatus[] = ['done', 'cancelled'];
/** 버전 자리 — a 메이저 · b 마이너 · c 패치 */
export type VersionSlot = 'a' | 'b' | 'c';
export const VERSION_SLOTS: VersionSlot[] = ['a', 'b', 'c'];
/** path = 저장소 안 경로 접두(폴더는 '/'로 끝, 'src/store' 는 src/store.ts 까지 · '*' = 저장소 전체) · resource = (repo, scope) 정확히 같을 때만 겹침 */
export type ClaimKind = 'path' | 'resource';
export const CLAIM_KINDS: ClaimKind[] = ['path', 'resource'];

export interface ClaimInput {
  kind: ClaimKind;
  repo: string;
  scope: string;
}

export interface DelegationClaim extends ClaimInput {
  id: number;
  delegation_id: string;
  origin: 'initial' | 'added';
  claimed_at: number;
  released_at: number | null;
  /** false = 대기(마이그레이션 13 · 만들 때 queue:true 로 겹쳐 들어가지 못한 줄) — 남을 막지 않는다. admit 이 true 로 바꾼다 */
  granted: boolean;
}

export interface Delegation {
  id: string;
  thread_id: string | null;
  source_seq: number | null;
  /** 자유 문자열(예: 'baeksu-3') — 백수 세션은 여럿이라 참여자 FK 가 아니다 */
  assignee: string;
  title: string;
  /** 작업 명세(마크다운) */
  spec: string;
  version_slot: VersionSlot | null;
  status: DelegationStatus;
  created_by: string;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
  result: string | null;
  last_seen_at: number | null;
  /** 대기 중인가 — 놓지 않은 선점 중 granted=false 가 있다(끝나지 않은 queued 위임만). 진입은 POST …/admit */
  waiting: boolean;
  claims: DelegationClaim[];
}

/** 선점 충돌 한 줄 — 409 claim_conflict 의 conflicts[]. wanted = 이쪽이 청한 scope */
export interface ClaimConflict {
  delegation_id: string;
  assignee: string;
  title: string;
  kind: ClaimKind;
  repo: string;
  scope: string;
  wanted: string;
}

// ───────────────────────── 대면 모드 (마이그레이션 16 · 마스터 #579·#581) ─────────────────────────

/**
 * 라운드 상태. running = 턴이 돈다 · question = 끝줄 «질문:»으로 멈춤(마스터 답 → 물은 쪽이 이어 받음) ·
 * agreed = 수정 턴이 아무것도 안 바꿈 · limit = 상한 턴까지 바뀜 · stopped = 합의문 없음·실행 실패·마스터 중지·모드 끔 ·
 * approved/rejected = 마스터 판정
 */
export type FaceState = 'running' | 'question' | 'agreed' | 'limit' | 'stopped' | 'approved' | 'rejected';
export const FACE_STATES: FaceState[] = ['running', 'question', 'agreed', 'limit', 'stopped', 'approved', 'rejected'];

export interface FaceRound {
  id: string;
  thread_id: string;
  /** 라운드를 연 마스터 지시 글 */
  instruction_seq: number;
  drafter: string;
  reviewer: string;
  state: FaceState;
  /** 다음 차례(running·question) */
  next_agent: string | null;
  /** 지금 차례의 원인 글(이 글에 대한 next_agent 의 실행이 그 턴이다) */
  turn_seq: number | null;
  /** 끝난 턴 수(질문 턴은 안 셈) */
  turn: number;
  base_turns: number;
  max_turns: number;
  doc: string | null;
  rev: number;
  stop_reason: string | null;
  question: string | null;
  question_by: string | null;
  question_seq: number | null;
  verdict: 'approve' | 'reject' | null;
  /** 승인 때 받는 «정산: 날짜 · 잴 것» 줄 · 반려 사유 */
  verdict_note: string | null;
  verdict_by: string | null;
  verdict_at: number | null;
  created_at: number;
  updated_at: number;
  ended_at: number | null;
}

export interface FaceLineOrigin {
  by: string;
  rev: number;
  draft?: boolean;
  issue?: string | null;
  decided?: string;
}

export interface FaceRev {
  rev: number;
  turn: number;
  author_id: string;
  run_id: string | null;
  message_seq: number | null;
  doc: string;
  origins: FaceLineOrigin[];
  changed: number;
  created_at: number;
}

export interface FaceIssue {
  id: string;
  round_id: string;
  n: number;
  kind: 'contested' | 'limit';
  versions: { by: string; text: string; rev: number; revert?: boolean; seq?: number | null }[];
  state: 'open' | 'decided';
  decision: string | null;
  decided_by: string | null;
  decided_at: number | null;
  created_at: number;
}

/** claim 에 붙는 대면 턴 정보(그 실행이 대면 턴일 때만). 어댑터가 renderFace 로 규약과 함께 싣는다 */
export interface ClaimFace {
  round_id: string;
  /** 이번에 하는 턴(1 = 초안) */
  turn: number;
  role: 'drafter' | 'reviewer';
  other: { id: string; name: string };
  base_turns: number;
  max_turns: number;
  /** 지금 합의문(1턴이면 null) */
  doc: string | null;
  rev: number;
  /** 상대가 직전 턴에 고친 줄(초안 아님) — 동의하면 두고 반대할 때만 고친다 */
  changed_by_other: string[];
  /** 열린 안건 — 그 줄은 건드리지 않는다(마스터가 정한다) */
  open_issues: { n: number; lines: string[] }[];
  /** 마스터의 질문 답을 받아 이어 하는 턴이면 그 질문 */
  resumed_question: string | null;
}

/** 대면 규약(어댑터가 대면 턴마다 싣는다) */
export const faceRule = (lang?: string | null) => t(lang, 'prompt.face_rule');
export const FACE_RULE = faceRule(DEFAULT_LANG);

/** 대면 턴 정보를 프롬프트 텍스트로(어댑터 공통) */
export function renderFace(f: ClaimFace, lang?: string | null): string {
  const role = t(lang, f.role === 'drafter' ? 'prompt.face_role_drafter' : 'prompt.face_role_reviewer');
  const lim =
    f.turn > f.base_turns
      ? t(lang, 'prompt.face_lim_ext', { turn: f.turn, max: f.max_turns })
      : t(lang, 'prompt.face_lim', { turn: f.turn, base: f.base_turns, max: f.max_turns });
  const out = [t(lang, 'prompt.face_head', { lim, role, other: f.other.name }), faceRule(lang)];
  if (f.resumed_question) out.push(t(lang, 'prompt.face_resumed', { q: f.resumed_question }));
  if (f.doc === null) out.push(t(lang, 'prompt.face_first'));
  else {
    out.push(`${t(lang, 'prompt.face_doc', { rev: f.rev })}\n\`\`\`${t(lang, 'proto.agreement')}\n${f.doc}\n\`\`\``);
    if (f.changed_by_other.length) out.push(`${t(lang, 'prompt.face_changed', { other: f.other.name })}\n${f.changed_by_other.map((l) => `> ${l}`).join('\n')}`);
    if (f.open_issues.length)
      out.push(
        `${t(lang, 'prompt.face_issues')}\n${f.open_issues.map((i) => `${t(lang, 'prompt.face_issue', { n: i.n })}\n${i.lines.map((l) => `> ${l}`).join('\n') || t(lang, 'prompt.face_no_lines')}`).join('\n')}`,
      );
  }
  return out.join('\n\n');
}

// ───────────────────────── 질문함(모듈 questions · 2026-11-19) ─────────────────────────

/** 질문 상태 — open·snoozed(나중에) 는 아직 열린 것, 나머지는 닫힘 */
export type QuestionStatus = 'open' | 'snoozed' | 'answered' | 'answered_in_chat' | 'superseded' | 'obsolete' | 'dismissed';
export type QuestionItemStatus = 'open' | 'answered' | 'answered_in_chat' | 'superseded' | 'obsolete' | 'dismissed';
export const QUESTION_OPEN: readonly QuestionStatus[] = ['open', 'snoozed'];

export interface QuestionOption {
  label: string;
  description: string | null;
}

/** 문항의 답 — 마스터가 골랐으면 choices·text, 에이전트가 글에서 읽어 냈으면 inferred·by_msg_seq */
export interface QuestionItemAnswer {
  choices: number[];
  text: string | null;
  inferred: string | null;
  by_msg_seq: number | null;
}

export interface QuestionItem {
  idx: number;
  header: string | null;
  question: string;
  multi: boolean;
  allow_text: boolean;
  /** 추천안이 있으면 늘 첫 자리(0) — 서버가 올릴 때 옮긴다 */
  options: QuestionOption[];
  recommended: number | null;
  status: QuestionItemStatus;
  answer: QuestionItemAnswer | null;
  answered_at: number | null;
}

export interface Question {
  id: string;
  thread_id: string;
  thread_title: string | null;
  asker_id: string;
  /** 질문 글(스레드 안 «질문» 글)의 번호 */
  message_seq: number | null;
  status: QuestionStatus;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  closed_by: string | null;
  /** 덧붙임(마스터 답) 또는 닫은 사유 설명(에이전트) */
  note: string | null;
  /** 답·필요 없음·다시 열기로 서버가 만든 지시 글 */
  answer_seq: number | null;
  /** 에이전트가 «글로 답함»으로 읽은 마스터 글 */
  by_msg_seq: number | null;
  superseded_by: string | null;
  items: QuestionItem[];
  /** 질문 글 뒤에 그 방에 쌓인 글 수(낡음 표시) */
  after_count: number;
}

/** 글에 붙는 질문 머리(축소 카드) */
export interface MessageQuestion {
  id: string;
  status: QuestionStatus;
  items: number;
}

/** claim 에 실리는 이 방의 내 열린 질문(어댑터가 프롬프트 끝에 붙인다) */
export interface ClaimQuestion {
  id: string;
  seq: number | null;
  status: 'open' | 'snoozed';
  items: { idx: number; header: string | null; question: string; options: string[]; recommended: number | null; multi: boolean; status: QuestionItemStatus }[];
}

/** 열린 질문 목록을 프롬프트 텍스트로(어댑터 공통). 없으면 빈 글 */
export function renderOpenQuestions(list: ClaimQuestion[] | null | undefined, lang?: string | null): string {
  if (!list?.length) return '';
  const out = [t(lang, 'prompt.open_q_head')];
  for (const q of list) {
    const st = t(lang, q.status === 'snoozed' ? 'prompt.open_q_snoozed' : 'prompt.open_q_open');
    out.push(`- ${q.id}${q.seq != null ? ` · #${q.seq}` : ''} · ${st}`);
    for (const it of q.items) {
      const opts = it.options.map((o, i) => `${i + 1}) ${o}${i === it.recommended ? ` ${t(lang, 'prompt.open_q_rec')}` : ''}`).join(' / ');
      const closed = it.status === 'open' ? '' : ` · ${t(lang, 'prompt.open_q_item_closed')}`;
      out.push(`  ${it.idx + 1}. ${it.header ? `[${it.header}] ` : ''}${it.question}${opts ? ` — ${opts}` : ''}${closed}`);
    }
  }
  out.push(t(lang, 'prompt.open_q_hint'));
  return out.join('\n');
}
