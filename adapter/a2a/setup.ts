// 카드 받기 → 접속 자리 고르기 → 실행기 + 작업자. 시험도 이것을 부른다(프로세스 안에서).
// v0.57.0(N:N 게이트웨이 · 비전 #2492): 상대(카드 주소)마다 «상대» 하나 — 카드 · 주소 정책 · keep-alive 연결 풀을 PartnerPool 이 한 번만 만들고,
// 같은 상대를 맡는 참여자(설정 항목)가 여럿이어도 나눠 쓴다. 자격 증명은 항목마다 따로(클라이언트·물러서기 문지기도 자격 증명마다).
import { createHash } from 'node:crypto';
import { BrainstormWorker, type Logger } from '../openclaw-channel/src/worker.js';
import { redactSecrets } from '../openai/mapping.js';
import { CARD_LIMITS, type Participant, type ParticipantSkill } from '../../src/protocol.js';
import { A2AClient, AuthGate, fetchCard } from './client.js';
import type { A2AAdapterConfig } from './config.js';
import { checkTarget, guardedFetch, policyForCard, type Fetch, type NetPolicy, type PooledFetch } from './net.js';
import { A2AError, pickInterface, type AgentCard, type Binding } from './protocol.js';
import { makeA2ARunner } from './runner.js';

export interface A2AConnection {
  card: AgentCard;
  binding: Binding;
  endpoint: string;
  stream: boolean;
  client: A2AClient;
  worker: BrainstormWorker;
  runner: ReturnType<typeof makeA2ARunner>;
  redact: (s: string) => string;
  partner: Partner;
  gate: AuthGate;
  /** 시작 때 카드 인증 요구와 설정을 대 본 결과(경고) */
  authWarnings: string[];
}

/** 상대 하나 — 카드 · 주소 정책 · 연결 풀 */
export interface Partner {
  key: string;
  cardUrl: string;
  card: AgentCard;
  policy: NetPolicy;
  pool: PooledFetch | null;
  fetch: Fetch;
  /** 자격 증명(머리 이름·값 해시)마다 물러서기 문지기 하나 */
  gates: Map<string, AuthGate>;
  /** 이 상대를 쓰는 참여자 수 */
  users: number;
}

/** 상대 모음 — 같은 카드 주소(+카드 받기 인증 · 허용 목록)는 한 번만 받고 연결 풀을 나눈다 */
export class PartnerPool {
  private readonly m = new Map<string, Promise<Partner>>();

  static keyOf(cfg: Pick<A2AAdapterConfig, 'cardUrl' | 'cardAuth' | 'authHeaders' | 'allowHosts'>): string {
    const cardCred = cfg.cardAuth ? credKey(cfg.authHeaders) : '-';
    return `${cfg.cardUrl}\n${cardCred}\n${[...cfg.allowHosts].sort().join(',')}`;
  }

  get(cfg: A2AAdapterConfig, fetchImpl?: Fetch, lookup?: NetPolicy['lookup']): Promise<Partner> {
    const key = PartnerPool.keyOf(cfg);
    let p = this.m.get(key);
    if (!p) {
      p = (async () => {
        const policy = await policyForCard(cfg.cardUrl, cfg.allowHosts, lookup);
        const pool = fetchImpl ? null : guardedFetch(policy);
        // fetchImpl(시험 주입)이면 연결 풀·주소 풀이 검사는 그쪽 몫 — 출처·허용 목록 검사는 그대로 건다
        const fetch: Fetch = pool ? pool.fetch : (url, init) => (checkTarget(url, policy, 'A2A 요청'), fetchImpl!(url, init));
        const card = await fetchCard(cfg.cardUrl, { headers: cfg.cardAuth ? cfg.authHeaders : {}, fetchImpl: fetch, maxBytes: cfg.cardMaxBytes });
        return { key, cardUrl: cfg.cardUrl, card, policy, pool, fetch, gates: new Map(), users: 0 } as Partner;
      })();
      this.m.set(key, p);
      p.catch(() => this.m.delete(key)); // 실패는 다음에 다시 받는다
    }
    return p;
  }

  async partners(): Promise<Partner[]> {
    const out: Partner[] = [];
    for (const p of this.m.values()) out.push(await p.catch(() => null as unknown as Partner));
    return out.filter(Boolean);
  }

  close() {
    for (const p of this.m.values()) p.then((x) => x.pool?.close(), () => {});
  }
}

function credKey(h: Record<string, string>): string {
  const e = Object.entries(h).map(([k, v]) => `${k.toLowerCase()}:${v}`);
  return e.length ? createHash('sha256').update(e.sort().join('\n')).digest('hex').slice(0, 16) : 'none';
}

/** 카드 → 참여자 자기소개(서버 한도 안으로 자른다) */
export function cardToParticipant(card: AgentCard): { description: string | null; skills: ParticipantSkill[] | null } {
  const L = CARD_LIMITS;
  const cut = (s: unknown, n: number) => (typeof s === 'string' ? s.trim().slice(0, n) : '');
  const seen = new Set<string>();
  const skills: ParticipantSkill[] = [];
  for (const s of Array.isArray(card.skills) ? card.skills : []) {
    if (skills.length >= L.skills) break;
    const name = cut(s?.name, L.name) || cut(s?.id, L.name);
    const id = cut(s?.id, L.id) || name.slice(0, L.id);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const sk: ParticipantSkill = { id, name };
    const d = cut(s?.description, L.skillDescription);
    if (d) sk.description = d;
    const tags = [...new Set((Array.isArray(s?.tags) ? s.tags : []).map((x) => cut(x, L.tag)).filter(Boolean))].slice(0, L.tags);
    if (tags.length) sk.tags = tags;
    skills.push(sk);
  }
  return { description: cut(card.description, L.description) || null, skills: skills.length ? skills : null };
}

/**
 * 카드의 인증 요구(securitySchemes · securityRequirements — 옛 `security` 도 읽는다)와 설정한 인증 머리를 대 본다.
 * errors: 그대로 가면 반드시 거절될 것(카드가 요구하는데 머리가 없음 · 머리 이름이 어느 방식과도 안 맞음 · 우리가 못 내는 방식만 요구).
 * warnings: 아마 괜찮지만 확인할 것(Bearer 꼴이 아닌 값 · 카드가 요구하지 않는데 머리를 실음).
 */
export function checkAuth(card: AgentCard, authHeaders: Record<string, string>): { errors: string[]; warnings: string[]; schemes: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const schemes = card.securitySchemes && typeof card.securitySchemes === 'object' ? card.securitySchemes : {};
  let reqs: string[][] = [];
  if (Array.isArray(card.securityRequirements)) reqs = card.securityRequirements.map((r) => Object.keys(r?.schemes ?? {}));
  else if (Array.isArray((card as any).security)) reqs = ((card as any).security as Record<string, unknown>[]).map((r) => Object.keys(r ?? {}));
  const names = Object.keys(authHeaders);
  const header = names[0]?.toLowerCase() ?? null;
  const value = header ? authHeaders[names[0]] : '';
  const required = reqs.length > 0 && !reqs.some((r) => r.length === 0); // 빈 항목 = «인증 없이도 됨»
  const describe = (n: string) => {
    const s = schemes[n];
    if (!s) return `${n}(정의 없음)`;
    if (s.apiKeySecurityScheme) return `${n}(apiKey ${s.apiKeySecurityScheme.location ?? '?'} ${s.apiKeySecurityScheme.name ?? '?'})`;
    if (s.httpAuthSecurityScheme) return `${n}(http ${s.httpAuthSecurityScheme.scheme ?? '?'})`;
    if (s.oauth2SecurityScheme) return `${n}(oauth2)`;
    if (s.openIdConnectSecurityScheme) return `${n}(openIdConnect)`;
    if (s.mtlsSecurityScheme) return `${n}(mtls)`;
    return `${n}(?)`;
  };
  /** 방식 하나를 우리 머리 하나로 채울 수 있나 — 못 채우면 사유 */
  const fits = (n: string): string | null => {
    const s = schemes[n];
    if (!s) return `카드에 ${n} 정의가 없다`;
    if (!header) return '인증 머리가 없다';
    if (s.apiKeySecurityScheme) {
      const k = s.apiKeySecurityScheme;
      if (String(k.location ?? '').toLowerCase() !== 'header') return `${n} 는 ${k.location} 로 키를 받는다(머리만 낼 수 있다)`;
      return String(k.name ?? '').toLowerCase() === header ? null : `${n} 는 머리 ${k.name} 를 받는다(설정: ${names[0]})`;
    }
    if (s.httpAuthSecurityScheme || s.oauth2SecurityScheme || s.openIdConnectSecurityScheme) {
      if (header !== 'authorization') return `${n} 는 Authorization 머리를 받는다(설정: ${names[0]})`;
      const want = s.httpAuthSecurityScheme ? String(s.httpAuthSecurityScheme.scheme ?? 'Bearer') : 'Bearer';
      if (!new RegExp(`^${want.replace(/[^A-Za-z0-9-]/g, '')}\\s`, 'i').test(value)) warnings.push(`${n}: 값이 «${want} …» 꼴이 아니다`);
      return null;
    }
    if (s.mtlsSecurityScheme) return `${n} 는 mTLS — 이 어댑터는 클라이언트 인증서를 안 낸다`;
    return `${n} 는 모르는 방식`;
  };
  if (required) {
    if (!header) errors.push(`카드가 인증을 요구한다(${reqs.map((r) => r.map(describe).join(' + ')).join(' 또는 ')}) — 인증 머리가 설정되지 않았다(auth_file · A2A_AUTH_FILE)`);
    else {
      const why: string[] = [];
      const okAlt = reqs.some((alt) => {
        // 항목 안은 AND — 머리 하나로는 방식 하나만 채운다
        if (alt.length > 1) {
          why.push(`${alt.join(' + ')} 를 함께 요구(머리는 하나뿐)`);
          return false;
        }
        const r = fits(alt[0]);
        if (r) why.push(r);
        return !r;
      });
      if (!okAlt) errors.push(`설정한 인증 머리가 카드의 요구와 안 맞는다 — ${why.join(' · ')}`);
    }
  } else if (header && reqs.length === 0 && Object.keys(schemes).length === 0) {
    warnings.push(`카드는 인증을 요구하지 않는데 머리 ${names[0]} 를 싣는다`);
  }
  return { errors, warnings, schemes: Object.keys(schemes).map(describe) };
}

export async function connectA2A(
  cfg: A2AAdapterConfig,
  log: Logger,
  fetchImpl?: Fetch,
  opts: { heartbeatMs?: number; pool?: PartnerPool; lookup?: NetPolicy['lookup']; authNow?: () => number } = {},
): Promise<A2AConnection> {
  const redact = (s: string) => redactSecrets(s, cfg.secrets);
  const pool = opts.pool ?? new PartnerPool();
  const partner = await pool.get(cfg, fetchImpl, opts.lookup);
  const card = partner.card;
  // 접속 자리: 카드에 적힌 것만(찔러 보지 않는다) · 카드 출처 밖이면 A2A_ALLOW_HOSTS 에 있어야
  const vet = (url: string) => {
    try {
      checkTarget(url, partner.policy, '접속 자리');
      return null;
    } catch (e) {
      return (e as { why?: string }).why ?? 'blocked';
    }
  };
  const pick = pickInterface(
    cfg.binding === 'auto' ? card : { ...card, supportedInterfaces: (card.supportedInterfaces ?? []).filter((i) => String(i.protocolBinding).toUpperCase() === cfg.binding) },
    vet,
  );
  const auth = checkAuth(card, cfg.authHeaders);
  if (auth.errors.length) throw new A2AError(`인증 설정이 카드와 안 맞는다: ${auth.errors.join(' / ')}`, null, 'AUTH_MISMATCH');
  for (const w of auth.warnings) log.warn(`A2A 인증: ${w}`);
  const stream = cfg.stream && card.capabilities?.streaming === true;
  const ck = credKey(cfg.authHeaders);
  let gate = partner.gates.get(ck);
  if (!gate) partner.gates.set(ck, (gate = new AuthGate(cfg.authBackoffMs, cfg.authBackoffMaxMs, opts.authNow)));
  partner.users++;
  const client = new A2AClient(pick.binding, pick.url, cfg.authHeaders, pick.tenant, partner.fetch, { responseMaxBytes: cfg.responseMaxBytes, sseMaxBytes: cfg.sseMaxBytes }, gate);
  const runner = makeA2ARunner({
    client,
    card,
    stream,
    pollMs: cfg.pollMs,
    timeoutMs: cfg.timeoutMs,
    text: cfg.text,
    clientContext: cfg.clientContext,
    attachMaxBytes: cfg.attachMaxBytes,
    fileMaxBytes: cfg.fileMaxBytes,
    fetchUrlParts: cfg.fetchUrlParts,
    urlAllowed: vet,
    resubscribeMax: cfg.resubscribeMax,
    authHeaders: cfg.authHeaders,
    cardOrigin: partner.policy.cardOrigin,
    stateFile: cfg.stateFile,
    redact,
    fetchImpl: partner.fetch,
    log,
  });
  const shown = card.version ? `${card.name}@${card.version}` : card.name;
  let gateSaid = 0;
  const worker = new BrainstormWorker({
    rules: 'runner', // brainStorm 끝줄 규약(→·←·요청)은 A2A 상대에게 싣지 않는다 — 실행기가 req.rules 를 버린다
    url: cfg.url,
    token: cfg.token,
    worker: cfg.worker,
    ocAgentId: 'a2a',
    runtime: 'a2a',
    describeModel: (meta) => ({ runtime: 'a2a', model: meta?.model ?? shown }),
    configVersion: `a2a:${pick.binding}:${stream ? 'sse' : 'poll'}:${shown}:${cfg.text}${cfg.clientContext ? ':cctx' : ''}`.slice(0, 200),
    runTurn: runner,
    // 상대가 401/403 을 이어 내면 물러선다 — 그동안 claim 하지 않아 전달은 서버 큐에 남는다
    canClaim: async () => {
      if (!gate!.blocked) return true;
      if (gateSaid !== gate!.until) {
        gateSaid = gate!.until;
        log.warn(redact(`A2A 인증 거절 ${gate!.failures}번(HTTP ${gate!.lastStatus}) — ${Math.round(gate!.waitMs / 1000)}초 동안 claim 하지 않는다`));
      }
      return false;
    },
    log: { info: (m) => log.info(redact(m)), warn: (m) => log.warn(redact(m)), error: (m) => log.error(redact(m)) },
    pollMs: cfg.bsPollMs,
    concurrency: cfg.concurrency,
    heartbeatMs: opts.heartbeatMs,
  });
  return { card, binding: pick.binding, endpoint: pick.url, stream, client, worker, runner, redact, partner, gate, authWarnings: auth.warnings };
}

/** 카드의 설명·skills 를 내 참여자 자기소개로(옛 서버면 404 — 건너뛴다) */
export async function syncCard(conn: A2AConnection, me: Participant, log: Logger): Promise<'synced' | 'unchanged' | 'unsupported' | 'error'> {
  const want = cardToParticipant(conn.card);
  if ((me.description ?? null) === want.description && JSON.stringify(me.skills ?? null) === JSON.stringify(want.skills)) return 'unchanged';
  try {
    await conn.worker.client.call('PUT', `/api/participants/${encodeURIComponent(me.id)}/card`, want);
    return 'synced';
  } catch (e) {
    const status = (e as { status?: number }).status;
    if (status === 404) return 'unsupported';
    log.warn(`카드 → 자기소개 실패: ${conn.redact((e as Error).message)}`);
    return 'error';
  }
}
