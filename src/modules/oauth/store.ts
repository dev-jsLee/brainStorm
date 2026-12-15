// 모듈 `oauth`(v0.68.0 · 마스터 #3123·#3125 · docs/OAUTH.md) — 표 읽기·쓰기. 표(oauth_clients·oauth_codes·oauth_refresh)는 core 마이그레이션 25 가 만든다(이미 깔린 DB 의 번호라 core 에 둠).
// MCP OAuth(마스터 #3056) — claude.ai 맞춤 커넥터(Claude Duet)가 POST /mcp 에 붙는 길.
//   메타데이터(RFC 9728 · 8414) · DCR(RFC 7591 · 공개 클라이언트만 · redirect_uri 허용 목록) · 권한 코드 + PKCE S256(필수) · refresh 회전.
//   승인은 마스터가 한다 — /oauth/authorize 는 마스터 웹 세션(쿠키)이나 그 자리의 패스프레이즈가 있어야 코드를 낸다.
//   붙는 쪽은 마스터 명의가 아니라 에이전트 `duet`(처음 허용 때 만든다) — Duet 이 읽은 메일이 글을 써도 «지시»가 되지 않는다(에이전트 글은 observation).
//   access 토큰 = credentials 한 행(createToken 꼴 · 범위 ['mcp'] · 1시간) — 묶음(grant) 하나가 한 행이고 refresh 때 그 행의 해시·만료를 바꾼다.
//   그래서 참여자 탭에서 폐기하면 access 도 refresh 도 끊긴다. refresh 는 30일 · 쓰면 새 것으로 바뀌고, 쓴 것을 다시 내밀면 그 묶음 전체를 끊는다.
import crypto from 'node:crypto';
import type { Config } from '../../config.js';
import { randomToken, sha256 } from '../../crypto.js';
import { MCP_SCOPE } from '../../mcp.js';
import type { Participant } from '../../protocol.js';
import { ANON_ACTOR, SERVER_ACTOR, type AuditActor, type Row, type Store } from '../../store.js';

/** 늘 허용하는 redirect_uri — claude.ai / claude.com 맞춤 커넥터 콜백. env BRAINSTORM_OAUTH_REDIRECTS 가 더한다 */
export const DEFAULT_REDIRECTS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
/** OAuth 로 붙는 쪽의 참여자 id(에이전트) */
export const DUET_ID = 'duet';
/** 발급 토큰의 범위 — core 의 «범위 mcp 토큰은 /mcp 만» 검사와 같은 값(src/mcp.ts MCP_SCOPE) */
export const OAUTH_SCOPE = MCP_SCOPE;
export const ACCESS_MS = 3600_000;
export const REFRESH_MS = 30 * 86_400_000;
export const CODE_MS = 10 * 60_000;

type Json = Record<string, unknown>;

/** OAuth 오류(RFC 6749 5.2 꼴) — HTTP 층이 {error, error_description} 로 낸다 */
export class OAuthError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    readonly description: string,
  ) {
    super(description);
  }
}

export interface OAuthClient {
  client_id: string;
  client_name: string | null;
  redirect_uris: string[];
  created_at: number;
}

export interface TokenSet {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** base64url(sha256(verifier)) — PKCE S256(RFC 7636 4.6) */
export function s256(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

/** 문자열이 같은지 — 길이가 다르면 false(시간 차를 줄이려 timingSafeEqual) */
function sameStr(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** 표 읽기·쓰기 — 감사는 Store.audit 로(토큰·코드 원문과 해시는 남기지 않는다) */
export class OAuthStore {
  constructor(
    readonly s: Store,
    readonly cfg: Config,
  ) {}

  /** DCR 이 받는 redirect_uri 전부(정확히 같은 글자만) */
  allowedRedirects(): string[] {
    return [...new Set([...DEFAULT_REDIRECTS, ...this.cfg.oauthRedirects])];
  }

  private toClient(r: Row): OAuthClient {
    return { client_id: r.id, client_name: r.client_name ?? null, redirect_uris: JSON.parse(r.redirect_uris), created_at: r.created_at };
  }

  getClient(id: unknown): OAuthClient | null {
    if (typeof id !== 'string' || !id || id.length > 100) return null;
    const r = this.s.db.prepare('SELECT * FROM oauth_clients WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toClient(r) : null;
  }

  /** RFC 7591 등록 — 공개 클라이언트만(비밀을 내지 않는다 · 요청한 인증 방식과 상관없이 none 으로 답한다) */
  registerClient(input: Json, ip: string): OAuthClient {
    const fail = (error: string, description: string): never => {
      this.s.audit({ actor: ANON_ACTOR, action: 'oauth.register', target_type: 'oauth_client', target_id: null, result: 'denied', reason: error, after: { ip }, group: true });
      throw new OAuthError(400, error, description);
    };
    const uris = input.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 5 || uris.some((u) => typeof u !== 'string')) fail('invalid_redirect_uri', 'redirect_uris: 문자열 배열(1~5)');
    const allow = this.allowedRedirects();
    const bad = (uris as string[]).filter((u) => !allow.includes(u));
    if (bad.length) fail('invalid_redirect_uri', `허용 목록 밖: ${bad.join(', ').slice(0, 300)}`);
    const gt = input.grant_types;
    if (gt !== undefined && (!Array.isArray(gt) || gt.some((g) => g !== 'authorization_code' && g !== 'refresh_token')))
      fail('invalid_client_metadata', 'grant_types: authorization_code · refresh_token 만');
    const rt = input.response_types;
    if (rt !== undefined && (!Array.isArray(rt) || rt.some((x) => x !== 'code'))) fail('invalid_client_metadata', 'response_types: code 만');
    const name = typeof input.client_name === 'string' ? input.client_name.trim().slice(0, 100) || null : null;
    const id = `oac_${crypto.randomBytes(16).toString('base64url')}`;
    const t = Date.now();
    this.s.db.transaction(() => {
      this.s.db.prepare('INSERT INTO oauth_clients(id, client_name, redirect_uris, created_at) VALUES (?,?,?,?)').run(id, name, JSON.stringify([...new Set(uris as string[])]), t);
      this.s.audit({ actor: ANON_ACTOR, action: 'oauth.register', target_type: 'oauth_client', target_id: id, result: 'ok', after: { client_name: name, redirect_uris: uris, ip } });
    })();
    return this.getClient(id)!;
  }

  /** `duet` 참여자 — 없으면 만든다(처음 허용 때). 꺼 둔 참여자면 다시 만들지 않고 거절 */
  ensureDuet(by: AuditActor): Participant {
    const p = this.s.getParticipant(DUET_ID);
    if (p) {
      if (p.kind !== 'agent') throw new OAuthError(400, 'access_denied', `${DUET_ID} 참여자가 에이전트가 아니다`);
      return p;
    }
    const row = this.s.db.prepare('SELECT disabled_at FROM participants WHERE id = ?').get(DUET_ID) as Row | undefined;
    if (row) throw new OAuthError(400, 'access_denied', `${DUET_ID} 참여자가 꺼져 있다 — 관리 CLI 로 다시 켜야 한다`);
    // 메인 채팅방 자동 가입은 하지 않는다(마스터 #3111) — 방 권한은 마스터가 따로 준다(thread_members)
    return this.s.createParticipant(DUET_ID, 'agent', 'Duet', false, by, { joinRoom: false });
  }

  /** 마스터가 «허용»을 눌렀을 때 — 1회용 코드(10분). 원문은 돌려줄 뿐 해시만 남긴다 */
  issueCode(input: { client: OAuthClient; redirect_uri: string; code_challenge: string; scope: string | null; resource: string | null }, by: AuditActor): string {
    const duet = this.ensureDuet(by);
    const code = randomToken('bsc');
    const t = Date.now();
    this.s.db.transaction(() => {
      // 지난 코드 정리(쓴 것·만료된 것 하루 뒤)
      this.s.db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').run(t - 86_400_000);
      this.s.db
        .prepare(
          'INSERT INTO oauth_codes(code_hash, client_id, redirect_uri, code_challenge, scope, resource, participant_id, approved_by, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        )
        .run(sha256(code), input.client.client_id, input.redirect_uri, input.code_challenge, input.scope, input.resource, duet.id, by.id, t, t + CODE_MS);
      this.s.audit({
        actor: by,
        action: 'oauth.authorize',
        target_type: 'oauth_client',
        target_id: input.client.client_id,
        result: 'ok',
        after: { participant_id: duet.id, client_name: input.client.client_name, redirect_uri: input.redirect_uri },
      });
    })();
    return code;
  }

  /** 묶음 끊기 — credentials 행 폐기(감사는 revokeToken 이) + 그 묶음의 refresh 전부 */
  private killGrant(credentialId: string, reason: string) {
    this.s.revokeToken(credentialId, SERVER_ACTOR);
    this.s.db.prepare('UPDATE oauth_refresh SET revoked_at = ? WHERE credential_id = ? AND revoked_at IS NULL').run(Date.now(), credentialId);
    this.s.audit({ actor: SERVER_ACTOR, action: 'oauth.revoke', target_type: 'credential', target_id: credentialId, result: 'ok', reason });
  }

  private newRefresh(credentialId: string, clientId: string, participantId: string, t: number): string {
    const rt = randomToken('bsr');
    this.s.db.prepare('DELETE FROM oauth_refresh WHERE credential_id = ? AND expires_at < ?').run(credentialId, t);
    this.s.db
      .prepare('INSERT INTO oauth_refresh(token_hash, credential_id, client_id, participant_id, created_at, expires_at) VALUES (?,?,?,?,?,?)')
      .run(sha256(rt), credentialId, clientId, participantId, t, t + REFRESH_MS);
    return rt;
  }

  /** grant_type=authorization_code — 코드는 한 번만(실패한 시도도 코드를 태운다) · 다시 쓰면 그 코드로 낸 묶음을 끊는다 */
  exchangeCode(input: { code?: unknown; client_id?: unknown; redirect_uri?: unknown; code_verifier?: unknown }): TokenSet {
    const code = typeof input.code === 'string' ? input.code : '';
    if (!code || code.length > 200) throw new OAuthError(400, 'invalid_request', 'code 가 없다');
    // 거절도 확정해야 한다(코드 태우기 · 묶음 끊기 · 감사) — 트랜잭션 안에서 던지면 되돌려지므로 오류를 돌려받아 밖에서 던진다
    const denied = (reason: string, target: string | null, description: string): OAuthError => {
      this.s.audit({ actor: ANON_ACTOR, action: 'oauth.token', target_type: 'oauth_client', target_id: target, result: 'denied', reason, group: true });
      return new OAuthError(400, 'invalid_grant', description);
    };
    const t = Date.now();
    const out = this.s.db.transaction((): TokenSet | OAuthError => {
      const r = this.s.db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(sha256(code)) as Row | undefined;
      if (!r) return denied('code_unknown', null, '모르는 코드');
      if (r.used_at) {
        if (r.credential_id) this.killGrant(r.credential_id, 'code_reused');
        return denied('code_reused', r.client_id, '이미 쓴 코드');
      }
      this.s.db.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?').run(t, r.code_hash);
      if (r.expires_at <= t) return denied('code_expired', r.client_id, '만료된 코드');
      if (input.client_id !== r.client_id) return denied('client_mismatch', r.client_id, 'client_id 가 코드와 다르다');
      if (input.redirect_uri !== r.redirect_uri) return denied('redirect_mismatch', r.client_id, 'redirect_uri 가 코드와 다르다');
      const v = typeof input.code_verifier === 'string' ? input.code_verifier : '';
      if (!VERIFIER_RE.test(v) || !sameStr(s256(v), r.code_challenge)) return denied('pkce_failed', r.client_id, 'code_verifier 가 맞지 않다');
      const p = this.s.getParticipant(r.participant_id);
      if (!p) return denied('participant_disabled', r.client_id, `${r.participant_id} 참여자가 꺼져 있다`);
      const client = this.getClient(r.client_id);
      const label = `oauth:${client?.client_name ?? r.client_id}`;
      const cred = this.s.createToken(p.id, { scope: [OAUTH_SCOPE], label, expiresInDays: ACCESS_MS / 86_400_000 }, SERVER_ACTOR);
      this.s.db.prepare('UPDATE oauth_codes SET credential_id = ? WHERE code_hash = ?').run(cred.id, r.code_hash);
      this.s.db.prepare('UPDATE oauth_clients SET last_used_at = ? WHERE id = ?').run(t, r.client_id);
      const refresh = this.newRefresh(cred.id, r.client_id, p.id, t);
      this.s.audit({ actor: { id: p.id, kind: 'agent' }, action: 'oauth.token', target_type: 'credential', target_id: cred.id, result: 'ok', after: { grant: 'authorization_code', client_id: r.client_id } });
      return { access_token: cred.token, token_type: 'Bearer' as const, expires_in: Math.floor(ACCESS_MS / 1000), refresh_token: refresh, scope: OAUTH_SCOPE };
    })();
    if (out instanceof OAuthError) throw out;
    return out;
  }

  /** grant_type=refresh_token — 회전(옛 것은 used) · 쓴 것을 다시 내밀면 묶음 전체를 끊는다 · 참여자 탭에서 폐기된 묶음은 거절 */
  refresh(input: { refresh_token?: unknown; client_id?: unknown }): TokenSet {
    const tok = typeof input.refresh_token === 'string' ? input.refresh_token : '';
    if (!tok || tok.length > 200) throw new OAuthError(400, 'invalid_request', 'refresh_token 이 없다');
    const t = Date.now();
    const denied = (reason: string, target: string | null, description: string): OAuthError => {
      this.s.audit({ actor: ANON_ACTOR, action: 'oauth.refresh', target_type: target ? 'credential' : null, target_id: target, result: 'denied', reason, group: true });
      return new OAuthError(400, 'invalid_grant', description);
    };
    const out = this.s.db.transaction((): TokenSet | OAuthError => {
      const r = this.s.db.prepare('SELECT * FROM oauth_refresh WHERE token_hash = ?').get(sha256(tok)) as Row | undefined;
      if (!r) return denied('refresh_unknown', null, '모르는 refresh_token');
      if (r.revoked_at) return denied('refresh_revoked', r.credential_id, '끊긴 refresh_token');
      if (r.used_at) {
        this.killGrant(r.credential_id, 'refresh_reused');
        return denied('refresh_reused', r.credential_id, '이미 쓴 refresh_token — 묶음을 끊었다');
      }
      if (r.expires_at <= t) return denied('refresh_expired', r.credential_id, '만료된 refresh_token');
      if (input.client_id !== undefined && input.client_id !== r.client_id) return denied('client_mismatch', r.credential_id, 'client_id 가 다르다');
      const c = this.s.db.prepare('SELECT revoked_at FROM credentials WHERE id = ?').get(r.credential_id) as Row | undefined;
      if (!c || c.revoked_at) return denied('credential_revoked', r.credential_id, '폐기된 연결 — 다시 허용해야 한다');
      if (!this.s.getParticipant(r.participant_id)) return denied('participant_disabled', r.credential_id, `${r.participant_id} 참여자가 꺼져 있다`);
      this.s.db.prepare('UPDATE oauth_refresh SET used_at = ? WHERE token_hash = ?').run(t, r.token_hash);
      const access = randomToken('bst');
      const exp = t + ACCESS_MS;
      this.s.db.prepare('UPDATE credentials SET token_hash = ?, expires_at = ? WHERE id = ? AND revoked_at IS NULL').run(sha256(access), exp, r.credential_id);
      const refresh = this.newRefresh(r.credential_id, r.client_id, r.participant_id, t);
      this.s.db.prepare('UPDATE oauth_clients SET last_used_at = ? WHERE id = ?').run(t, r.client_id);
      this.s.audit({ actor: { id: r.participant_id, kind: 'agent' }, action: 'oauth.refresh', target_type: 'credential', target_id: r.credential_id, result: 'ok', after: { expires_at: exp } });
      return { access_token: access, token_type: 'Bearer' as const, expires_in: Math.floor(ACCESS_MS / 1000), refresh_token: refresh, scope: OAUTH_SCOPE };
    })();
    if (out instanceof OAuthError) throw out;
    return out;
  }
}
