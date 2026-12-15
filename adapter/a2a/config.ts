// A2A 어댑터 설정 — 환경변수에서 읽는다. 비밀(brainStorm 토큰 · 상대 인증 머리 값)은 원문을 코드·로그에 안 남긴다:
// 토큰은 600 파일 · 인증 값은 600 파일(A2A_AUTH_FILE) 또는 $CREDENTIALS_DIRECTORY/a2a-auth 또는 환경변수 A2A_AUTH_VALUE.
import os from 'node:os';
import path from 'node:path';
import { ConfigError, readSecretFile } from '../openai/config.js';
import fs from 'node:fs';

export { ConfigError };

type Env = Record<string, string | undefined>;

export interface A2AAdapterConfig {
  url: string;
  token: string;
  worker: string;
  cardUrl: string;
  /** 상대에게 싣는 인증 머리(없으면 빈 객체) */
  authHeaders: Record<string, string>;
  /** 카드 받기에도 인증 머리를 싣나(기본 끔 — 카드는 보통 공개) */
  cardAuth: boolean;
  binding: 'auto' | 'JSONRPC' | 'HTTP+JSON';
  stream: boolean;
  pollMs: number;
  timeoutMs: number;
  text: 'prompt' | 'trigger';
  clientContext: boolean;
  attachMaxBytes: number;
  fileMaxBytes: number;
  fetchUrlParts: 'same-origin' | 'never';
  stateFile: string;
  syncCard: boolean;
  /** 설정 파일 항목이 맡을 참여자 id(v0.57.0 게이트웨이) — 있으면 토큰의 참여자와 같아야 한다. 단일 env 설정이면 없다(토큰이 정한다) */
  participant?: string;
  /** 카드 출처 밖에서 써도 되는 호스트(host · host:port · 소문자) — 접속 자리·파일 Part url */
  allowHosts: string[];
  /** 크기 상한: 카드 · JSON 응답 하나 · SSE 사건 하나 */
  cardMaxBytes: number;
  responseMaxBytes: number;
  sseMaxBytes: number;
  /** 끝 없이 끊긴 스트림에 SubscribeToTask 로 다시 붙는 횟수(0 = 바로 GetTask) */
  resubscribeMax: number;
  /** 401/403 물러서기 — 첫 기다림 · 상한 */
  authBackoffMs: number;
  authBackoffMaxMs: number;
  bsPollMs: number;
  concurrency: number;
  /** 가릴 비밀(로그·오류) */
  secrets: string[];
}

export const HELP = `a2a-adapter — brainStorm 에이전트 참여자를 A2A(Agent2Agent) v1.0 에이전트에 붙인다(하나 또는 여럿 · 게이트웨이)

  node dist/adapter/a2a-adapter.js [run]     상주: 전달을 받아 상대 에이전트에게 메시지로 넘기고 답을 글로 올린다
  node dist/adapter/a2a-adapter.js check     설정 · brainStorm 신원 · Agent Card(접속 자리 고르기)만 보고 끝낸다(메시지는 안 보낸다)

여럿(게이트웨이 · v0.57.0)
  A2A_AGENTS_FILE           JSON 설정 파일 — {"defaults":{…}, "agents":[{"participant","card_url","token_file","auth_file"?, …}]}
                            항목 칸은 아래 환경변수의 소문자 이름(card_url · auth_header · poll_ms · allow_hosts …). 비밀은 파일 경로로만.
                            있으면 A2A_CARD_URL 대신 이것 · 상대(카드 주소)마다 연결 풀 하나 · 참여자마다 작업자 하나. docs/A2A.md «게이트웨이»

환경변수(하나일 때 · 여럿이면 공용 기본값)
  BRAINSTORM_URL            brainStorm 서버 (기본 http://127.0.0.1:8080)
  BRAINSTORM_TOKEN_FILE     참여자 토큰 파일(600). 없으면 $CREDENTIALS_DIRECTORY/brainstorm-token
  BRAINSTORM_WORKER         작업자 이름(기록용 · 기본 a2a-<호스트>)
  BRAINSTORM_POLL_MS        전달 확인 주기 (기본 3000)
  BRAINSTORM_CONCURRENCY    동시에 도는 턴 수 (기본 1 — 다른 스레드끼리만 병렬)
  A2A_CARD_URL              상대 Agent Card 주소 (필수) — 경로가 비면 /.well-known/agent-card.json 을 붙인다
  A2A_AUTH_HEADER           상대에게 싣는 인증 머리 이름 (기본 Authorization)
  A2A_AUTH_FILE             그 값이 든 파일(600 · 예: «Bearer …» 한 줄). 없으면 $CREDENTIALS_DIRECTORY/a2a-auth,
                            그것도 없으면 A2A_AUTH_VALUE, 그것도 없으면 인증 없이
  A2A_CARD_AUTH=1           카드 받기에도 인증 머리를 싣는다 (기본 끔)
  A2A_BINDING               auto(기본: JSONRPC 우선 → HTTP+JSON) · JSONRPC · HTTP+JSON
  A2A_STREAM=0              카드가 streaming 을 밝혀도 SendMessage + GetTask 폴링으로
  A2A_POLL_MS               GetTask 폴링 주기 (기본 2000)
  A2A_TIMEOUT_MS            한 턴 상한 (기본 1800000 = 30분) — 넘으면 CancelTask 뒤 실패
  A2A_TEXT                  prompt(기본: 못 본 글 전부 · 작성자 표시) · trigger(원인 글 본문만)
  A2A_CLIENT_CONTEXT=1      contextId 를 스레드 id 로 처음부터 보낸다 (기본 끔 — 상대가 지은 값을 쓴다)
  A2A_ATTACH_MAX_BYTES      보내는 글의 첨부를 파일 Part 로 싣는 합계 상한 (기본 5242880 · 0 = 안 실음)
  A2A_FILE_MAX_BYTES        받은 파일 Part 하나의 상한 (기본 20971520)
  A2A_FETCH_URL_PARTS       same-origin(기본: 카드 출처 + A2A_ALLOW_HOSTS 의 url Part 만 받아 첨부) · never(글에 링크만)
  A2A_STATE_FILE            맥락 장부(세션 → contextId·멈춘 taskId · 600). 기본 $STATE_DIRECTORY/a2a-state.json
                            또는 ~/.cache/brainstorm/a2a-state.json
  A2A_SYNC_CARD=0           시작 때 카드의 설명·skills 를 참여자 자기소개로 올리지 않는다 (기본 올림)
  A2A_ALLOW_HOSTS           카드 출처 밖에서 써도 되는 host · host:port (쉼표) — 접속 자리·파일 Part url. 루프백·링크로컬·메타데이터는
                            여기 있어도 막는다 · 사설 대역은 카드 주소가 사설일 때만 · 공인 주소는 https 만 · 리다이렉트는 안 따라감
  A2A_CARD_MAX_BYTES        카드 크기 상한 (기본 1048576)
  A2A_RESPONSE_MAX_BYTES    JSON 응답 하나 상한 (기본 max(16 MiB, 파일 상한×4/3+1 MiB))
  A2A_SSE_MAX_BYTES         SSE 사건 하나 상한 (기본 같음)
  A2A_RESUBSCRIBE_MAX       스트림이 끝 없이 끊기면 SubscribeToTask 로 다시 붙는 횟수 (기본 3 · 0 = 바로 GetTask)
  A2A_AUTH_BACKOFF_MS       상대가 401/403 을 내면 claim 을 쉬는 첫 시간 (기본 60000 · 이어지면 두 배씩)
  A2A_AUTH_BACKOFF_MAX_MS   그 상한 (기본 3600000)

종료 코드: 0 정상 종료(SIGTERM) · 2 설정 오류 · 3 카드 오류(막힌 주소 · 인증 요구 불일치 포함) · 4 인증 거절
게이트웨이: check 는 하나라도 실패하면 그 코드 · run 은 붙은 것만 돌리고 못 붙은 것은 물러서며 다시 붙는다(모두 실패면 그 코드)`;

function num(v: string | undefined, name: string, dflt: number, min = 1): number {
  if (v === undefined || v === '') return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) throw new ConfigError(`${name} 값이 잘못됐다: ${v}`);
  return n;
}

const on = (v: string | undefined) => v !== undefined && /^(1|true|yes|on)$/i.test(v);
const off = (v: string | undefined) => v !== undefined && /^(0|false|no|off)$/i.test(v);

/** A2A_ALLOW_HOSTS — 쉼표·빈칸으로 나눈 host 또는 host:port. 경로·스킴·와일드카드는 거절(정확히 맞는 것만) */
export function parseHosts(v: string | string[] | undefined): string[] {
  const list = Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/);
  const out: string[] = [];
  for (const raw of list) {
    const h = String(raw).trim().toLowerCase();
    if (!h) continue;
    if (!/^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:\d{1,5})?$/.test(h)) throw new ConfigError(`A2A_ALLOW_HOSTS 항목이 잘못됐다(host 또는 host:port 만): ${raw}`);
    out.push(h);
  }
  return [...new Set(out)];
}

/** 응답·SSE 사건 상한 기본값 — 받는 파일 상한의 base64(×4/3) + 여유 1 MiB, 적어도 16 MiB */
function defaultResponseMax(env: Env): number {
  const f = Number(env.A2A_FILE_MAX_BYTES || 20 * 1024 * 1024);
  return Math.max(16 * 1024 * 1024, Math.ceil(((Number.isFinite(f) ? f : 0) * 4) / 3) + 1024 * 1024);
}

/** 카드 주소 — 경로가 비었으면 well-known 자리(명세 8.2 · RFC 8615) */
export function normalizeCardUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`A2A_CARD_URL 이 주소가 아니다: ${raw}`);
  }
  if (!/^https?:$/.test(u.protocol)) throw new ConfigError('A2A_CARD_URL 은 http(s) 만');
  if (u.username || u.password) throw new ConfigError('A2A_CARD_URL 에 사용자·암호를 넣지 않는다 — A2A_AUTH_FILE 로');
  if (u.pathname === '' || u.pathname === '/') u.pathname = '/.well-known/agent-card.json';
  return u.toString();
}

export function loadA2AConfig(env: Env, hostname = os.hostname(), opts: { entry?: boolean } = {}): A2AAdapterConfig {
  const cred = env.CREDENTIALS_DIRECTORY;
  const tokenFile = env.BRAINSTORM_TOKEN_FILE ?? (cred ? path.join(cred, 'brainstorm-token') : undefined);
  if (!tokenFile) throw new ConfigError('참여자 토큰 파일이 없다: BRAINSTORM_TOKEN_FILE');
  const token = readSecretFile(tokenFile, '참여자 토큰', { trustedDir: cred });

  if (!env.A2A_CARD_URL) throw new ConfigError('A2A_CARD_URL 이 필요하다 — 상대 Agent Card 주소');
  const cardUrl = normalizeCardUrl(env.A2A_CARD_URL);

  let authValue: string | undefined;
  if (env.A2A_AUTH_FILE) authValue = readSecretFile(env.A2A_AUTH_FILE, 'A2A 인증 값', { trustedDir: cred });
  // 설정 파일 항목(entry)은 auth_file 만 — 공용 자리($CREDENTIALS_DIRECTORY/a2a-auth · A2A_AUTH_VALUE)를 항목끼리 나눠 쓰지 않는다
  else if (!opts.entry && cred && fs.existsSync(path.join(cred, 'a2a-auth'))) authValue = readSecretFile(path.join(cred, 'a2a-auth'), 'A2A 인증 값', { trustedDir: cred });
  else if (!opts.entry && env.A2A_AUTH_VALUE) authValue = env.A2A_AUTH_VALUE.trim() || undefined;
  const headerName = (env.A2A_AUTH_HEADER || 'Authorization').trim();
  if (!/^[A-Za-z0-9-]{1,64}$/.test(headerName)) throw new ConfigError(`A2A_AUTH_HEADER 이름이 잘못됐다: ${headerName}`);
  if (authValue && /[\r\n]/.test(authValue)) throw new ConfigError('A2A 인증 값에 줄바꿈이 있다');

  const b = (env.A2A_BINDING || 'auto').toUpperCase();
  const binding = b === 'AUTO' ? 'auto' : b === 'JSONRPC' || b === 'JSON-RPC' ? 'JSONRPC' : b === 'HTTP+JSON' || b === 'HTTP' || b === 'REST' ? 'HTTP+JSON' : null;
  if (!binding) throw new ConfigError(`A2A_BINDING 은 auto · JSONRPC · HTTP+JSON: ${env.A2A_BINDING}`);
  const text = (env.A2A_TEXT || 'prompt').toLowerCase();
  if (text !== 'prompt' && text !== 'trigger') throw new ConfigError(`A2A_TEXT 는 prompt · trigger: ${env.A2A_TEXT}`);
  const fup = (env.A2A_FETCH_URL_PARTS || 'same-origin').toLowerCase();
  if (fup !== 'same-origin' && fup !== 'never') throw new ConfigError(`A2A_FETCH_URL_PARTS 는 same-origin · never: ${env.A2A_FETCH_URL_PARTS}`);

  const stateFile = path.resolve(
    env.A2A_STATE_FILE || (env.STATE_DIRECTORY ? path.join(env.STATE_DIRECTORY.split(':')[0], 'a2a-state.json') : path.join(os.homedir(), '.cache', 'brainstorm', 'a2a-state.json')),
  );

  return {
    url: (env.BRAINSTORM_URL ?? 'http://127.0.0.1:8080').replace(/\/+$/, ''),
    token,
    worker: (env.BRAINSTORM_WORKER || `a2a-${hostname}`).slice(0, 100),
    cardUrl,
    authHeaders: authValue ? { [headerName]: authValue } : {},
    cardAuth: on(env.A2A_CARD_AUTH),
    binding,
    stream: !off(env.A2A_STREAM),
    pollMs: num(env.A2A_POLL_MS, 'A2A_POLL_MS', 2000, 50),
    timeoutMs: num(env.A2A_TIMEOUT_MS, 'A2A_TIMEOUT_MS', 1_800_000, 100),
    text: text as 'prompt' | 'trigger',
    clientContext: on(env.A2A_CLIENT_CONTEXT),
    attachMaxBytes: num(env.A2A_ATTACH_MAX_BYTES, 'A2A_ATTACH_MAX_BYTES', 5 * 1024 * 1024, 0),
    fileMaxBytes: num(env.A2A_FILE_MAX_BYTES, 'A2A_FILE_MAX_BYTES', 20 * 1024 * 1024),
    fetchUrlParts: fup as 'same-origin' | 'never',
    stateFile,
    syncCard: !off(env.A2A_SYNC_CARD),
    allowHosts: parseHosts(env.A2A_ALLOW_HOSTS),
    cardMaxBytes: num(env.A2A_CARD_MAX_BYTES, 'A2A_CARD_MAX_BYTES', 1024 * 1024, 1024),
    responseMaxBytes: num(env.A2A_RESPONSE_MAX_BYTES, 'A2A_RESPONSE_MAX_BYTES', defaultResponseMax(env), 1024),
    sseMaxBytes: num(env.A2A_SSE_MAX_BYTES, 'A2A_SSE_MAX_BYTES', defaultResponseMax(env), 1024),
    resubscribeMax: num(env.A2A_RESUBSCRIBE_MAX, 'A2A_RESUBSCRIBE_MAX', 3, 0),
    authBackoffMs: num(env.A2A_AUTH_BACKOFF_MS, 'A2A_AUTH_BACKOFF_MS', 60_000, 10),
    authBackoffMaxMs: num(env.A2A_AUTH_BACKOFF_MAX_MS, 'A2A_AUTH_BACKOFF_MAX_MS', 3_600_000, 10),
    bsPollMs: num(env.BRAINSTORM_POLL_MS, 'BRAINSTORM_POLL_MS', 3000, 50),
    concurrency: num(env.BRAINSTORM_CONCURRENCY, 'BRAINSTORM_CONCURRENCY', 1),
    secrets: [token, ...(authValue ? [authValue, authValue.replace(/^\S+\s+/, '')] : [])],
  };
}
