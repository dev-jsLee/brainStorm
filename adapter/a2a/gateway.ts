// A2A 게이트웨이 설정(v0.57.0 · N:N · 비전 #2492) — 프로세스 하나가 여러 상대(바깥 A2A 에이전트)를 맡는다.
//
//   A2A_AGENTS_FILE=/etc/brainstorm/agents/a2a.json   (JSON — 저장소의 다른 설정 파일과 같은 꼴 · 비밀 없음)
//   {
//     "defaults": { "poll_ms": 2000, "allow_hosts": ["files.example.com"] },        ← 선택 · 항목마다 덮을 수 있다
//     "agents": [
//       { "participant": "a2a-weather", "card_url": "https://weather.example.com/", "token_file": "weather.token", "auth_file": "weather.auth" },
//       { "participant": "a2a-lab",     "card_url": "http://172.16.0.50:9000/",   "token_file": "lab.token" }
//     ]
//   }
//
// 항목마다 참여자 id · 카드 주소 · brainStorm 토큰 파일 · (선택) 인증 머리 이름·값 파일 · 그 밖의 옵션. 상대 자격 증명은 항목마다 따로 —
// 공용 자리($CREDENTIALS_DIRECTORY/a2a-auth · A2A_AUTH_VALUE)는 항목에 안 쓴다. 상대 경로 파일은 $CREDENTIALS_DIRECTORY 가 있으면 그 안,
// 없으면 이 설정 파일 옆에서 찾는다. 비밀 값을 파일 안에 바로 적으면(token · auth_value …) 거절한다.
// 옛 단일 env 설정(A2A_CARD_URL …)은 A2A_AGENTS_FILE 이 없을 때 그대로 한 항목이 된다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigError, loadA2AConfig, parseHosts, type A2AAdapterConfig } from './config.js';

type Env = Record<string, string | undefined>;

/** 항목 칸 → 환경변수 이름(값은 문자열로 옮긴다 · 검사는 loadA2AConfig 가 한다) */
const KEYS: Record<string, string> = {
  card_url: 'A2A_CARD_URL',
  token_file: 'BRAINSTORM_TOKEN_FILE',
  auth_header: 'A2A_AUTH_HEADER',
  auth_file: 'A2A_AUTH_FILE',
  card_auth: 'A2A_CARD_AUTH',
  binding: 'A2A_BINDING',
  stream: 'A2A_STREAM',
  poll_ms: 'A2A_POLL_MS',
  timeout_ms: 'A2A_TIMEOUT_MS',
  text: 'A2A_TEXT',
  client_context: 'A2A_CLIENT_CONTEXT',
  attach_max_bytes: 'A2A_ATTACH_MAX_BYTES',
  file_max_bytes: 'A2A_FILE_MAX_BYTES',
  fetch_url_parts: 'A2A_FETCH_URL_PARTS',
  state_file: 'A2A_STATE_FILE',
  sync_card: 'A2A_SYNC_CARD',
  concurrency: 'BRAINSTORM_CONCURRENCY',
  allow_hosts: 'A2A_ALLOW_HOSTS',
  card_max_bytes: 'A2A_CARD_MAX_BYTES',
  response_max_bytes: 'A2A_RESPONSE_MAX_BYTES',
  sse_max_bytes: 'A2A_SSE_MAX_BYTES',
  resubscribe_max: 'A2A_RESUBSCRIBE_MAX',
  auth_backoff_ms: 'A2A_AUTH_BACKOFF_MS',
  auth_backoff_max_ms: 'A2A_AUTH_BACKOFF_MAX_MS',
};
/** 항목에서 받지 않는 칸 — 비밀은 파일로만 */
const SECRET_KEYS = ['token', 'auth_value', 'auth', 'password', 'secret', 'api_key'];
/** 환경에서 항목으로 물려주지 않는 칸 — 항목마다 따로여야 하는 것 */
const PER_AGENT_ENV = ['A2A_CARD_URL', 'BRAINSTORM_TOKEN_FILE', 'A2A_AUTH_HEADER', 'A2A_AUTH_FILE', 'A2A_AUTH_VALUE', 'A2A_STATE_FILE', 'BRAINSTORM_WORKER'];

const PID = /^[A-Za-z0-9_.-]{1,64}$/;

function str(v: unknown, key: string): string {
  if (Array.isArray(v) && key === 'allow_hosts') return parseHosts(v.map(String)).join(',');
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number' || typeof v === 'string') return String(v);
  throw new ConfigError(`A2A_AGENTS_FILE: ${key} 값의 꼴이 잘못됐다`);
}

/** 설정 파일 하나 → 항목 설정들. 환경(env)은 공용 기본값(BRAINSTORM_URL · 폴링 등)으로 쓴다 */
export function loadAgentsFile(file: string, env: Env, hostname = os.hostname()): A2AAdapterConfig[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new ConfigError(`A2A_AGENTS_FILE 을 못 읽었다: ${file} (${(e as Error).message})`);
  }
  let j: any;
  try {
    j = JSON.parse(raw);
  } catch (e) {
    throw new ConfigError(`A2A_AGENTS_FILE 이 JSON 이 아니다: ${(e as Error).message}`);
  }
  const defaults = (!Array.isArray(j) && j?.defaults) || {};
  const agents = Array.isArray(j) ? j : j?.agents;
  if (!Array.isArray(agents) || !agents.length) throw new ConfigError('A2A_AGENTS_FILE: agents 목록이 비었다');
  const cred = env.CREDENTIALS_DIRECTORY;
  const base = path.dirname(path.resolve(file));
  const resolveFile = (p: string) => (path.isAbsolute(p) ? p : path.join(cred ?? base, p));
  const common: Env = { ...env };
  for (const k of PER_AGENT_ENV) delete common[k];
  delete common.A2A_AGENTS_FILE;
  const defaultState = env.A2A_STATE_FILE ? path.dirname(path.resolve(env.A2A_STATE_FILE)) : env.STATE_DIRECTORY ? env.STATE_DIRECTORY.split(':')[0] : path.join(os.homedir(), '.cache', 'brainstorm');
  const workerBase = (env.BRAINSTORM_WORKER || `a2a-${hostname}`).slice(0, 60);

  const out: A2AAdapterConfig[] = [];
  const seenP = new Set<string>();
  const seenTok = new Set<string>();
  const seenState = new Set<string>();
  for (const [i, a] of agents.entries()) {
    const where = `A2A_AGENTS_FILE agents[${i}]`;
    if (!a || typeof a !== 'object' || Array.isArray(a)) throw new ConfigError(`${where}: 객체가 아니다`);
    const item = { ...defaults, ...a };
    for (const k of Object.keys(item)) {
      if (SECRET_KEYS.includes(k)) throw new ConfigError(`${where}: ${k} — 비밀 값을 설정 파일에 바로 적지 않는다(token_file · auth_file 로)`);
      if (k !== 'participant' && !(k in KEYS)) throw new ConfigError(`${where}: 모르는 칸 ${k}`);
    }
    const pid = String(a.participant ?? '');
    if (!PID.test(pid)) throw new ConfigError(`${where}: participant(참여자 id)가 필요하다`);
    if (seenP.has(pid)) throw new ConfigError(`${where}: 참여자 ${pid} 가 두 번 나온다`);
    seenP.add(pid);
    if (!a.card_url) throw new ConfigError(`${where}(${pid}): card_url 이 필요하다`);
    if (!a.token_file) throw new ConfigError(`${where}(${pid}): token_file 이 필요하다 — 항목마다 따로`);
    const e: Env = { ...common };
    for (const [k, v] of Object.entries(item)) if (k in KEYS && v !== undefined && v !== null) e[KEYS[k]] = str(v, k);
    e.BRAINSTORM_TOKEN_FILE = resolveFile(String(a.token_file));
    if (a.auth_file) e.A2A_AUTH_FILE = resolveFile(String(a.auth_file));
    e.A2A_STATE_FILE = a.state_file ? path.resolve(base, String(a.state_file)) : path.join(defaultState, `a2a-state-${pid}.json`);
    e.BRAINSTORM_WORKER = `${workerBase}/${pid}`;
    if (seenTok.has(e.BRAINSTORM_TOKEN_FILE)) throw new ConfigError(`${where}(${pid}): token_file 을 다른 항목과 같이 쓴다`);
    seenTok.add(e.BRAINSTORM_TOKEN_FILE);
    if (seenState.has(e.A2A_STATE_FILE)) throw new ConfigError(`${where}(${pid}): state_file 을 다른 항목과 같이 쓴다`);
    seenState.add(e.A2A_STATE_FILE);
    let c: A2AAdapterConfig;
    try {
      c = loadA2AConfig(e, hostname, { entry: true });
    } catch (err) {
      throw new ConfigError(`${where}(${pid}): ${(err as Error).message}`);
    }
    out.push({ ...c, participant: pid });
  }
  return out;
}

/** A2A_AGENTS_FILE 이 있으면 그 항목들, 없으면 옛 단일 env 설정 하나 */
export function loadGatewayConfig(env: Env, hostname = os.hostname()): A2AAdapterConfig[] {
  if (env.A2A_AGENTS_FILE) {
    if (env.A2A_CARD_URL) throw new ConfigError('A2A_AGENTS_FILE 과 A2A_CARD_URL 을 함께 쓰지 않는다 — 하나만');
    return loadAgentsFile(env.A2A_AGENTS_FILE, env, hostname);
  }
  return [loadA2AConfig(env, hostname)];
}
